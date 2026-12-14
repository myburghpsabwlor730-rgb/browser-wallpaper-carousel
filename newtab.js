/* 星降る海 · 新标签页壁纸轮播（v2.3.0）
 *
 *  壁纸来自两路，合并成同一个轮播列表：
 *    1) media/playlist.json —— 「配套工具/导入壁纸.py」扫描壁纸引擎生成（随扩展打包，适合批量）
 *    2) 右下角齿轮里自己传的图片/视频 —— 存在扩展的 IndexedDB 里，加完立刻参与轮播
 *
 *  - 每 intervalMinutes 分钟（默认 30）自动换一张：视频用 <video>，图片用 <img>，
 *    都用 object-fit:cover 铺满窗口、不变形，切换时 0.6s 淡入淡出
 *  - 换到第几张、什么时候换的记在 localStorage 里，多个新标签页共用同一张；
 *    电脑睡眠/关机跨过多个周期后，会按跨过的周期数一次前进到位
 *  - 只保留当前这一张在解码：切到图片时释放视频，切到视频时释放图片（省 CPU/GPU）
 *  - 首屏不等就绪，直接显示；中途换壁纸最多等 2.5 秒，等不到也照样显示，不会卡黑屏
 *  - 标签页切到后台自动暂停，回到前台续播并顺便检查是否该换壁纸
 *  - 快捷键：空格 播放/暂停，M 静音，N 下一张，Ctrl+, 打开壁纸管理
 *  - 居中搜索框：回车用浏览器自己的默认搜索引擎搜索（chrome.search）；输入网址则直接打开
 */
'use strict';

const video = document.getElementById('bgVideo');
const image = document.getElementById('bgImage');
const hint = document.getElementById('hint');
const hintText = document.getElementById('hintText');
const form = document.getElementById('searchForm');
const input = document.getElementById('q');

const Store = window.WallpaperStore;

const BING = 'https://www.bing.com/search?q=';   // 仅当浏览器不支持 chrome.search 时兜底
const ROTATE_KEY = 'xingjiangrhai.wallpaper.rotation.v1';
const FADE_MS = 600;
const READY_TIMEOUT_MS = 2500;
const MAX_CACHED_URLS = 3;                        // 最近用过的几张壁纸的 Blob URL 缓存

let remoteItems = [];        // media/playlist.json 里的条目
let localMetas = [];         // IndexedDB 里的上传记录（只有元信息）
let items = [];              // 合并后的轮播列表

let intervalMs = 30 * 60 * 1000;
let order = 'sequential';
let currentIndex = 0;
let currentType = 'video';
let rotateTimer = 0;
let suppressError = false;
let userPaused = false;      // 用户主动暂停 → 切后台回来也不再自动续播
let autoPaused = false;      // 因“切到后台”触发的暂停
let showSeq = 0;             // 每次换壁纸 +1；异步取 Blob 回来时用它判断是不是已经过期
let errorStreak = 0;
let hasPainted = false;

/* ---------- 提示（仅在异常时出现） ---------- */

function showHint(text) {
  hintText.textContent = text;
  hint.hidden = false;
}

function hideHint() {
  hint.hidden = true;
}

/* ---------- Blob URL 缓存（上传的壁纸存在 IndexedDB 里，显示时临时转成 URL） ---------- */

const urlCache = new Map();   // id -> objectURL（Map 的插入顺序当 LRU 用）

function touchUrl(id) {
  const url = urlCache.get(id);
  if (!url) return '';
  urlCache.delete(id);
  urlCache.set(id, url);
  return url;
}

function trimUrlCache() {
  while (urlCache.size > MAX_CACHED_URLS) {
    const oldestId = urlCache.keys().next().value;
    URL.revokeObjectURL(urlCache.get(oldestId));
    urlCache.delete(oldestId);
  }
}

function releaseAllUrls() {
  for (const url of urlCache.values()) URL.revokeObjectURL(url);
  urlCache.clear();
}

window.addEventListener('pagehide', releaseAllUrls);

