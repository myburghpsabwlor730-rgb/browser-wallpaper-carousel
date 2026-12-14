/* 星降る海 · 壁纸本地库（IndexedDB）
 *
 *  为什么用 IndexedDB 而不是往 extension/media 里塞文件：
 *    网页是没法写扩展自己目录的，写进去了 Chrome 也会拒绝加载。
 *    IndexedDB 存在这个扩展的 origin 下，只要有 unlimitedStorage 权限就不会被清，
 *    加完壁纸不用重新打包、不用点「刷新扩展」，刷新一下新标签页就生效。
 *
 *  三个 object store：
 *    wallpapers  元信息（列表用，读起来很轻，一开新标签页只读这个）
 *    blobs       Blob 本体（真要显示时才取，避免一次把几百 MB 读进内存）
 *    kv          设置项（切换间隔 / 顺序）
 */
'use strict';

(function (global) {
  const DB_NAME = 'xingjiangrhai.wallpaper';
  const DB_VERSION = 1;
  const S_META = 'wallpapers';
  const S_BLOB = 'blobs';
  const S_KV = 'kv';

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (err) {
        reject(err);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(S_META)) {
          const s = db.createObjectStore(S_META, { keyPath: 'id' });
          s.createIndex('addedAt', 'addedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(S_BLOB)) {
          db.createObjectStore(S_BLOB, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(S_KV)) {
          db.createObjectStore(S_KV);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('数据库被其它标签页占用，请关掉其它新标签页再试'));
    });
    return dbPromise;
  }

  function makeId() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return global.crypto.randomUUID();
    }
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  const VIDEO_EXT = /\.(mp4|webm|mov|m4v|ogv|ogg|avi|mkv)$/i;
  const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|bmp|svg)$/i;

  /** 'video' / 'image' / ''（不认识） */
  function guessType(file) {
    const mime = (file && file.type) || '';
    if (/^video\//i.test(mime)) return 'video';
    if (/^image\//i.test(mime)) return 'image';
    const name = (file && file.name) || '';
    if (VIDEO_EXT.test(name)) return 'video';
    if (IMAGE_EXT.test(name)) return 'image';
    return '';
  }

  function mapError(err) {
    if (!err) return new Error('写入失败');
    if (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
      const e = new Error('浏览器存储空间不够了，先删掉几张旧壁纸再试');
      e.name = 'QuotaExceededError';
      return e;
    }
    return err instanceof Error ? err : new Error(String(err));
  }

  /** 加一张壁纸：元信息 + Blob 写在同一个事务里，要么都成功要么都不写 */
  function addWallpaper(file, opts) {
    const options = opts || {};
    const type = options.type || guessType(file);
    return openDB().then((db) => new Promise((resolve, reject) => {
      const meta = {
        id: makeId(),
        name: (file && file.name) || '未命名',
        type: type || 'image',
        mime: (file && file.type) || '',
        size: (file && file.size) || 0,
        addedAt: Date.now(),
        thumb: options.thumb || ''
      };
      let tx;
      try {
        tx = db.transaction([S_META, S_BLOB], 'readwrite');
      } catch (err) {
        reject(mapError(err));
        return;
      }
      tx.oncomplete = () => resolve(meta);
      tx.onerror = () => reject(mapError(tx.error));
      tx.onabort = () => reject(mapError(tx.error));
      try {
        tx.objectStore(S_META).put(meta);
        tx.objectStore(S_BLOB).put({ id: meta.id, blob: file });
      } catch (err) {
        reject(mapError(err));
      }
    }));
  }

  /** 只读元信息，按上传时间从早到晚（新加的一直排在最后，轮播顺序稳定） */
  function listWallpapers() {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(S_META, 'readonly');
      const req = tx.objectStore(S_META).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        rows.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
        resolve(rows);
      };
      req.onerror = () => reject(req.error);
    }));
  }

  /** 取 Blob 本体（只有真要显示这一张时才调用） */
  function getBlob(id) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(S_BLOB, 'readonly');
      const req = tx.objectStore(S_BLOB).get(id);
      req.onsuccess = () => resolve(req.result ? req.result.blob : null);
      req.onerror = () => reject(req.error);
    }));
  }

  function deleteWallpaper(id) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction([S_META, S_BLOB], 'readwrite');
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(mapError(tx.error));
      tx.objectStore(S_META).delete(id);
      tx.objectStore(S_BLOB).delete(id);
    }));
  }

  function clearWallpapers() {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction([S_META, S_BLOB], 'readwrite');
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(mapError(tx.error));
      tx.objectStore(S_META).clear();
      tx.objectStore(S_BLOB).clear();
    }));
  }

  function kvGet(key) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(S_KV, 'readonly');
      const req = tx.objectStore(S_KV).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  }

  function kvSet(key, value) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(S_KV, 'readwrite');
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(mapError(tx.error));
      tx.objectStore(S_KV).put(value, key);
    }));
  }

  /** { intervalMinutes, order } —— 没设置过的字段返回 undefined */
  async function getSettings() {
    try {
      const v = await kvGet('settings');
      return v && typeof v === 'object' ? v : {};
    } catch (err) {
      return {};
    }
  }

  /**
   * 保存设置（只传要改的字段）
   * 连点两下「间隔」和「顺序」时容易撞车：两次都是「读—改—写」，后一次可能读到前一次还没写完的旧值，
   * 把先写的那项冲掉。所以这里排个队，一次只跑一个。
   */
  let settingsChain = Promise.resolve();

  function saveSettings(patch) {
    const run = async () => {
      const cur = await getSettings();
      const next = Object.assign({}, cur, patch || {});
      await kvSet('settings', next);
      return next;
    };
    settingsChain = settingsChain.then(run, run);
    return settingsChain;
  }

  /** 已用空间（字节），拿不到就返回 0 */
  async function usageBytes() {
    try {
      if (navigator.storage && typeof navigator.storage.estimate === 'function') {
        const est = await navigator.storage.estimate();
        return (est && est.usage) || 0;
      }
    } catch (err) { /* 忽略 */ }
    return 0;
  }

  global.WallpaperStore = {
    guessType,
    addWallpaper,
    listWallpapers,
    getBlob,
    deleteWallpaper,
    clearWallpapers,
    getSettings,
    saveSettings,
    usageBytes
  };
})(window);
