# -*- coding: utf-8 -*-
"""
把 Wallpaper Engine 的壁纸（或任意文件夹里的图片 / 视频）批量导入本扩展，
在 media/ 下建立硬链接并生成 media/playlist.local.json（个人本地清单，不入库、不随扩展分发）。

用法：
    python 导入壁纸.py                      # 自动扫描本机 Steam 里的 Wallpaper Engine
    python 导入壁纸.py <文件夹或文件> ...    # 只导入指定的源（传了参数就不再自动扫描）

规则：
  * video 类壁纸        -> 取它目录里最大的 mp4 / webm
  * scene / web 类壁纸  -> 浏览器无法运行 scene.pkg，退回官方预览图（preview.gif 等静态/动图）
  * 普通文件夹          -> 里面的图片 / 视频直接按文件导入
  * 硬链接进 media\\     -> 同一分区不额外占空间；跨分区自动退化为复制
  * 每次导入会重建 media\\ 下以 wp 开头的文件，其它文件不动
"""
import json
import os
import re
import shutil
import sys

try:                                   # 控制台是 GBK 时，个别字符会打印失败
    sys.stdout.reconfigure(errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.path.join(ROOT, "media")

VIDEO_EXT = {".mp4", ".webm"}
OTHER_VIDEO_EXT = {".mov", ".mkv", ".avi", ".m4v"}
IMAGE_EXT = {".gif", ".jpg", ".jpeg", ".png", ".webp"}
PREVIEW_EXT = {".gif", ".webp", ".jpg", ".jpeg", ".png"}

INTERVAL_MINUTES = 30
ORDER = "random"           # random = 随机换（不重复上一张）；sequential = 按顺序循环

STEAM_APP_ID = "431960"    # Wallpaper Engine 的 Steam AppID


# ---------------------------------------------------------------- 自动找源

def steam_libraries():
    """返回本机所有 Steam 库根目录（定位不到就返回空列表）"""
    roots = []
    if os.name == "nt":
        try:
            import winreg
            for hive, key in (
                (winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam"),
                (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Valve\Steam"),
                (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Valve\Steam"),
            ):
                try:
                    with winreg.OpenKey(hive, key) as k:
                        for val in ("SteamPath", "InstallPath"):
                            try:
                                roots.append(winreg.QueryValueEx(k, val)[0])
                            except OSError:
                                pass
                except OSError:
                    pass
        except ImportError:
            pass
        for env in ("ProgramFiles(x86)", "ProgramFiles"):
            base = os.environ.get(env)
            if base:
                roots.append(os.path.join(base, "Steam"))
    else:
        roots += [
            os.path.expanduser("~/.steam/steam"),
            os.path.expanduser("~/.local/share/Steam"),
        ]

    libs = []
    seen = set()

    def add(path):
        path = os.path.abspath(os.path.expanduser(path))
        if os.path.isdir(path) and path not in seen:
            seen.add(path)
            libs.append(path)

    for root in roots:
        add(root)
        vdf = os.path.join(root, "steamapps", "libraryfolders.vdf")
        if os.path.isfile(vdf):
            try:
                with open(vdf, encoding="utf-8", errors="replace") as f:
                    text = f.read()
                for m in re.finditer(r'"path"\s+"([^"]+)"', text):
                    add(m.group(1).replace("\\\\", "\\"))
            except OSError:
                pass
    return libs


def default_sources():
    sources = []
    for lib in steam_libraries():
        sources.append(os.path.join(lib, "steamapps", "workshop", "content", STEAM_APP_ID))
        sources.append(os.path.join(lib, "steamapps", "common", "wallpaper_engine", "projects", "myprojects"))
    return [s for s in sources if os.path.isdir(s)]


# ---------------------------------------------------------------- 工具函数

def load_project(dirpath):
    pj = os.path.join(dirpath, "project.json")
    if not os.path.isfile(pj):
        return {}
    for enc in ("utf-8-sig", "utf-8", "gbk"):
        try:
            with open(pj, encoding=enc) as f:
                return json.load(f)
        except Exception:
            continue
    return {}


def collect(dirpath):
    """递归找出壁纸目录里的 (可播放视频, 官方预览图, 浏览器不支持的视频)"""
    videos, previews, unusable = [], [], []
    for base, _dirs, files in os.walk(dirpath):
        for fn in files:
            ext = os.path.splitext(fn)[1].lower()
            full = os.path.join(base, fn)
            low = fn.lower()
            if low.startswith("preview") and ext in PREVIEW_EXT:
                previews.append(full)
            elif ext in VIDEO_EXT:
                videos.append(full)
            elif ext in OTHER_VIDEO_EXT:
                unusable.append(full)
    rank = {".gif": 0, ".webp": 1, ".jpg": 2, ".jpeg": 3, ".png": 4}
    previews.sort(key=lambda p: rank.get(os.path.splitext(p)[1].lower(), 9))
    videos.sort(key=os.path.getsize, reverse=True)
    return videos, previews, unusable


def safe_name(title, fallback):
    keep = []
    for ch in title:
        if ch.isalnum() and ord(ch) < 128:
            keep.append(ch)
        elif ch in " -_":
            keep.append("_")
    slug = "".join(keep).strip("_")
    while "__" in slug:
        slug = slug.replace("__", "_")
    return slug[:24] or fallback


def link_or_copy(src, dst):
    if os.path.exists(dst):
        os.remove(dst)
    try:
        os.link(src, dst)          # 硬链接：不占额外空间
        return "hardlink"
    except OSError:
        shutil.copy2(src, dst)     # 跨分区 / 文件系统不支持时退回复制
        return "copy"


# ---------------------------------------------------------------- 主流程

def main():
    os.makedirs(MEDIA, exist_ok=True)

    if len(sys.argv) > 1:
        sources = sys.argv[1:]
    else:
        sources = default_sources()
        if not sources:
            print("没有在默认位置找到 Wallpaper Engine 壁纸。")
            print("请把壁纸文件夹或文件路径作为参数传进来，例如：")
            print('    python 导入壁纸.py "D:\\我的壁纸"')
            return 1

    found = []          # (排序键, 标题, 类型, 源文件路径, 来源说明)

    for src in sources:
        if os.path.isfile(src):
            ext = os.path.splitext(src)[1].lower()
            title = os.path.splitext(os.path.basename(src))[0]
            if ext in VIDEO_EXT:
                found.append((9000, title, "video", src, src))
            elif ext in IMAGE_EXT:
                found.append((9000, title, "image", src, src))
            continue
        if not os.path.isdir(src):
            print(f"[跳过] 源不存在: {src}")
            continue

        names = sorted(os.listdir(src))
        for name in names:
            path = os.path.join(src, name)
            if not os.path.isdir(path):
                continue
            proj = load_project(path)
            title = (proj.get("title") or "").strip() or name
            ptype = (proj.get("type") or "").strip().lower()
            videos, previews, unusable = collect(path)
            key = 0 if proj else 5

            if videos:
                found.append((key, title, "video", videos[0], f"{name} ({ptype or 'video'})"))
            elif previews:
                print(f"[预览] {name} 《{title}》：场景类壁纸无法在浏览器里动态渲染，用官方预览图替代")
                found.append((key + 1, title, "image", previews[0], f"{name} ({ptype or 'scene'} → preview)"))
            elif unusable:
                print(f"[跳过] {name} 《{title}》：只有 {os.path.basename(unusable[0])}，浏览器播不了")
            elif not proj:
                print(f"[跳过] {name}：既没有 project.json，也没有图片 / 视频")
            else:
                print(f"[跳过] {name} 《{title}》：没有可用的视频 / 预览图（可能没下载完）")

    found.sort(key=lambda x: (x[0], x[1]))

    # 清掉上次导入生成的 wp* 文件
    for fn in os.listdir(MEDIA):
        if fn.startswith("wp"):
            p = os.path.join(MEDIA, fn)
            if os.path.isfile(p):
                os.remove(p)

    items = []
    total = 0
    for idx, (_key, title, kind, media_path, origin) in enumerate(found, 1):
        ext = os.path.splitext(media_path)[1].lower()
        dst_name = f"wp{idx:02d}_{safe_name(title, 'wallpaper')}{ext}"
        dst = os.path.join(MEDIA, dst_name)
        how = link_or_copy(media_path, dst)
        size = os.path.getsize(dst)
        total += size
        items.append({
            "file": f"media/{dst_name}",
            "type": kind,
            "title": title,
            "origin": origin,
            "bytes": size,
            "link": how,
        })
        print(f"{idx:02d}. [{kind:5}] {size / 1048576:9.1f} MB  {title}")
        print(f"     {media_path}")

    playlist = {
        "intervalMinutes": INTERVAL_MINUTES,
        "order": ORDER,
        "items": items,
    }
    out = os.path.join(MEDIA, "playlist.local.json")
    with open(out, "w", encoding="utf-8") as f:
        json.dump(playlist, f, ensure_ascii=False, indent=2)

    print()
    print(f"共 {len(items)} 项，合计 {total / 1048576:.1f} MB")
    print(f"轮播间隔：{INTERVAL_MINUTES} 分钟（可在 media/playlist.local.json 里改 intervalMinutes / order）")
    print(f"清单已写入：{out}")
    if not items:
        print("提示：没有找到可导入的壁纸，清单已置空。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