async function resolveSrc(item) {
  if (!item) return '';
  if (item.kind === 'remote') return item.src;

  const cached = touchUrl(item.id);
  if (cached) return cached;
  if (!Store) return '';

  let blob = null;
  try {
    blob = await Store.getBlob(item.id);
  } catch (err) {
    blob = null;
  }
  if (!blob) return '';

  const url = URL.createObjectURL(blob);
  urlCache.set(item.id, url);
  trimUrlCache();
  return url;
}

/* ---------- 列表：清单壁纸 + 上传壁纸 ---------- */

function buildItems() {
  items = remoteItems.concat(localMetas.map((m) => ({
    key: 'l:' + m.id,
    kind: 'local',
    id: m.id,
    type: m.type === 'image' ? 'image' : 'video',
    title: m.name || ''
  })));
}

function currentInfo() {
  return { total: items.length, remote: remoteItems.length, local: localMetas.length };
}

window.getRotationInfo = currentInfo;

// 面板要用：当前实际生效的间隔和顺序（用户没在面板里改过时，就是 playlist.json 里的值）
window.getRotationSettings = () => ({
  intervalMinutes: Math.round(intervalMs / 60000),
  order
});

function emitInfo() {
  window.dispatchEvent(new CustomEvent('rotation-info', { detail: currentInfo() }));
}

/* ---------- 轮播排期：算出现在该显示第几张、还有多久换下一张 ---------- */

function readState() {
  try {
    return JSON.parse(localStorage.getItem(ROTATE_KEY) || 'null');
  } catch (err) {
    return null;
  }
}

function writeState(state) {
  try {
    localStorage.setItem(ROTATE_KEY, JSON.stringify(state));
  } catch (err) {
    /* localStorage 不可用时也不影响显示 */
  }
}

/** 随机抽一个和 current 不同的下标（只有一张时返回 0） */
function randomIndexAvoiding(current, count) {
  if (count <= 1) return 0;
  let i = Math.floor(Math.random() * (count - 1));
  if (i >= current) i += 1;                       // 跳过上一张，保证不连着重复
  return i;
}

/**
 * @param {number} step 0 = 按时间算（跨过几个周期就前进几张）；>0 = 手动立即前进 step 张
 */
function computeSchedule(step = 0) {
  const now = Date.now();
  if (!items.length) return { index: 0, remainMs: intervalMs };

  const st = readState();
  const valid = st && Number.isInteger(st.index) && st.index >= 0 && st.index < items.length
    && typeof st.since === 'number';
  const isRandom = order === 'random' && items.length > 1;

  let index;
  let since;
  if (!valid) {
    index = isRandom ? Math.floor(Math.random() * items.length) : 0;
    since = now;
  } else {
    index = st.index;
    since = st.since;
    if (step > 0) {
      index = isRandom ? randomIndexAvoiding(index, items.length) : (index + step) % items.length;
      since = now;
    } else if (now - since >= intervalMs) {
      if (isRandom) {
        index = randomIndexAvoiding(index, items.length);   // 每次换都随机，不重复上一张
      } else {
        const passed = Math.floor((now - since) / intervalMs);   // 睡眠/关机跨过的周期
        index = (index + passed) % items.length;
      }
      since = now;
    }
  }

  writeState({ index, since });
  return { index, remainMs: Math.max(2000, since + intervalMs - now) };
}

/* ---------- 换壁纸 ---------- */

function releaseLater(el, ms, seq) {
  setTimeout(() => {
    if (seq !== showSeq) return;                  // 这期间又换了一张，别把新的一层清掉
    if (el === video) {
      suppressError = true;
      video.pause();
      video.removeAttribute('src');
      video.load();                               // 释放解码器和文件句柄
      setTimeout(() => { suppressError = false; }, 0);
    } else {
      image.removeAttribute('src');
    }
  }, ms);
}

function activate(el, other, type) {
  el.classList.add('show');
  other.classList.remove('show');
  hasPainted = true;
  hideHint();
  if (type === 'video') {
    video.muted = true;
    ensurePlaying();
  } else if (!video.paused) {
    video.pause();
  }
}

