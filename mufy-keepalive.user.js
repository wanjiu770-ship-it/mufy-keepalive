// ==UserScript==
// @name         iOS 后台保活 · chat.mufy.ai（歌单版）
// @namespace    local.keepalive.mufy
// @version      3.3
// @description  在 chat.mufy.ai 上挂一个一直在播放的音频：可自建歌单、可导入手机本地音频；歌单留空时播放近乎无声的音频保活；悬浮球可拖动
// @match        https://chat.mufy.ai/*
// @match        https://*.mufy.ai/*
// @grant        none
// @run-at       document-idle
// @noframes
// @updateURL    https://raw.githubusercontent.com/wanjiu770-ship-it/mufy-keepalive/main/mufy-keepalive.user.js
// @downloadURL  https://raw.githubusercontent.com/wanjiu770-ship-it/mufy-keepalive/main/mufy-keepalive.user.js
// ==/UserScript==

/*
 * 用法
 * 1. 右下角 🎧 可按住拖动，位置会记住。
 * 2. 「导入文件」可以从「文件」App 里选本机音频（mp3 / m4a / wav），存进浏览器本地，之后一直能播。
 * 3. 「添加链接」粘贴音频直链，每行一首，支持「名称|URL」。
 * 4. 「静音保活」= 只播放几乎听不见的循环音，纯保活用。
 * 5. 音量用手机侧边音量键（iOS 不允许网页改音量）。
 */

