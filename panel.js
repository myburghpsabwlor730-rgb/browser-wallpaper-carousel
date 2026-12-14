/* 星降る海 · 壁纸管理面板
 *
 *  - 右下角齿轮 / Ctrl+, 打开
 *  - 直接把图片、视频拖进新标签页就能加（也可以点面板里的方框选文件，或者 Ctrl+V 粘贴图片）
 *  - 加完立刻参与轮播，不用重新打包、不用重新加载扩展
 *  - 删除两步确认，防止手滑
 */
'use strict';

(function (global) {
  const Store = global.WallpaperStore;

  const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;   // 单张 2 GB 上限（再大浏览器写入会非常慢）
  const THUMB_W = 320;
  const THUMB_H = 180;

  const $ = (id) => document.getElementById(id);

  const els = {};
  let metas = [];
  let toastTimer = 0;
  let dragDepth = 0;

  /* ---------- 小工具 ---------- */

  function truncate(text, max) {
    const s = String(text || '');
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function fmtDate(ts) {
    const d = new Date(Number(ts) || Date.now());
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  /** ms 传 0 表示一直显示，直到下次 toast */
  function toast(text, ms) {
    if (!els.toast) return;
    clearTimeout(toastTimer);
    els.toast.textContent = text;
    els.toast.hidden = false;
    if (ms !== 0) {
      toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms || 2600);
    }
  }

  /** pickId：传了就顺便让新标签页立刻切到这张（刚上传完想马上看到） */
  function emitChange(pickId) {
    global.dispatchEvent(new CustomEvent('wallpapers-changed', {
      detail: pickId ? { pickId } : null
    }));
  }

  function emitSettings() {
    global.dispatchEvent(new CustomEvent('wallpaper-settings', {
      detail: {
        intervalMinutes: parseInt(els.interval.value, 10) || 30,
        order: els.order.value
      }
    }));
  }

  /* ---------- 缩略图 ---------- */

  function drawCover(ctx, source, sw, sh) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, THUMB_W, THUMB_H);
    if (!sw || !sh) return false;
    const scale = Math.max(THUMB_W / sw, THUMB_H / sh);
    const dw = sw * scale;
    const dh = sh * scale;
    ctx.drawImage(source, (THUMB_W - dw) / 2, (THUMB_H - dh) / 2, dw, dh);
    return true;
  }

  /**
   * 生成缩略图（顺便验一下浏览器到底能不能解码这个文件）
   * @returns {Promise<{thumb: string, unsupported: boolean}>}
   */
  function makeThumb(file, type) {
    return new Promise((resolve) => {
      let objectUrl = '';
      let settled = false;
      let timer = 0;

      const finish = (thumb, unsupported) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        resolve({ thumb: thumb || '', unsupported: !!unsupported });
      };

      try {
        objectUrl = URL.createObjectURL(file);
      } catch (err) {
        finish('', false);
        return;
      }

      timer = setTimeout(() => finish('', false), 12000);   // 超大/坏文件别卡住上传流程

      const canvas = document.createElement('canvas');
      canvas.width = THUMB_W;
      canvas.height = THUMB_H;
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) { finish('', false); return; }

      const grab = () => {
        try {
          finish(canvas.toDataURL('image/jpeg', 0.72), false);
        } catch (err) {
          finish('', false);
        }
      };

      if (type === 'image') {
        const img = new Image();
        img.onload = () => {
          if (drawCover(ctx, img, img.naturalWidth, img.naturalHeight)) grab();
          else finish('', false);
        };
        img.onerror = () => finish('', true);        // 浏览器解不开这张图
        img.src = objectUrl;
        return;
      }

      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.preload = 'auto';
      v.src = objectUrl;

      v.addEventListener('loadeddata', () => {
        if (settled) return;
        const duration = Number.isFinite(v.duration) ? v.duration : 0;
        const seekTo = duration > 1.2 ? Math.min(1, duration * 0.2) : 0;
        if (seekTo > 0) {
          let jumped = false;
          v.addEventListener('seeked', () => {
            jumped = true;
            if (drawCover(ctx, v, v.videoWidth, v.videoHeight)) grab();
            else finish('', false);
          }, { once: true });
          try {
            v.currentTime = seekTo;
          } catch (err) { /* 下面兜底 */ }
          setTimeout(() => {
            if (settled || jumped) return;
            if (drawCover(ctx, v, v.videoWidth, v.videoHeight)) grab();
            else finish('', false);
          }, 2500);
        } else if (drawCover(ctx, v, v.videoWidth, v.videoHeight)) {
          grab();
        } else {
          finish('', false);
        }
      }, { once: true });

      v.addEventListener('error', () => {
        // MEDIA_ERR_SRC_NOT_SUPPORTED：格式浏览器根本不认识（比如 mkv / avi）
        finish('', true);
      }, { once: true });

      try { v.load(); } catch (err) { finish('', true); }
    });
  }

  /* ---------- 列表 ---------- */

  function rowEl(m) {
    const row = document.createElement('div');
    row.className = 'wp-item';
    row.dataset.id = m.id;

    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'wp-thumb';
    thumb.title = '设为当前壁纸';
    if (m.thumb) {
      const img = new Image();
      img.src = m.thumb;
      img.alt = '';
      img.loading = 'lazy';
      thumb.appendChild(img);
    } else {
      thumb.classList.add('is-empty');
      thumb.textContent = m.type === 'video' ? '▶' : '▣';
    }
    thumb.addEventListener('click', () => {
      global.dispatchEvent(new CustomEvent('wallpaper-pick', { detail: { id: m.id } }));
      toast(`已切到「${truncate(m.name, 20)}」`);
    });

    const info = document.createElement('div');
    info.className = 'wp-info';

    const name = document.createElement('div');
    name.className = 'wp-name';
    name.textContent = m.name;
    name.title = m.name;

    const sub = document.createElement('div');
    sub.className = 'wp-sub';
    sub.textContent = `${m.type === 'video' ? '视频' : '图片'} · ${fmtSize(m.size)} · ${fmtDate(m.addedAt)}`;

    info.appendChild(name);
    info.appendChild(sub);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'wp-del';
    del.textContent = '删除';
    del.addEventListener('click', () => askDelete(m, del));

    row.appendChild(thumb);
    row.appendChild(info);
    row.appendChild(del);
    return row;
  }

  function render() {
    if (!els.list) return;
    els.list.textContent = '';
    if (els.count) els.count.textContent = String(metas.length);

    if (!metas.length) {
      const empty = document.createElement('div');
      empty.className = 'wp-empty';
      empty.textContent = '还没有上传过壁纸。把图片或视频拖进这个页面，或者点上面的方框选文件。';
      els.list.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const m of metas) frag.appendChild(rowEl(m));
    els.list.appendChild(frag);
  }

  function askDelete(m, btn) {
    if (btn.dataset.armed === '1') {
      btn.disabled = true;
      btn.textContent = '删除中…';
      Store.deleteWallpaper(m.id).then(async () => {
        metas = await Store.listWallpapers();
        render();
        emitChange();
        toast(`已删除「${truncate(m.name, 18)}」`);
      }).catch((err) => {
        btn.disabled = false;
        btn.dataset.armed = '0';
        btn.textContent = '删除';
        toast((err && err.message) || '删除失败', 5000);
      });
      return;
    }

    btn.dataset.armed = '1';
    btn.textContent = '再点一次';
    btn.classList.add('armed');
    setTimeout(() => {
      if (!btn.isConnected || btn.dataset.armed !== '1') return;
      btn.dataset.armed = '0';
      btn.textContent = '删除';
      btn.classList.remove('armed');
    }, 3200);
  }

  /* ---------- 添加壁纸 ---------- */

  async function addFiles(fileList) {
    const files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    if (!Store) { toast('壁纸库没加载成功，刷新一下页面再试', 5000); return; }

    openPanel();

    const tasks = [];
    let firstProblem = '';

    for (const f of files) {
      const type = Store.guessType(f);
      if (!type) { firstProblem = firstProblem || `「${truncate(f.name, 18)}」不是图片或视频`; continue; }
      if (f.size > MAX_FILE_BYTES) { firstProblem = firstProblem || `「${truncate(f.name, 18)}」超过 2 GB`; continue; }
      tasks.push({ file: f, type });
    }

    if (!tasks.length) {
      toast(firstProblem || '没有可用的文件', 5000);
      return;
    }
    if (firstProblem) toast(firstProblem, 5000);

    let done = 0;
    let unsupported = 0;
    let failed = '';

    for (const t of tasks) {
      toast(`正在添加 ${done + 1}/${tasks.length}：${truncate(t.file.name, 22)}`, 0);
      try {
        const probe = await makeThumb(t.file, t.type);
        if (probe.unsupported) {
          unsupported += 1;
          continue;
        }
        await Store.addWallpaper(t.file, { type: t.type, thumb: probe.thumb });
        done += 1;
        metas = await Store.listWallpapers();
        render();                      // 每加完一张就刷一下，长视频也不会让人干等
      } catch (err) {
        failed = (err && err.message) || '添加失败';
      }
    }

    render();
    emitChange(done && metas.length ? metas[0].id : null);
    updateUsage();

    if (done && unsupported) {
      toast(`已添加 ${done} 张，${unsupported} 张浏览器放不了（建议转成 mp4 / webm）`, 6000);
    } else if (done) {
      toast(`已添加 ${done} 张壁纸`);
    } else if (unsupported) {
      toast(`${unsupported} 张浏览器解不了码，建议转成 mp4（H.264）或 webm 再传`, 7000);
    } else {
      toast(failed || '没有添加成功', 6000);
    }
  }

  /* ---------- 面板开合 ---------- */

  function openPanel() {
    if (!els.panel || !els.panel.hidden) return;
    els.panel.hidden = false;
    document.body.classList.add('panel-open');
    refresh();
    setTimeout(() => {
      try { els.drop.focus({ preventScroll: true }); } catch (err) { /* 忽略 */ }
    }, 40);
  }

  function closePanel() {
    if (!els.panel || els.panel.hidden) return;
    els.panel.hidden = true;
    document.body.classList.remove('panel-open');
    const q = $('q');
    if (q) {
      try { q.focus({ preventScroll: true }); } catch (err) { /* 忽略 */ }
    }
  }

  function togglePanel() {
    if (!els.panel) return;
    if (els.panel.hidden) openPanel();
    else closePanel();
  }

  /* ---------- 数据刷新 ---------- */

  function updateUsage() {
    if (!els.usage) return;
    if (!metas.length) {
      els.usage.textContent = '';
      return;
    }
    const total = metas.reduce((sum, m) => sum + (Number(m.size) || 0), 0);
    els.usage.textContent = total ? `本地已用 ${fmtSize(total)}` : '';
  }

  function updateStat() {
    if (!els.stat) return;
    const info = typeof global.getRotationInfo === 'function' ? global.getRotationInfo() : null;
    if (!info) { els.stat.textContent = ''; return; }
    els.stat.textContent = `轮播中共 ${info.total} 张（自带 ${info.remote}）`;
  }

  async function refresh() {
    if (!Store) return;
    try {
      metas = await Store.listWallpapers();
    } catch (err) {
      metas = [];
    }
    render();
    updateUsage();
    updateStat();

    const s = await Store.getSettings();
    const effective = typeof global.getRotationSettings === 'function' ? global.getRotationSettings() : {};

    const mins = Number.isFinite(s.intervalMinutes) ? s.intervalMinutes : effective.intervalMinutes;
    if (Number.isFinite(mins) && mins > 0) {
      els.interval.value = String(mins);
    }

    const ord = (s.order === 'random' || s.order === 'sequential') ? s.order : effective.order;
    if (ord === 'random' || ord === 'sequential') {
      els.order.value = ord;
    }
  }

  /* ---------- 拖拽 ---------- */

  function hasFiles(e) {
    const dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.types) {
      for (let i = 0; i < dt.types.length; i += 1) {
        if (dt.types[i] === 'Files') return true;
      }
    }
    return false;
  }

  function showVeil(on) {
    if (!els.veil) return;
    els.veil.hidden = !on;
  }

  function wireDrag() {
    global.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth += 1;
      showVeil(true);
    });

    global.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();                       // 不拦的话浏览器会直接打开这个文件，离开新标签页
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      if (els.veil && els.veil.hidden) showVeil(true);
    });

    global.addEventListener('dragleave', (e) => {
      if (!hasFiles(e) && !dragDepth) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) showVeil(false);
    });

    global.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      showVeil(false);
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length) addFiles(files);
    });
  }

  /* ---------- 初始化 ---------- */

  function bindEls() {
    els.panel = $('wpPanel');
    els.list = $('wpList');
    els.count = $('wpCount');
    els.stat = $('wpStat');
    els.usage = $('wpUsage');
    els.drop = $('wpDrop');
    els.fileInput = $('wpFileInput');
    els.interval = $('wpInterval');
    els.order = $('wpOrder');
    els.clear = $('wpClear');
    els.refresh = $('wpRefresh');
    els.toast = $('wpToast');
    els.veil = $('dropVeil');
    els.gear = $('openPanel');
    els.closeBtns = document.querySelectorAll('#wpPanel [data-close]');
  }

  function init() {
    bindEls();
    if (!els.panel) return;

    // 开合
    if (els.gear) els.gear.addEventListener('click', (e) => { e.stopPropagation(); togglePanel(); });
    els.closeBtns.forEach((b) => b.addEventListener('click', closePanel));

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !els.panel.hidden) {
        e.preventDefault();
        closePanel();
      } else if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        togglePanel();
      }
    });

    // 选文件
    if (els.drop) {
      els.drop.addEventListener('click', () => els.fileInput && els.fileInput.click());
      els.drop.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (els.fileInput) els.fileInput.click();
        }
      });
    }
    if (els.fileInput) {
      els.fileInput.addEventListener('change', () => {
        const files = els.fileInput.files;
        if (files && files.length) addFiles(files);
        els.fileInput.value = '';               // 同一个文件能重复选
      });
    }

    // 粘贴图片（从浏览器里复制一张图直接 Ctrl+V）
    document.addEventListener('paste', (e) => {
      const files = e.clipboardData && e.clipboardData.files;
      if (files && files.length) {
        e.preventDefault();
        addFiles(files);
      }
    });

    // 设置
    if (els.interval) {
      els.interval.addEventListener('change', async () => {
        let v = parseInt(els.interval.value, 10);
        if (!Number.isFinite(v)) v = 30;
        v = Math.max(1, Math.min(1440, v));
        els.interval.value = String(v);
        try { await Store.saveSettings({ intervalMinutes: v }); } catch (err) { /* 忽略 */ }
        emitSettings();
        toast(`每 ${v} 分钟换一张`);
      });
    }
    if (els.order) {
      els.order.addEventListener('change', async () => {
        try { await Store.saveSettings({ order: els.order.value }); } catch (err) { /* 忽略 */ }
        emitSettings();
      });
    }

    if (els.refresh) {
      els.refresh.addEventListener('click', () => {
        global.dispatchEvent(new CustomEvent('wallpaper-next'));
      });
    }

    if (els.clear) {
      els.clear.addEventListener('click', () => {
        if (els.clear.dataset.armed === '1') {
          els.clear.dataset.armed = '0';
          els.clear.classList.remove('armed');
          els.clear.disabled = true;
          Store.clearWallpapers().then(async () => {
            metas = [];
            render();
            emitChange();
            updateUsage();
            els.clear.disabled = false;
            els.clear.textContent = '清空';
            toast('已清空本地壁纸');
          }).catch((err) => {
            els.clear.disabled = false;
            toast((err && err.message) || '清空失败', 5000);
          });
          return;
        }
        els.clear.dataset.armed = '1';
        els.clear.classList.add('armed');
        els.clear.textContent = '再点一次清空';
        setTimeout(() => {
          if (!els.clear.isConnected || els.clear.dataset.armed !== '1') return;
          els.clear.dataset.armed = '0';
          els.clear.classList.remove('armed');
          els.clear.textContent = '清空';
        }, 3200);
      });
    }

    global.addEventListener('rotation-info', updateStat);

    wireDrag();

    if (!Store) {
      toast('壁纸库没加载成功，刷新一下页面再试', 6000);
    }
  }

  global.WallpaperPanel = {
    open: openPanel,
    close: closePanel,
    toggle: togglePanel,
    refresh,
    addFiles
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})(window);