async function showIndex(index) {
  if (!items.length) return;

  const seq = ++showSeq;
  currentIndex = ((index % items.length) + items.length) % items.length;
  const item = items[currentIndex];
  const type = item.type === 'image' ? 'image' : 'video';

  const src = await resolveSrc(item);
  if (seq !== showSeq) return;                    // 期间又切了一张，这次作废
  if (!src) {                                     // 上传的文件被删了 / 读不出来 → 跳过
    errorStreak += 1;
    if (errorStreak < items.length) rotateNow(1);
    return;
  }

  currentType = type;
  const el = type === 'video' ? video : image;
  const other = type === 'video' ? image : video;

  let activated = false;
  let fallbackTimer = 0;
  const listeners = [];

  const cleanup = () => {
    for (const [target, ev, fn] of listeners) target.removeEventListener(ev, fn);
    listeners.length = 0;
    clearTimeout(fallbackTimer);
  };

  const onActivate = () => {
    if (activated) return;
    activated = true;
    cleanup();
    errorStreak = 0;
    activate(el, other, type);
  };

  const onReady = (target, ev) => {
    target.addEventListener(ev, onActivate);
    listeners.push([target, ev, onActivate]);
  };

  if (type === 'video') {
    if (item.poster) video.poster = item.poster;
    if (video.getAttribute('src') !== src) {
      video.src = src;
      video.load();
    }
    video.muted = true;
    video.play().catch(() => { /* 自动播放被拦时由 ensurePlaying 兜底 */ });

    if (video.readyState >= 2) {
      onActivate();
    } else {
      onReady(video, 'loadeddata');
      onReady(video, 'canplay');
      onReady(video, 'playing');
      if (!hasPainted) onActivate();                       // 首屏不等，直接显示
      else fallbackTimer = setTimeout(onActivate, READY_TIMEOUT_MS);
    }
  } else {
    if (image.getAttribute('src') !== src) image.src = src;
    if (image.complete && image.naturalWidth > 0) {
      onActivate();
    } else {
      onReady(image, 'load');
      if (!hasPainted) onActivate();                       // 首屏不等，直接显示
      else fallbackTimer = setTimeout(onActivate, READY_TIMEOUT_MS);
    }
  }

  // 淡出结束后把另一层彻底释放掉
  releaseLater(other, FADE_MS + 300, seq);
}

function armTimer(remainMs) {
  clearTimeout(rotateTimer);
  rotateTimer = setTimeout(() => {
    const next = computeSchedule(0);
    if (next.index !== currentIndex) {
      showIndex(next.index);
      armTimer(computeSchedule(0).remainMs);
    } else {
      armTimer(Math.max(2000, next.remainMs));
    }
  }, Math.min(Math.max(2000, remainMs), 6 * 60 * 60 * 1000));
}

function rotateNow(step = 1) {
  if (!items.length) return;
  const { index } = computeSchedule(step);
  showIndex(index);
  armTimer(computeSchedule(0).remainMs);
}

/* ---------- 播放控制 ---------- */

async function ensurePlaying({ gesture = false } = {}) {
  if (currentType !== 'video') { hideHint(); return; }
  if (!video.getAttribute('src')) return;
  if (!video.paused || !video.isConnected) { hideHint(); return; }
  try {
    await video.play();
    hideHint();
  } catch (err) {
    if (!video.muted) {
      video.muted = true;
      try {
        await video.play();
        hideHint();
      } catch (err2) {
        showHint('点击任意位置开始播放');
      }
    } else {
      showHint(gesture ? '播放失败，正在切换下一张壁纸…' : '点击任意位置开始播放');
    }
  }
}

function togglePlay() {
  if (currentType !== 'video') return;           // 图片壁纸没有播放/暂停
  if (video.paused) {
    userPaused = false;
    ensurePlaying({ gesture: true });
  } else {
    userPaused = true;
    video.pause();
  }
}

function toggleMute() {
  video.muted = !video.muted;
  if (!video.muted && video.volume === 0) video.volume = 1;
}

/* ---------- 搜索框 ---------- */

const RE_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const RE_DOMAIN = /^[^\s/?#@]+\.[a-z]{2,}(:\d+)?([/?#]\S*)?$/i;

function toUrl(text) {
  if (RE_SCHEME.test(text)) return text;
  if (!/\s/.test(text) && RE_DOMAIN.test(text)) return 'https://' + text;
  return null;
}

async function runSearch(text) {
  const url = toUrl(text);
  if (url) {
    location.assign(url);
    return;
  }
  if (window.chrome && chrome.search && typeof chrome.search.query === 'function') {
    try {
      await chrome.search.query({ text, disposition: 'CURRENT_TAB' });
      return;
    } catch (err) {
      /* 浏览器不支持时落到下面的兜底 */
    }
  }
  location.assign(BING + encodeURIComponent(text));
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  runSearch(text);
});