(function () {
  'use strict';

  const CONFIG = { silentAmplitude: 2, showNotification: true };

  const KEY = 'mufy_keepalive_v31';
  const POS_KEY = 'mufy_keepalive_fab_pos';
  const FAB = 50;
  const MODES = [
    { k: 'list', label: '列表循环' },
    { k: 'one', label: '单曲循环' },
    { k: 'seq', label: '播完转静音' }
  ];

  const ACCENT = '#78e6ad';
  const ACCENT_DIM = 'rgba(120,230,173,.16)';
  const TEXT = '#e9ecef';
  const MUTED = 'rgba(233,236,239,.55)';
  const LINE = 'rgba(255,255,255,.09)';

  // ---------- 近乎无声的循环 WAV ----------
  function makeSilentWavDataUri(seconds, sampleRate, amplitude) {
    const n = Math.floor(seconds * sampleRate);
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const w = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, (i % 2 ? amplitude : -amplitude), true);
    const bytes = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return 'data:audio/wav;base64,' + btoa(s);
  }
  const SILENT_SRC = makeSilentWavDataUri(2, 8000, CONFIG.silentAmplitude);

  // ---------- 本地音频库（IndexedDB） ----------
  const memFiles = Object.create(null);   // 浏览器不给存时的兜底（仅本次有效）
  let dbPromise = null;
  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((res, rej) => {
      const req = indexedDB.open('mufy_ka_audio', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
      };
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    return dbPromise;
  }
  function idbPut(rec) {
    return openDB().then(db => new Promise((res, rej) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').put(rec);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    }));
  }
  function idbGet(id) {
    return openDB().then(db => new Promise((res, rej) => {
      const tx = db.transaction('files', 'readonly');
      const r = tx.objectStore('files').get(id);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  }
  function idbDel(id) {
    return openDB().then(db => new Promise((res, rej) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').delete(id);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    }));
  }
  function getFileBlob(id) {
    return idbGet(id)
      .then(rec => (rec && rec.blob) ? rec.blob : (memFiles[id] || null))
      .catch(() => memFiles[id] || null);
  }

  // ---------- 状态 ----------
  let tracks = [];        // {kind:'url'|'file', name, url?, id?}
  let idx = -1;
  let mode = 'list';
  let musicOn = false;
  let running = false;
  let audioEl = null;
  let curObjUrl = null;
  let startedAt = 0;
  let tickTimer = null;

  try {
    const s = JSON.parse(localStorage.getItem(KEY) || '{}');
    if (Array.isArray(s.tracks)) {
      tracks = s.tracks.filter(t => t && (t.url || t.id)).map(t =>
        t.kind ? t : { kind: 'url', name: t.name, url: t.url });
    }
    if (typeof s.idx === 'number') idx = s.idx;
    if (MODES.some(m => m.k === s.mode)) mode = s.mode;
    if (typeof s.musicOn === 'boolean') musicOn = s.musicOn;
    if (s.fake) window.__kaFake = true;
  } catch (e) {}

  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify({
        tracks: tracks.map(t => t.kind === 'file'
          ? { kind: 'file', name: t.name, id: t.id }
          : { kind: 'url', name: t.name, url: t.url }),
        idx, mode, musicOn, fake: fakeCb.checked
      }));
    } catch (e) {}
  }

  // ---------- 悬浮球 ----------
  const btn = document.createElement('div');
  btn.setAttribute('data-ka', 'fab');
  btn.textContent = '🎧';
  Object.assign(btn.style, {
    position: 'fixed', width: FAB + 'px', height: FAB + 'px', borderRadius: '50%',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontSize: '21px', lineHeight: '1', zIndex: 2147483000,
    background: 'rgba(24,26,30,.72)',
    WebkitBackdropFilter: 'blur(14px) saturate(160%)',
    backdropFilter: 'blur(14px) saturate(160%)',
    border: '1px solid rgba(255,255,255,.14)',
    boxShadow: '0 6px 20px rgba(0,0,0,.45), inset 0 1px 0 rgba(255,255,255,.10)',
    userSelect: 'none', WebkitUserSelect: 'none',
    touchAction: 'none', WebkitTapHighlightColor: 'transparent',
    transition: 'transform .12s ease, box-shadow .2s ease',
    padding: '0', boxSizing: 'border-box'
  });

  const dot = document.createElement('div');
  Object.assign(dot.style, {
    position: 'absolute', right: '5px', bottom: '5px', width: '9px', height: '9px',
    borderRadius: '50%', background: MUTED, boxShadow: '0 0 0 2px rgba(24,26,30,.9)',
    transition: 'background .2s ease'
  });
  btn.appendChild(dot);

  // ---------- 位置 ----------
  function clampPos(x, y) {
    const vw = window.innerWidth, vh = window.innerHeight;
    const minX = 6, maxX = vw - FAB - 6;
    const minY = 56;
    const maxY = vh - FAB - 12;
    return {
      x: Math.min(Math.max(x, minX), Math.max(minX, maxX)),
      y: Math.min(Math.max(y, minY), Math.max(minY, maxY))
    };
  }
  function setFabPos(x, y, persist) {
    const p = clampPos(x, y);
    btn.style.left = p.x + 'px';
    btn.style.top = p.y + 'px';
    btn.style.right = 'auto';
    btn.style.bottom = 'auto';
    if (persist) { try { localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch (e) {} }
  }
  function restoreFabPos() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null'); } catch (e) {}
    if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') setFabPos(saved.x, saved.y, false);
    else setFabPos(window.innerWidth - FAB - 14, window.innerHeight - 120, false);
  }

  // ---------- 面板 ----------
  const panel = document.createElement('div');
  panel.setAttribute('data-ka', 'panel');
  Object.assign(panel.style, {
    position: 'fixed', width: '292px', maxHeight: '70vh', boxSizing: 'border-box',
    background: 'rgba(22,24,28,.94)',
    WebkitBackdropFilter: 'blur(22px) saturate(170%)',
    backdropFilter: 'blur(22px) saturate(170%)',
    border: '1px solid rgba(255,255,255,.10)',
    borderRadius: '18px', padding: '14px',
    boxShadow: '0 18px 46px rgba(0,0,0,.6), inset 0 1px 0 rgba(255,255,255,.06)',
    color: TEXT, fontFamily: '-apple-system, "SF Pro Text", sans-serif',
    fontSize: '13px', lineHeight: '1.45', zIndex: 2147483001, display: 'none',
    overflow: 'hidden'
  });

  panel.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;">
      <div style="display:flex;align-items:center;gap:7px;">
        <div id="ka-dot" style="width:6px;height:6px;border-radius:50%;background:${MUTED};"></div>
        <div style="font-size:14px;font-weight:600;letter-spacing:.2px;">后台保活</div>
      </div>
      <div style="display:flex;align-items:center;gap:6px;">
        <div id="ka-mode" style="font-size:11px;color:${ACCENT};padding:3px 8px;border-radius:99px;
          background:${ACCENT_DIM};border:1px solid rgba(120,230,173,.28);">列表循环</div>
        <div id="ka-close" style="width:24px;height:24px;border-radius:50%;display:flex;align-items:center;
          justify-content:center;color:${MUTED};font-size:15px;background:rgba(255,255,255,.06);">×</div>
      </div>
    </div>

    <div id="ka-status" style="font-size:12px;color:${MUTED};margin-bottom:10px;min-height:16px;">未启动</div>

    <div id="ka-list" style="margin:0 -2px 10px;overflow-y:auto;max-height:168px;
      -webkit-overflow-scrolling:touch;"></div>

    <textarea id="ka-add" rows="2" placeholder="粘贴音频直链，每行一首，可写「名称|URL」"
      style="width:100%;box-sizing:border-box;padding:8px 10px;border-radius:11px;margin-bottom:8px;
      border:1px solid ${LINE};background:rgba(255,255,255,.045);color:${TEXT};
      font-size:12px;resize:none;outline:none;font-family:inherit;"></textarea>

    <div style="display:flex;gap:8px;margin-bottom:8px;">
      <div id="ka-plus" style="flex:1;height:34px;border-radius:11px;display:flex;align-items:center;
        justify-content:center;border:1px solid ${LINE};background:rgba(255,255,255,.05);
        font-size:12.5px;font-weight:500;">＋ 添加链接</div>
      <div id="ka-file" style="position:relative;overflow:hidden;flex:1;height:34px;border-radius:11px;
        display:flex;align-items:center;justify-content:center;
        border:1px solid rgba(120,230,173,.32);background:${ACCENT_DIM};
        color:${ACCENT};font-size:12.5px;font-weight:500;">⤓ 导入文件</div>
    </div>

    <div style="display:flex;gap:8px;">
      <div id="ka-silent" style="flex:1;height:36px;border-radius:11px;display:flex;align-items:center;
        justify-content:center;background:${ACCENT};color:#06281b;font-size:13px;font-weight:600;">静音保活</div>
      <div id="ka-stop" style="width:64px;height:36px;border-radius:11px;display:flex;align-items:center;
        justify-content:center;background:rgba(255,255,255,.07);color:${TEXT};font-size:13px;">停止</div>
    </div>

    <label style="display:flex;align-items:center;gap:7px;margin-top:11px;font-size:11.5px;color:${MUTED};">
      <input id="ka-fake" type="checkbox" style="margin:0;accent-color:${ACCENT};">
      伪装页面常亮（隐藏就停转时才勾）
    </label>
  `;

  const listEl = panel.querySelector('#ka-list');
  const statusEl = panel.querySelector('#ka-status');
  const addEl = panel.querySelector('#ka-add');
  const modeBtn = panel.querySelector('#ka-mode');
  const plusBtn = panel.querySelector('#ka-plus');
  const fileBtn = panel.querySelector('#ka-file');
  const silentBtn = panel.querySelector('#ka-silent');
  const stopBtn = panel.querySelector('#ka-stop');
  const fakeCb = panel.querySelector('#ka-fake');
  const dotTop = panel.querySelector('#ka-dot');
  const closeBtn = panel.querySelector('#ka-close');

  // 文件选择器：透明覆盖在按钮上，直接点=直接触发原生选择器（不靠 JS 转发）
  // 不写 accept 属性，iOS 才会给出「浏览 / 选取文件」入口；写了 audio/* 常常只剩照片
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.setAttribute('data-ka', 'file-input');
  Object.assign(fileInput.style, {
    position: 'absolute', left: '0', top: '0', width: '100%', height: '100%',
    opacity: '0', cursor: 'pointer', zIndex: '5', margin: '0', padding: '0', border: '0'
  });
  fileBtn.appendChild(fileInput);

  if (window.__kaFake) { fakeCb.checked = true; delete window.__kaFake; }

  function mount() {
    if (!document.body) return;
    if (!btn.isConnected) document.body.appendChild(btn);
    if (!panel.isConnected) document.body.appendChild(panel);
    if (!fileInput.isConnected) fileBtn.appendChild(fileInput);
  }
  mount();
  restoreFabPos();

  function setStatus(t, active) {
    statusEl.textContent = t;
    statusEl.style.color = active ? ACCENT : MUTED;
    dot.style.background = active ? ACCENT : MUTED;
    dotTop.style.background = active ? ACCENT : MUTED;
    dot.style.boxShadow = active
      ? '0 0 0 2px rgba(24,26,30,.9), 0 0 10px rgba(120,230,173,.9)'
      : '0 0 0 2px rgba(24,26,30,.9)';
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function renderList() {
    modeBtn.textContent = (MODES.find(m => m.k === mode) || MODES[0]).label;
    if (!tracks.length) {
      listEl.innerHTML = `<div style="padding:10px 2px;font-size:11.5px;color:${MUTED};">歌单空 · 当前为静音保活</div>`;
      return;
    }
    listEl.innerHTML = tracks.map((t, i) => {
      const on = i === idx;
      const badge = t.kind === 'file'
        ? `<span style="font-size:9.5px;padding:1px 5px;border-radius:6px;margin-right:6px;
            background:rgba(120,230,173,.16);color:${ACCENT};">本机</span>`
        : '';
      return `
      <div style="position:relative;display:flex;align-items:center;gap:8px;padding:9px 10px;
        margin-bottom:5px;border-radius:11px;
        background:${on ? 'rgba(120,230,173,.11)' : 'rgba(255,255,255,.035)'};
        border:1px solid ${on ? 'rgba(120,230,173,.25)' : 'transparent'};">
        ${on ? `<div style="position:absolute;left:0;top:9px;bottom:9px;width:2.5px;border-radius:2px;background:${ACCENT};"></div>` : ''}
        <div class="ka-play" data-i="${i}" style="flex:1;min-width:0;display:flex;align-items:center;
          overflow:hidden;font-size:12.5px;color:${on ? ACCENT : TEXT};padding-left:2px;">
          ${badge}<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;">
          ${esc(t.name || t.url || '未命名')}</span>
        </div>
        <div class="ka-del" data-i="${i}" style="width:22px;height:22px;border-radius:50%;display:flex;
          align-items:center;justify-content:center;color:${MUTED};font-size:14px;
          background:rgba(255,255,255,.05);flex:none;">×</div>
      </div>`;
    }).join('');
  }

  function placePanel() {
    panel.style.display = 'block';
    const pw = panel.offsetWidth || 292;
    const ph = panel.offsetHeight || 340;
    const vw = window.innerWidth, vh = window.innerHeight;
    const r = btn.getBoundingClientRect();
    let left = r.left + r.width / 2 - pw / 2;
    left = Math.max(8, Math.min(vw - pw - 8, left));
    let top = r.top - ph - 12;
    if (top < 56) top = r.bottom + 12;
    if (top + ph > vh - 8) top = Math.max(56, vh - ph - 8);
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  // ---------- 音频 ----------
  function ensureAudio() {
    if (audioEl) return audioEl;
    audioEl = new Audio();
    audioEl.preload = 'auto';
    audioEl.setAttribute('playsinline', '');
    audioEl.setAttribute('webkit-playsinline', '');
    audioEl.loop = false;

    audioEl.addEventListener('ended', () => {
      if (!running) return;
      if (mode === 'one') {
        if (audioEl.src.startsWith('blob:')) { audioEl.currentTime = 0; audioEl.play().catch(() => {}); }
        else { audioEl.currentTime = 0; audioEl.play().catch(() => {}); }
        return;
      }
      const next = idx + 1;
      if (next < tracks.length) playTrack(next);
      else if (mode === 'list') playTrack(0);
      else playSilent();
    });

    audioEl.addEventListener('pause', () => {
      if (!running || audioEl.ended) return;
      setTimeout(() => {
        if (running && audioEl && audioEl.paused && !audioEl.ended) audioEl.play().catch(() => {});
      }, 900);
    });

    audioEl.addEventListener('playing', () => { updateNotification(); startTick(); });
    return audioEl;
  }

  function startTick() {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(() => {
      if (!running) return;
      const sec = Math.round((Date.now() - startedAt) / 1000);
      const cur = (musicOn && tracks[idx]) ? (tracks[idx].name || '曲目') : '静音保活';
      setStatus(`${musicOn ? '播放中 · ' : ''}${cur} · ${sec}s`, true);
    }, 1000);
  }

  function updateNotification() {
    if (!CONFIG.showNotification || !('mediaSession' in navigator)) return;
    try {
      const t = musicOn && tracks[idx];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t ? (t.name || '曲目') : '后台保活（静音）',
        artist: 'mufy keepalive',
        album: location.hostname
      });
      navigator.mediaSession.playbackState = 'playing';
    } catch (e) {}
  }

  function startPlayback(src, label) {
    const el = ensureAudio();
    running = true;
    startedAt = Date.now();
    el.src = src;
    const p = el.play();
    if (p && p.then) {
      p.then(() => { setStatus('播放中：' + label, true); startTick(); })
        .catch(err => setStatus('播放失败：' + err.message, false));
    }
  }

  function playSilent() {
    musicOn = false;
    startPlayback(SILENT_SRC, '静音保活');
    save(); renderList();
  }

  function playTrack(i) {
    if (!tracks.length) return playSilent();
    if (i < 0 || i >= tracks.length) i = 0;
    idx = i; musicOn = true;
    const t = tracks[i];
    if (t.kind === 'file') {
      getFileBlob(t.id).then(blob => {
        if (!blob) { setStatus('本地文件丢了，重新导入一次', false); return; }
        if (curObjUrl) { try { URL.revokeObjectURL(curObjUrl); } catch (e) {} }
        curObjUrl = URL.createObjectURL(blob);
        startPlayback(curObjUrl, t.name || '本地音频');
      }).catch(err => setStatus('读取本地文件失败：' + err.message, false));
    } else {
      startPlayback(t.url, t.name || '曲目');
    }
    save(); renderList();
  }

  function stopAll() {
    running = false;
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (audioEl) { try { audioEl.pause(); } catch (e) {} }
    if ('mediaSession' in navigator) { try { navigator.mediaSession.playbackState = 'none'; } catch (e) {} }
    setStatus('已停止', false);
    save();
  }

  // ---------- 伪装可见 ----------
  let patched = false;
  function patchVisible() {
    if (patched) return;
    try {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      Object.defineProperty(document, 'webkitHidden', { configurable: true, get: () => false });
      Object.defineProperty(document, 'webkitVisibilityState', { configurable: true, get: () => 'visible' });
      document.hasFocus = function () { return true; };
      const swallow = e => e.stopImmediatePropagation();
      document.addEventListener('visibilitychange', swallow, true);
      document.addEventListener('webkitvisibilitychange', swallow, true);
      window.addEventListener('blur', swallow, true);
      patched = true;
    } catch (e) {}
  }

  // ---------- 歌单操作 ----------
  function nameFromUrl(u) {
    try {
      const p = decodeURIComponent(new URL(u, location.href).pathname);
      const base = p.split('/').filter(Boolean).pop() || u;
      return base.replace(/\.[a-z0-9]+$/i, '');
    } catch (e) { return u.slice(0, 30); }
  }

  function addTracks(text) {
    const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
    let added = 0;
    lines.forEach(line => {
      const parts = line.split('|');
      let name = '', url = '';
      if (parts.length >= 2) { name = parts[0].trim(); url = parts.slice(1).join('|').trim(); }
      else url = line;
      if (!/^(https?:|data:audio)/i.test(url)) return;
      if (tracks.some(t => t.url === url)) return;
      tracks.push({ kind: 'url', name: name || nameFromUrl(url), url });
      added++;
    });
    addEl.value = '';
    save(); renderList();
    setStatus(added ? `已添加 ${added} 首，点曲目播放` : '没识别到有效链接（需 https 直链）', added > 0);
  }

  function importFiles(fileList) {
    const list = Array.from(fileList || []).filter(f =>
      /^audio\//i.test(f.type) || /\.(mp3|m4a|aac|wav|ogg|flac)$/i.test(f.name));
    if (list.length && list.length < Array.from(fileList).length) {
      setStatus(`收到 ${fileList.length} 个，其中 ${list.length} 个是音频`, false);
    }
    if (!list.length) {
      const names = Array.from(fileList || []).map(f => `${f.name}(${f.type || '无类型'})`).slice(0, 2).join('、');
      setStatus('选到了但不像音频：' + (names || '空'), false);
      return;
    }
    let added = 0;
    const tasks = list.map(f => {
      const id = 'f' + Date.now() + Math.random().toString(36).slice(2, 7);
      return idbPut({ id, name: f.name, blob: f }).then(() => {
        tracks.push({ kind: 'file', id, name: f.name.replace(/\.[^.]+$/, '') });
        added++;
      }).catch(() => {
        // 浏览器不给存（隐私模式 / 配额），先放进内存，本次能听、刷新会丢
        memFiles[id] = f;
        tracks.push({ kind: 'file', id, name: f.name.replace(/\.[^.]+$/, '') });
        added++;
      });
    });
    Promise.all(tasks).then(() => {
      save(); renderList();
      setStatus(added ? `已导入 ${added} 首，点曲目播放` : '导入失败', added > 0);
    });
  }

  listEl.addEventListener('click', e => {
    const del = e.target.closest('.ka-del');
    if (del) {
      const i = Number(del.dataset.i);
      const t = tracks[i];
      if (t && t.kind === 'file') idbDel(t.id).catch(() => {});
      tracks.splice(i, 1);
      if (idx > i) idx--;
      else if (idx === i) idx = Math.min(idx, tracks.length - 1);
      save(); renderList();
      if (!tracks.length) playSilent();
      return;
    }
    const play = e.target.closest('.ka-play');
    if (play) playTrack(Number(play.dataset.i));
  });

  plusBtn.addEventListener('click', () => addTracks(addEl.value));
  // fileBtn 上盖着一个透明 input，点击直接落到原生选择器，不再用 JS 转发
  fileInput.addEventListener('change', () => {
    const fs = fileInput.files;
    if (!fs || !fs.length) { setStatus('没选到文件', false); return; }
    try { console.log('[keepalive] picked', Array.from(fs).map(f => f.name + ' / ' + (f.type || 'no-type'))); } catch (e) {}
    importFiles(fs);
    fileInput.value = '';
  });
  silentBtn.addEventListener('click', () => playSilent());
  stopBtn.addEventListener('click', () => stopAll());
  closeBtn.addEventListener('click', () => { panel.style.display = 'none'; });
  modeBtn.addEventListener('click', () => {
    const i = MODES.findIndex(m => m.k === mode);
    mode = MODES[(i + 1) % MODES.length].k;
    save(); renderList(); setStatus('模式：' + MODES.find(m => m.k === mode).label, running);
  });
  fakeCb.addEventListener('change', () => { if (fakeCb.checked) patchVisible(); save(); });

  [plusBtn, fileBtn, silentBtn, stopBtn, modeBtn, closeBtn].forEach(el => {
    el.style.transition = 'transform .12s ease, opacity .12s ease';
    el.style.cursor = 'pointer';
    el.addEventListener('pointerdown', () => { el.style.transform = 'scale(.96)'; el.style.opacity = '.85'; });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev =>
      el.addEventListener(ev, () => { el.style.transform = 'scale(1)'; el.style.opacity = '1'; }));
  });

  // ---------- 悬浮球：拖动 / 点击 ----------
  let dragging = false, moved = false, sx = 0, sy = 0, sl = 0, st = 0;

  btn.addEventListener('pointerdown', e => {
    dragging = true; moved = false;
    sx = e.clientX; sy = e.clientY;
    sl = parseFloat(btn.style.left) || 0;
    st = parseFloat(btn.style.top) || 0;
    btn.style.transition = 'none';
    try { btn.setPointerCapture(e.pointerId); } catch (err) {}
  });

  btn.addEventListener('pointermove', e => {
    if (!dragging) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (!moved && Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
    moved = true;
    btn.style.transform = 'scale(1.06)';
    btn.style.opacity = '.92';
    setFabPos(sl + dx, st + dy, false);
    if (panel.style.display === 'block') placePanel();
  });

  function endDrag() {
    if (!dragging) return;
    dragging = false;
    btn.style.transition = 'transform .12s ease, box-shadow .2s ease';
    btn.style.transform = 'scale(1)';
    btn.style.opacity = '1';
    if (moved) {
      setFabPos(parseFloat(btn.style.left) || 0, parseFloat(btn.style.top) || 0, true);
    } else {
      if (panel.style.display === 'block') panel.style.display = 'none';
      else { placePanel(); renderList(); }
    }
  }
  btn.addEventListener('pointerup', endDrag);
  btn.addEventListener('pointercancel', endDrag);

  window.addEventListener('orientationchange', () => setTimeout(() => {
    setFabPos(parseFloat(btn.style.left) || 0, parseFloat(btn.style.top) || 0, true);
    if (panel.style.display === 'block') placePanel();
  }, 260));
  window.addEventListener('resize', () => {
    setFabPos(parseFloat(btn.style.left) || 0, parseFloat(btn.style.top) || 0, false);
  });

  // ---------- 首次点击自动启动（不接管自己的 UI） ----------
  const autoStart = (e) => {
    const t = e.target;
    if (t && t.closest && t.closest('[data-ka]')) return;
    document.removeEventListener('pointerdown', autoStart, true);
    document.removeEventListener('touchend', autoStart, true);
    if (running) return;
    if (fakeCb.checked) patchVisible();
    if (musicOn && tracks.length) playTrack(idx >= 0 && idx < tracks.length ? idx : 0);
    else playSilent();
  };
  document.addEventListener('pointerdown', autoStart, true);
  document.addEventListener('touchend', autoStart, true);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && running && audioEl && audioEl.paused && !audioEl.ended) audioEl.play().catch(() => {});
  });
  window.addEventListener('pageshow', () => {
    if (running && audioEl && audioEl.paused && !audioEl.ended) audioEl.play().catch(() => {});
  });

  setInterval(mount, 3000);

  renderList();
  setStatus(running ? '运行中' : '未启动', running);
})();