function focusSearch() {
  try {
    input.focus({ preventScroll: true });
  } catch (err) {
    input.focus();
  }
}

/* ---------- 事件 ---------- */

video.addEventListener('playing', () => { errorStreak = 0; hideHint(); });

function onMediaError() {
  if (suppressError) return;
  errorStreak += 1;
  if (items.length > 1 && errorStreak <= items.length) {
    rotateNow(1);                                  // 这一张坏了就跳下一张
  } else {
    showHint('壁纸加载失败：点右下角齿轮换一张，或检查 media/playlist.json');
  }
}

video.addEventListener('error', onMediaError);
image.addEventListener('error', onMediaError);

hint.addEventListener('click', () => {
  if (!items.length) {                    // 空库时点提示直接开管理面板
    const btn = document.getElementById('openPanel');
    if (btn) btn.click();
    return;
  }
  ensurePlaying({ gesture: true });
});

// 暂停时点击页面空白处恢复播放（点搜索框 / 壁纸面板时不动壁纸）
document.addEventListener('click', (e) => {
  const target = e.target instanceof Element ? e.target : null;
  if (target && target.closest('#searchForm, #wpPanel, #openPanel')) return;
  if (currentType === 'video' && video.paused && video.getAttribute('src')) {
    userPaused = false;
    ensurePlaying({ gesture: true });
  }
}, true);

document.addEventListener('keydown', (e) => {
  const panelOpen = document.body.classList.contains('panel-open');
  const typing = e.target === input || (e.target instanceof Element && e.target.isContentEditable);

  if (typing) {
    if (e.key === 'Escape') {
      input.value = '';
      input.blur();
    }
    return;                       // 打字时不要触发快捷键
  }

  if (panelOpen) return;          // 面板开着时，按键都交给面板

  // 直接打字就自动跳到搜索框（空格除外，空格留给播放/暂停）
  if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing) {
    focusSearch();
    return;
  }

  if (e.code === 'Space') {
    e.preventDefault();
    togglePlay();
  } else if (e.code === 'KeyM') {
    e.preventDefault();
    toggleMute();
  } else if (e.code === 'KeyN') {
    e.preventDefault();
    rotateNow(1);                 // 立即换下一张
  }
});

// 后台自动暂停 / 前台续播；回到前台顺便检查是不是该换壁纸了
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (currentType === 'video' && !video.paused) {
      autoPaused = true;
      video.pause();
    }
  } else {
    if (autoPaused && !userPaused) {
      autoPaused = false;
      ensurePlaying();
    }
    if (!items.length) return;
    const { index, remainMs } = computeSchedule(0);
    if (index !== currentIndex) showIndex(index);
    armTimer(remainMs);
  }
});

window.addEventListener('focus', () => {
  if (autoPaused && !userPaused) {
    autoPaused = false;
    ensurePlaying();
  }
});

/* ---------- 面板发来的消息 ---------- */

// 上传 / 删除之后：重新合并列表，但正在显示的这张尽量不动
window.addEventListener('wallpapers-changed', async (ev) => {
  const curKey = items[currentIndex] ? items[currentIndex].key : '';
  try {
    localMetas = Store ? await Store.listWallpapers() : [];
  } catch (err) {
    localMetas = [];
  }
  buildItems();
  emitInfo();

  if (!items.length) {
    clearTimeout(rotateTimer);
    video.pause();
    video.removeAttribute('src');
    image.removeAttribute('src');
    video.classList.remove('show');
    image.classList.remove('show');
    hasPainted = false;
    showHint('还没有壁纸：把图片 / 视频拖进这个页面，或点右下角齿轮添加');
    return;
  }

  // 刚上传完：直接切到这张，让人马上看得见效果
  const pickId = ev && ev.detail && ev.detail.pickId;
  if (pickId) {
    const pickIdx = items.findIndex((it) => it.kind === 'local' && it.id === pickId);
    if (pickIdx >= 0) {
      writeState({ index: pickIdx, since: Date.now() });
      showIndex(pickIdx);
      armTimer(intervalMs);
      return;
    }
  }

  const stillThere = curKey ? items.findIndex((it) => it.key === curKey) : -1;
  if (stillThere >= 0) {
    currentIndex = stillThere;                    // 只是下标挪了位置，画面不用动
    const st = readState() || {};
    writeState({ index: currentIndex, since: typeof st.since === 'number' ? st.since : Date.now() });
    armTimer(computeSchedule(0).remainMs);
  } else {
    writeState({ index: 0, since: Date.now() });
    showIndex(0);
    armTimer(computeSchedule(0).remainMs);
  }
});

// 面板里点「设为当前」
window.addEventListener('wallpaper-pick', (e) => {
  const id = e && e.detail && e.detail.id;
  if (!id) return;
  const idx = items.findIndex((it) => it.kind === 'local' && it.id === id);
  if (idx < 0) return;
  writeState({ index: idx, since: Date.now() });
  showIndex(idx);
  armTimer(intervalMs);
});

// 面板里改间隔 / 顺序
window.addEventListener('wallpaper-settings', (e) => {
  const d = (e && e.detail) || {};
  if (Number.isFinite(d.intervalMinutes) && d.intervalMinutes > 0) {
    intervalMs = d.intervalMinutes * 60 * 1000;
  }
  if (d.order === 'random' || d.order === 'sequential') order = d.order;
  if (items.length) {
    const sched = computeSchedule(0);
    if (sched.index !== currentIndex) showIndex(sched.index);
    armTimer(sched.remainMs);
  }
});

// 面板里点「立即换一张」
window.addEventListener('wallpaper-next', () => rotateNow(1));

/* ---------- 初始化 ---------- */

video.muted = true;      // 静音是自动播放的前提
video.loop = true;
video.playsInline = true;

async function loadPlaylist() {
  remoteItems = [];
  // 先读个人本地清单 playlist.local.json（导入工具生成，不入库、不随扩展分发），
  // 没有再读随扩展发布的 playlist.json（默认空）
  for (const name of ['media/playlist.local.json', 'media/playlist.json']) {
    try {
      const res = await fetch(name, { cache: 'no-store' });
      if (!res.ok) continue;
      const data = await res.json();

      const list = Array.isArray(data.items) ? data.items.filter((it) => it && it.file) : [];
      if (!list.length && name.endsWith('local.json')) continue;
      remoteItems = list.map((it) => ({
        key: 'r:' + it.file,
        kind: 'remote',
        src: it.file,
        type: it.type === 'image' ? 'image' : 'video',
        title: it.title || '',
        poster: it.poster || ''
      }));

      const mins = Number(data.intervalMinutes);
      if (Number.isFinite(mins) && mins > 0) intervalMs = mins * 60 * 1000;
      if (data.order === 'random') order = 'random';
      else if (data.order === 'sequential') order = 'sequential';
      break;
    } catch (err) {
      /* 下一个清单 */
    }
  }
}

async function loadLocal() {
  if (!Store) { localMetas = []; return; }
  try {
    localMetas = await Store.listWallpapers();
  } catch (err) {
    localMetas = [];
  }
}

async function loadSettings() {
  if (!Store) return;
  try {
    const s = await Store.getSettings();
    if (Number.isFinite(s.intervalMinutes) && s.intervalMinutes > 0) {
      intervalMs = s.intervalMinutes * 60 * 1000;
    }
    if (s.order === 'random' || s.order === 'sequential') order = s.order;
  } catch (err) {
    /* 用默认值 */
  }
}

(async function start() {
  await loadPlaylist();
  await loadSettings();
  await loadLocal();
  buildItems();
  emitInfo();

  if (!items.length) {
    showHint('还没有壁纸：把图片 / 视频拖进这个页面，或点右下角齿轮添加');
    return;
  }

  const { index, remainMs } = computeSchedule(0);
  showIndex(index);
  armTimer(remainMs);
})();

focusSearch();
window.addEventListener('load', () => setTimeout(focusSearch, 0));
