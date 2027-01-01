// ==UserScript==
// @name         iOS 后台保活 · chat.mufy.ai
// @namespace    local.keepalive.mufy
// @version      4.1
// @description  轻量播放器 + 静音保活 + 备忘录 + 回顶回底。可拖悬浮球、可导入本机音频、进度条可拖动、被抢音频焦点自动重试
// @match        https://chat.mufy.ai/*
// @match        https://*.mufy.ai/*
// @grant        none
// @run-at       document-idle
// @noframes
// @updateURL    https://wanjiu770-ship-it.github.io/mufy-keepalive/mufy-keepalive.user.js
// @downloadURL  https://wanjiu770-ship-it.github.io/mufy-keepalive/mufy-keepalive.user.js
// ==/UserScript==

(function () {
  'use strict';

  // ===== 单例锁 / iframe 屏蔽 / 残骸清理 =====
  if (window.top !== window.self) return;          // 不进 iframe，杜绝"两个球"
  if (window.__MUFY_KA_V4__) return;               // 同文档被注入第二遍时直接退出
  window.__MUFY_KA_V4__ = true;
  try {
    document.querySelectorAll('[data-ka]').forEach(function (node) {
      if (node.getAttribute('data-ka') !== 'style') { try { node.remove(); } catch (e) {} }
    });
  } catch (e) {}

  // ===== 常量 =====
  var KEY = 'mufy_ka_v4';
  var LEGACY = ['mufy_keepalive_v31', 'mufy_keepalive_v3'];
  var POS_KEY = 'mufy_ka_fab_pos';
  var POS_KEY_OLD = 'mufy_keepalive_fab_pos';
  var FAB = 50;
  var MODES = [
    { k: 'list', label: '循环' },
    { k: 'one', label: '单曲' },
    { k: 'shuffle', label: '随机' }
  ];
  var INK = '#1a1a1a';
  var SUB = '#8e8e93';
  var HAIR = 'rgba(0,0,0,.07)';
  var SOFT = 'rgba(0,0,0,.045)';
  var GREEN = '#3ecf74';
  var AMBER = '#e0a63c';
  var GRAY = '#c7c7cc';
  var DANGER = '#8f3f3f';

  // ===== 近乎无声的循环 WAV（振幅 2/32767，纯 0 会被 WebKit 判为没出声）=====
  function makeSilentWav(seconds, rate, amp) {
    var n = Math.floor(seconds * rate);
    var buf = new ArrayBuffer(44 + n * 2);
    var v = new DataView(buf);
    function w(off, s) { for (var i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); }
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
    for (var i = 0; i < n; i++) v.setInt16(44 + i * 2, (i % 2 ? amp : -amp), true);
    var bytes = new Uint8Array(buf), s = '';
    for (var j = 0; j < bytes.length; j += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(j, j + 0x8000));
    return 'data:audio/wav;base64,' + btoa(s);
  }
  var SILENT_SRC = makeSilentWav(2, 8000, 2);

  // ===== 本地音频库 =====
  var memFiles = Object.create(null);
  var dbPromise = null;
  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (res, rej) {
      var req = indexedDB.open('mufy_ka_audio', 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
      };
      req.onsuccess = function () { res(req.result); };
      req.onerror = function () { rej(req.error); };
    });
    return dbPromise;
  }
  function idbPut(rec) {
    return openDB().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction('files', 'readwrite');
        tx.objectStore('files').put(rec);
        tx.oncomplete = function () { res(); };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }
  function idbGet(id) {
    return openDB().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction('files', 'readonly');
        var r = tx.objectStore('files').get(id);
        r.onsuccess = function () { res(r.result); };
        r.onerror = function () { rej(r.error); };
      });
    });
  }
  function idbDel(id) {
    return openDB().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction('files', 'readwrite');
        tx.objectStore('files').delete(id);
        tx.oncomplete = function () { res(); };
        tx.onerror = function () { rej(tx.error); };
      });
    }).catch(function () {});
  }
  function getFileBlob(id) {
    return idbGet(id).then(function (rec) {
      return (rec && rec.blob) ? rec.blob : (memFiles[id] || null);
    }).catch(function () { return memFiles[id] || null; });
  }

  // ===== 状态 =====
  var app = {
    tracks: [], idx: -1, mode: 'list', kaOn: false, fake: false,
    page: 0, exp: { src: false, ka: false }, notes: [],
    wantPlaying: null
  };

  function normalizeTracks(raw) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var t = raw[i];
      if (!t || (!t.url && !t.id)) continue;
      out.push(t.kind ? t : { kind: 'url', name: t.name, url: t.url });
    }
    return out;
  }
  function loadState() {
    var s = null;
    try { s = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) {}
    if (s) {
      app.tracks = normalizeTracks(s.tracks);
      if (typeof s.idx === 'number') app.idx = s.idx;
      if (s.mode && MODES.some(function (m) { return m.k === s.mode; })) app.mode = s.mode;
      app.kaOn = !!s.kaOn;
      app.fake = !!s.fake;
      app.notes = Array.isArray(s.notes) ? s.notes : [];
      if (s.wantPlaying === 'song' || s.wantPlaying === 'silent') app.wantPlaying = s.wantPlaying;
      if (s.exp && typeof s.exp === 'object') {
        app.exp.src = !!s.exp.src; app.exp.ka = !!s.exp.ka;
      }
      return;
    }
    for (var k = 0; k < LEGACY.length; k++) {
      var o = null;
      try { o = JSON.parse(localStorage.getItem(LEGACY[k]) || 'null'); } catch (e) {}
      if (!o) continue;
      app.tracks = normalizeTracks(o.tracks);
      if (typeof o.idx === 'number') app.idx = o.idx;
      if (o.mode === 'one') app.mode = 'one';
      if (o.musicOn === true) app.wantPlaying = 'song';
      else if (o.musicOn === false && !app.tracks.length) app.wantPlaying = 'silent';
      if (o.fake) app.fake = true;
      app.kaOn = false;
      saveState();
      return;
    }
  }
  function saveState() {
    try {
      localStorage.setItem(KEY, JSON.stringify({
        tracks: app.tracks.map(function (t) {
          return t.kind === 'file' ? { kind: 'file', name: t.name, id: t.id } : { kind: 'url', name: t.name, url: t.url };
        }),
        idx: app.idx, mode: app.mode, kaOn: app.kaOn, fake: app.fake,
        notes: app.notes, wantPlaying: app.wantPlaying,
        exp: app.exp
      }));
    } catch (e) {}
  }

  // ===== 样式表（只放动画）=====
  var styleEl = document.createElement('style');
  styleEl.setAttribute('data-ka', 'style');
  styleEl.textContent =
    '@keyframes kaBlink{0%,100%{opacity:1}50%{opacity:.2}}' +
    '.ka-blink{animation:kaBlink 1s ease-in-out infinite}' +
    '.ka-tap:active{transform:scale(.955);opacity:.82}' +
    '.ka-tap{transition:transform .12s ease,opacity .12s ease,background .2s ease}';
  (document.head || document.documentElement).appendChild(styleEl);

  // ===== 悬浮球 =====
  var btn = document.createElement('div');
  btn.setAttribute('data-ka', 'fab');
  btn.className = 'ka-tap';
  btn.innerHTML = '<span style="font-size:19px;line-height:1;filter:grayscale(1) brightness(.25);">🎧</span>';
  Object.assign(btn.style, {
    position: 'fixed', width: FAB + 'px', height: FAB + 'px', borderRadius: '50%',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    background: 'rgba(255,255,255,.86)',
    WebkitBackdropFilter: 'blur(16px) saturate(180%)', backdropFilter: 'blur(16px) saturate(180%)',
    border: '1px solid rgba(0,0,0,.08)',
    boxShadow: '0 6px 20px rgba(0,0,0,.18)',
    zIndex: 2147483000, userSelect: 'none', WebkitUserSelect: 'none',
    touchAction: 'none', WebkitTapHighlightColor: 'transparent', boxSizing: 'border-box',
    transition: 'transform .12s ease, opacity .12s ease'
  });
  var fabDot = document.createElement('div');
  Object.assign(fabDot.style, {
    position: 'absolute', right: '4px', bottom: '4px', width: '9px', height: '9px',
    borderRadius: '50%', background: GRAY, boxShadow: '0 0 0 2px rgba(255,255,255,.95)',
    transition: 'background .2s ease'
  });
  btn.appendChild(fabDot);

  function clampPos(x, y) {
    var vw = window.innerWidth, vh = window.innerHeight;
    var minX = 6, maxX = vw - FAB - 6, minY = 56, maxY = vh - FAB - 12;
    return {
      x: Math.min(Math.max(x, minX), Math.max(minX, maxX)),
      y: Math.min(Math.max(y, minY), Math.max(minY, maxY))
    };
  }
  function setFabPos(x, y, persist) {
    var p = clampPos(x, y);
    btn.style.left = p.x + 'px'; btn.style.top = p.y + 'px';
    btn.style.right = 'auto'; btn.style.bottom = 'auto';
    if (persist) { try { localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch (e) {} }
  }
  function restoreFabPos() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(POS_KEY) || localStorage.getItem(POS_KEY_OLD) || 'null'); } catch (e) {}
    if (saved && typeof saved.x === 'number') setFabPos(saved.x, saved.y, false);
    else setFabPos(window.innerWidth - FAB - 14, window.innerHeight - 130, false);
  }

  // ===== 面板 =====
  var panel = document.createElement('div');
  panel.setAttribute('data-ka', 'panel');
  Object.assign(panel.style, {
    position: 'fixed', width: '300px', boxSizing: 'border-box',
    background: 'rgba(255,255,255,.90)',
    WebkitBackdropFilter: 'blur(24px) saturate(180%)', backdropFilter: 'blur(24px) saturate(180%)',
    border: '1px solid rgba(0,0,0,.07)', borderRadius: '22px',
    boxShadow: '0 16px 48px rgba(0,0,0,.16)',
    color: INK, fontFamily: '-apple-system,"SF Pro Text",sans-serif',
    overflow: 'hidden', zIndex: 2147483001, display: 'none'
  });

  var dotStyle = 'width:7px;height:7px;border-radius:50%;flex:none;background:' + GRAY + ';transition:background .2s ease;';
  var rowStyle = 'display:flex;align-items:center;gap:10px;height:44px;padding:0 14px;cursor:pointer;' +
    '-webkit-tap-highlight-color:transparent;';
  var hairStyle = 'height:1px;background:' + HAIR + ';margin:0 14px;';
  var secTitle = 'font-size:12.5px;font-weight:600;color:' + INK + ';';
  var subText = 'font-size:11.5px;color:' + SUB + ';';

  panel.innerHTML =
  '<div id="ka-track" style="display:flex;width:200%;transition:transform .3s cubic-bezier(.2,.8,.2,1);">' +

    '<div style="flex:0 0 50%;width:50%;box-sizing:border-box;">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;padding:12px 14px 4px;">' +
        '<div style="font-size:15px;font-weight:600;letter-spacing:.2px;">后台保活</div>' +
        '<div id="ka-close" class="ka-tap" style="width:26px;height:26px;border-radius:50%;display:flex;' +
          'align-items:center;justify-content:center;background:' + SOFT + ';color:' + SUB + ';font-size:15px;">×</div>' +
      '</div>' +

      '<div style="padding:6px 14px 10px;">' +
        '<div style="display:flex;align-items:center;gap:7px;">' +
          '<div id="ka-lamp" style="' + dotStyle + '"></div>' +
          '<div id="ka-song" style="flex:1;min-width:0;font-size:13.5px;font-weight:600;' +
            'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">未在播放</div>' +
          '<div id="ka-listbtn" class="ka-tap" style="padding:3px 7px;border-radius:8px;background:' + SOFT + ';' +
            'color:' + SUB + ';font-size:10.5px;">歌单</div>' +
        '</div>' +
        '<div id="ka-barwrap" data-nodrag="1" style="position:relative;height:24px;margin-top:2px;' +
          'display:flex;align-items:center;cursor:pointer;touch-action:none;">' +
          '<div style="position:relative;width:100%;height:3px;border-radius:3px;background:rgba(0,0,0,.10);">' +
            '<div id="ka-barfill" style="position:absolute;left:0;top:0;height:3px;width:0;border-radius:3px;' +
              'background:' + INK + ';"></div>' +
            '<div id="ka-barknob" style="position:absolute;left:0;top:50%;width:11px;height:11px;border-radius:50%;' +
              'background:#fff;border:1.5px solid ' + INK + ';transform:translate(-50%,-50%);' +
              'box-shadow:0 1px 3px rgba(0,0,0,.18);"></div>' +
          '</div>' +
        '</div>' +
        '<div style="display:flex;justify-content:space-between;font-size:10.5px;color:' + SUB + ';margin:0 0 4px;">' +
          '<span id="ka-cur">0:00</span><span id="ka-dur">0:00</span>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:18px;">' +
          '<div id="ka-prev" class="ka-tap" style="width:34px;height:34px;display:flex;align-items:center;' +
            'justify-content:center;font-size:15px;color:' + INK + ';">⏮</div>' +
          '<div id="ka-play" class="ka-tap" style="width:46px;height:46px;border-radius:50%;background:' + INK + ';' +
            'display:flex;align-items:center;justify-content:center;color:#fff;font-size:16px;">▶</div>' +
          '<div id="ka-next" class="ka-tap" style="width:34px;height:34px;display:flex;align-items:center;' +
            'justify-content:center;font-size:15px;color:' + INK + ';">⏭</div>' +
          '<div id="ka-mode" class="ka-tap" style="margin-left:auto;padding:5px 9px;border-radius:9px;background:' + SOFT + ';' +
            'font-size:10.5px;color:' + INK + ';">循环</div>' +
        '</div>' +
      '</div>' +

      '<div id="ka-preview" style="padding:0 8px;"></div>' +

      '<div style="' + hairStyle + 'margin-top:6px;"></div>' +

      '<div id="ka-srcrow" class="ka-tap" style="' + rowStyle + '">' +
        '<div style="' + secTitle + '">音源</div>' +
        '<div id="ka-srcsum" style="' + subText + 'margin-left:auto;"></div>' +
        '<div id="ka-srcplus" style="width:22px;height:22px;border-radius:50%;display:flex;align-items:center;' +
          'justify-content:center;background:' + SOFT + ';color:' + SUB + ';font-size:14px;">+</div>' +
      '</div>' +
      '<div id="ka-srcbody" style="display:none;padding:0 14px 10px;">' +
        '<div style="display:flex;gap:8px;">' +
          '<div id="ka-add" class="ka-tap" style="flex:1;height:34px;border-radius:11px;background:' + INK + ';' +
            'color:#fff;font-size:12.5px;display:flex;align-items:center;justify-content:center;">＋ 添加链接</div>' +
          '<div id="ka-file" style="position:relative;overflow:hidden;flex:1;height:34px;border-radius:11px;' +
            'background:' + SOFT + ';color:' + INK + ';font-size:12.5px;display:flex;align-items:center;' +
            'justify-content:center;">⤓ 导入文件</div>' +
        '</div>' +
        '<textarea id="ka-url" rows="2" placeholder="粘贴音频直链，每行一首，可写「名称|链接」" ' +
          'style="width:100%;box-sizing:border-box;margin-top:8px;padding:8px 10px;border-radius:11px;' +
          'border:1px solid ' + HAIR + ';background:#fff;color:' + INK + ';font-size:12px;resize:none;' +
          'outline:none;font-family:inherit;"></textarea>' +
      '</div>' +

      '<div style="' + hairStyle + '"></div>' +

      '<div style="' + rowStyle + '">' +
        '<div id="ka-kalamp" style="' + dotStyle + '"></div>' +
        '<div id="ka-katap" class="ka-tap" style="' + secTitle + 'flex:1;">静音保活</div>' +
        '<div id="ka-kaswitch" class="ka-tap" style="position:relative;width:44px;height:26px;border-radius:99px;' +
          'background:#e9e9ec;flex:none;">' +
          '<div id="ka-kaknob" style="position:absolute;top:2px;left:2px;width:22px;height:22px;border-radius:50%;' +
            'background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.22);transition:transform .22s ease;"></div>' +
        '</div>' +
        '<div id="ka-kaplus" class="ka-tap" style="width:22px;height:22px;border-radius:50%;display:flex;' +
          'align-items:center;justify-content:center;background:' + SOFT + ';color:' + SUB + ';font-size:14px;">+</div>' +
      '</div>' +
      '<div id="ka-kabody" style="display:none;padding:0 14px 12px;">' +
        '<div id="ka-kastatus" style="' + subText + 'line-height:1.6;">未启动</div>' +
        '<label style="display:flex;align-items:flex-start;gap:8px;margin-top:9px;font-size:11.5px;color:' + SUB + ';' +
          'line-height:1.5;">' +
          '<input id="ka-fake" type="checkbox" style="margin:2px 0 0;accent-color:' + INK + ';flex:none;">' +
          '<span>伪装页面常亮（让页面以为自己一直在前台；隐藏就停转时才勾）</span>' +
        '</label>' +
      '</div>' +

      '<div style="display:flex;align-items:center;justify-content:center;gap:14px;padding:10px 0 12px;">' +
        '<div id="ka-pgprev" class="ka-tap" style="font-size:13px;color:' + SUB + ';padding:2px 8px;">‹</div>' +
        '<div style="display:flex;gap:6px;">' +
          '<div id="ka-dot0" style="width:6px;height:6px;border-radius:50%;background:' + INK + ';"></div>' +
          '<div id="ka-dot1" style="width:6px;height:6px;border-radius:50%;background:' + GRAY + ';"></div>' +
        '</div>' +
        '<div id="ka-pgnext" class="ka-tap" style="font-size:13px;color:' + SUB + ';padding:2px 8px;">›</div>' +
      '</div>' +
    '</div>' +

    '<div style="flex:0 0 50%;width:50%;box-sizing:border-box;display:flex;flex-direction:column;">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;padding:12px 14px 6px;">' +
        '<div style="font-size:15px;font-weight:600;">工具</div>' +
        '<div id="ka-close2" class="ka-tap" style="width:26px;height:26px;border-radius:50%;display:flex;' +
          'align-items:center;justify-content:center;background:' + SOFT + ';color:' + SUB + ';font-size:15px;">×</div>' +
      '</div>' +
      '<div style="display:flex;gap:10px;padding:0 14px;">' +
        '<div id="ka-top" class="ka-tap" style="flex:1;height:62px;border-radius:14px;background:' + SOFT + ';' +
          'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;">' +
          '<div style="font-size:15px;">↑</div><div style="font-size:11.5px;color:' + SUB + ';">回顶</div>' +
        '</div>' +
        '<div id="ka-bottom" class="ka-tap" style="flex:1;height:62px;border-radius:14px;background:' + SOFT + ';' +
          'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;">' +
          '<div style="font-size:15px;">↓</div><div style="font-size:11.5px;color:' + SUB + ';">回底</div>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;align-items:center;gap:8px;padding:14px 14px 8px;">' +
        '<div style="font-size:12.5px;font-weight:600;">备忘录</div>' +
        '<div id="ka-noteadd" class="ka-tap" style="margin-left:auto;width:24px;height:24px;border-radius:50%;' +
          'background:' + INK + ';color:#fff;font-size:15px;display:flex;align-items:center;' +
          'justify-content:center;">+</div>' +
      '</div>' +
      '<div id="ka-notes" style="flex:1;padding:0 12px 14px;overflow-y:auto;max-height:290px;' +
        '-webkit-overflow-scrolling:touch;"></div>' +
    '</div>' +

  '</div>';

  // ===== 引用 =====
  var trackEl = panel.querySelector('#ka-track');
  function el(id) { return panel.querySelector('#' + id); }
  var lampEl = el('ka-lamp'), songEl = el('ka-song'), listBtn = el('ka-listbtn');
  var barWrap = el('ka-barwrap'), barFill = el('ka-barfill'), barKnob = el('ka-barknob');
  var curEl = el('ka-cur'), durEl = el('ka-dur');
  var prevBtn = el('ka-prev'), playBtn = el('ka-play'), nextBtn = el('ka-next'), modeBtn = el('ka-mode');
  var previewEl = el('ka-preview');
  var srcRow = el('ka-srcrow'), srcSum = el('ka-srcsum'), srcPlus = el('ka-srcplus'), srcBody = el('ka-srcbody');
  var addBtn = el('ka-add'), fileBtn = el('ka-file'), urlBox = el('ka-url');
  var kaLamp = el('ka-kalamp'), kaTap = el('ka-katap'), kaSwitch = el('ka-kaswitch'), kaKnob = el('ka-kaknob');
  var kaPlus = el('ka-kaplus'), kaBody = el('ka-kabody'), kaStatus = el('ka-kastatus'), fakeCb = el('ka-fake');
  var dot0 = el('ka-dot0'), dot1 = el('ka-dot1'), pgPrev = el('ka-pgprev'), pgNext = el('ka-pgnext');
  var topBtn = el('ka-top'), bottomBtn = el('ka-bottom');
  var noteAdd = el('ka-noteadd'), notesEl = el('ka-notes');

  // 文件选择器：透明覆盖在按钮上，不写 accept（iOS 才会给「浏览」）
  var fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.setAttribute('data-ka', 'file');
  Object.assign(fileInput.style, {
    position: 'absolute', left: '0', top: '0', width: '100%', height: '100%',
    opacity: '0', cursor: 'pointer', zIndex: '5', margin: '0', padding: '0', border: '0'
  });
  fileBtn.appendChild(fileInput);

  // ===== 音频核心 =====
  var audioEl = null;
  var curObjUrl = null;
  var running = false;
  var playingKind = null;      // 'song' | 'silent'
  var startedAt = 0;
  var tickTimer = null;
  var retryCount = 0;
  var retryTimer = null;
  var retryActive = false;
  var userStopped = false;

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    var m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    return m + ':' + (s < 10 ? '0' + s : s);
  }

  function ensureAudio() {
    if (audioEl) return audioEl;
    audioEl = new Audio();
    audioEl.preload = 'auto';
    audioEl.setAttribute('playsinline', '');
    audioEl.setAttribute('webkit-playsinline', '');

    audioEl.addEventListener('ended', function () {
      if (!running || playingKind === 'silent') return;
      step(1, true);
    });
    audioEl.addEventListener('playing', function () {
      retryActive = false; retryCount = 0;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      updateLamps(); updateStatusLine(); startTick();
    });
    audioEl.addEventListener('pause', function () {
      if (!running || userStopped || audioEl.ended) return;
      scheduleRetry();
    });
    audioEl.addEventListener('error', function () {
      if (!running) return;
      if (playingKind === 'song') setSongTitle('这首放不出来（文件损坏或链接失效）');
      scheduleRetry();
    });
    audioEl.addEventListener('timeupdate', updateProgress);
    audioEl.addEventListener('loadedmetadata', function () {
      if (playingKind !== 'song') return;
      updateProgress();
      durEl.textContent = isFinite(audioEl.duration) ? fmtTime(audioEl.duration) : '0:00';
    });
    return audioEl;
  }

  function scheduleRetry() {
    if (!app.wantPlaying || userStopped) return;
    retryActive = true;
    retryCount++;
    updateLamps(); updateStatusLine();
    var delay = retryCount <= 20 ? 1000 : 5000;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(function () {
      retryTimer = null;
      if (!app.wantPlaying || userStopped) return;
      resumeOnly();
    }, delay);
  }

  function resumeOnly() {
    var a = ensureAudio();
    if (!a.src) { restorePlayback(); return; }
    var p = a.play();
    if (p && p.catch) p.catch(function () { scheduleRetry(); });
  }

  function startTick() {
    if (tickTimer) return;
    tickTimer = setInterval(function () {
      if (!running) return;
      updateStatusLine();
      if (playingKind === 'silent') {
        var sec = Math.round((Date.now() - startedAt) / 1000);
        curEl.textContent = fmtTime(sec);
      }
    }, 1000);
  }

  function setSongTitle(t) { songEl.textContent = t; }

  function updateProgress() {
    if (!audioEl || playingKind !== 'song') return;
    if (dragging) return;
    var d = audioEl.duration;
    var c = audioEl.currentTime || 0;
    var ratio = (isFinite(d) && d > 0) ? Math.min(1, c / d) : 0;
    barFill.style.width = (ratio * 100) + '%';
    barKnob.style.left = (ratio * 100) + '%';
    curEl.textContent = fmtTime(c);
    if (isFinite(d)) durEl.textContent = fmtTime(d);
  }

  function updateLamps() {
    if (retryActive) {
      fabDot.style.background = AMBER;
      fabDot.classList.add('ka-blink');
    } else if (running) {
      fabDot.style.background = GREEN;
      fabDot.classList.remove('ka-blink');
    } else {
      fabDot.style.background = GRAY;
      fabDot.classList.remove('ka-blink');
    }
    lampEl.style.background = retryActive ? AMBER : (running ? GREEN : GRAY);
    kaLamp.style.background = app.kaOn ? GREEN : GRAY;
    playBtn.textContent = running ? '⏸' : '▶';
  }

  function updateStatusLine() {
    if (!kaStatus) return;
    if (running) {
      var sec = Math.round((Date.now() - startedAt) / 1000);
      if (retryActive) {
        kaStatus.textContent = '被抢音频焦点 · 重试中（第 ' + retryCount + ' 次）';
        kaStatus.style.color = DANGER;
      } else {
        kaStatus.textContent = (playingKind === 'silent' ? '静音保活运行中' : '播放中') +
          ' · 已运行 ' + Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒';
        kaStatus.style.color = SUB;
      }
    } else {
      kaStatus.textContent = '未启动';
      kaStatus.style.color = SUB;
    }
  }

  function stopAll() {
    userStopped = true;
    running = false; retryActive = false; retryCount = 0;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (audioEl) { try { audioEl.pause(); } catch (e) {} }
    if ('mediaSession' in navigator) { try { navigator.mediaSession.playbackState = 'none'; } catch (e) {} }
    app.wantPlaying = null;
    playingKind = null;
    app.kaOn = false;
    setSongTitle('未在播放');
    barFill.style.width = '0%'; barKnob.style.left = '0%';
    curEl.textContent = '0:00'; durEl.textContent = '0:00';
    renderAll();
    saveState();
    setTimeout(function () { userStopped = false; }, 150);
  }

  function playSilent() {
    var a = ensureAudio();
    userStopped = false;
    if (curObjUrl) { try { URL.revokeObjectURL(curObjUrl); } catch (e) {} curObjUrl = null; }
    app.kaOn = true;
    app.wantPlaying = 'silent';
    playingKind = 'silent';
    a.loop = true;
    a.src = SILENT_SRC;
    running = true; startedAt = Date.now();
    retryActive = false; retryCount = 0;
    setSongTitle('静音保活');
    barWrap.style.opacity = '.3';
    curEl.textContent = '0:00'; durEl.textContent = '保活中';
    var p = a.play();
    if (p && p.catch) p.catch(function () { scheduleRetry(); });
    renderAll(); saveState();
  }

  function playTrack(i) {
    if (!app.tracks.length) { playSilent(); return; }
    if (i < 0) i = app.tracks.length - 1;
    if (i >= app.tracks.length) i = 0;
    var t = app.tracks[i];
    app.idx = i;
    app.kaOn = false;
    app.wantPlaying = 'song';
    playingKind = 'song';
    userStopped = false;
    var a = ensureAudio();
    a.loop = false;
    retryActive = false; retryCount = 0;
    running = true; startedAt = Date.now();
    setSongTitle(t.name || '未命名');
    barWrap.style.opacity = '1';

    if (t.kind === 'file') {
      getFileBlob(t.id).then(function (blob) {
        if (!blob) { setSongTitle('文件丢了 · 重新导入一次'); running = false; renderAll(); return; }
        if (curObjUrl) { try { URL.revokeObjectURL(curObjUrl); } catch (e) {} }
        curObjUrl = URL.createObjectURL(blob);
        a.src = curObjUrl;
        var p = a.play();
        if (p && p.catch) p.catch(function () { scheduleRetry(); });
        renderAll(); saveState();
      });
    } else {
      a.src = t.url;
      var p2 = a.play();
      if (p2 && p2.catch) p2.catch(function () { scheduleRetry(); });
      renderAll(); saveState();
    }
  }

  function step(dir, auto) {
    if (!app.tracks.length) { if (auto) playSilent(); return; }
    if (app.mode === 'one' && auto && app.idx >= 0) { playTrack(app.idx); return; }
    if (app.mode === 'shuffle' && app.tracks.length > 1) {
      var n = app.idx;
      var guard = 0;
      while (n === app.idx && guard++ < 50) n = Math.floor(Math.random() * app.tracks.length);
      playTrack(n); return;
    }
    playTrack(app.idx + dir);
  }

  function restorePlayback() {
    if (app.wantPlaying === 'song' && app.idx >= 0 && app.tracks[app.idx]) playTrack(app.idx);
    else if (app.wantPlaying === 'silent' || app.kaOn) playSilent();
  }

  function togglePlay() {
    if (running) {
      stopAll();
    } else if (app.tracks.length) {
      playTrack(app.idx >= 0 ? app.idx : 0);
    } else {
      playSilent();
    }
  }

  // ===== 渲染 =====
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function modeLabel() {
    for (var i = 0; i < MODES.length; i++) if (MODES[i].k === app.mode) return MODES[i].label;
    return '循环';
  }

  function renderPreview() {
    if (!app.tracks.length) {
      previewEl.innerHTML = '<div style="padding:8px 6px 10px;font-size:11.5px;color:' + SUB + ';line-height:1.6;">' +
        '还没有歌 · 点下面「音源」加一首，或者只开「静音保活」</div>';
      return;
    }
    var startIdx = app.idx >= 0 ? app.idx : 0;
    var rows = [];
    for (var k = 0; k < 3 && k < app.tracks.length; k++) {
      var i = (startIdx + k) % app.tracks.length;
      var t = app.tracks[i];
      var on = i === app.idx;
      rows.push(
        '<div class="ka-songrow" data-i="' + i + '" style="display:flex;align-items:center;gap:8px;height:32px;' +
        'padding:0 6px;border-radius:9px;background:' + (on ? SOFT : 'transparent') + ';">' +
        '<span style="width:14px;font-size:9.5px;color:' + SUB + ';text-align:center;">' +
        (on ? '▶' : (k + 1)) + '</span>' +
        '<span style="flex:1;min-width:0;font-size:12px;' + (on ? 'font-weight:600;' : '') +
        'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(t.name || '未命名') + '</span>' +
        (t.kind === 'file' ? '<span style="font-size:8.5px;color:' + SUB + ';border:1px solid ' + HAIR +
          ';padding:0 3px;border-radius:4px;">本机</span>' : '') +
        '</div>'
      );
    }
    previewEl.innerHTML = rows.join('');
  }

  function renderFullList() {
    if (!app.tracks.length) {
      previewEl.innerHTML = '<div style="padding:8px 6px;font-size:11.5px;color:' + SUB + ';">歌单空的</div>';
      return;
    }
    var html = app.tracks.map(function (t, i) {
      var on = i === app.idx;
      return '<div class="ka-songrow" data-i="' + i + '" data-longdel="1" style="display:flex;align-items:center;' +
        'gap:8px;height:38px;padding:0 6px;border-radius:9px;background:' + (on ? SOFT : 'transparent') + ';">' +
        '<span style="width:14px;font-size:9.5px;color:' + SUB + ';text-align:center;">' + (on ? '▶' : (i + 1)) + '</span>' +
        '<span style="flex:1;min-width:0;font-size:12px;' + (on ? 'font-weight:600;' : '') +
        'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(t.name || '未命名') + '</span>' +
        (t.kind === 'file' ? '<span style="font-size:8.5px;color:' + SUB + ';border:1px solid ' + HAIR +
          ';padding:0 3px;border-radius:4px;">本机</span>' : '') +
        '</div>';
    }).join('');
    previewEl.innerHTML = html +
      '<div style="font-size:10.5px;color:' + SUB + ';padding:6px 6px 4px;">长按某首可删除</div>';
  }

  function renderSrc() {
    srcSum.textContent = app.tracks.length ? app.tracks.length + ' 首' : '未添加';
    srcPlus.textContent = app.exp.src ? '−' : '+';
    srcBody.style.display = app.exp.src ? 'block' : 'none';
  }

  function renderKa() {
    kaBody.style.display = app.exp.ka ? 'block' : 'none';
    kaPlus.textContent = app.exp.ka ? '−' : '+';
    kaSwitch.style.background = app.kaOn ? INK : '#e9e9ec';
    kaKnob.style.transform = app.kaOn ? 'translateX(18px)' : 'translateX(0)';
    fakeCb.checked = app.fake;
  }

  function renderPlayer() {
    modeBtn.textContent = modeLabel();
    updateLamps(); updateStatusLine();
    if (playingKind === 'silent') { durEl.textContent = '保活中'; }
  }

  function renderAll() {
    if (listBtn.dataset.full === '1') renderFullList(); else renderPreview();
    renderSrc(); renderKa(); renderPlayer();
    renderNotes();
    setPage(app.page, true);
  }

  // ===== 歌单交互 =====
  listBtn.addEventListener('click', function () {
    listBtn.dataset.full = listBtn.dataset.full === '1' ? '0' : '1';
    listBtn.textContent = listBtn.dataset.full === '1' ? '收起' : '歌单';
    if (listBtn.dataset.full === '1') renderFullList(); else renderPreview();
  });

  var longPressTimer = null;
  previewEl.addEventListener('pointerdown', function (e) {
    var row = e.target.closest ? e.target.closest('.ka-songrow') : null;
    if (!row || row.dataset.longdel !== '1') return;
    if (longPressTimer) clearTimeout(longPressTimer);
    longPressTimer = setTimeout(function () {
      longPressTimer = null;
      askDeleteTrack(row, Number(row.dataset.i));
    }, 800);
  });
  ['pointerup', 'pointercancel', 'pointermove'].forEach(function (ev) {
    previewEl.addEventListener(ev, function () {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    });
  });
  previewEl.addEventListener('click', function (e) {
    var row = e.target.closest ? e.target.closest('.ka-songrow') : null;
    if (!row || row.dataset.confirm === '1') return;
    playTrack(Number(row.dataset.i));
  });

  function askDeleteTrack(row, i) {
    row.dataset.confirm = '1';
    row.style.background = 'rgba(143,63,63,.07)';
    row.innerHTML = '<span style="flex:1;font-size:11.5px;color:' + DANGER + ';">删除这首？</span>' +
      '<span class="ka-t-cancel" style="font-size:11.5px;color:' + SUB + ';padding:0 8px;">取消</span>' +
      '<span class="ka-t-del" style="font-size:11.5px;color:' + DANGER + ';font-weight:600;padding:0 8px;">确认删除</span>';
    row.querySelector('.ka-t-cancel').addEventListener('click', function (ev) {
      ev.stopPropagation(); row.dataset.confirm = '0'; renderAll();
    });
    row.querySelector('.ka-t-del').addEventListener('click', function (ev) {
      ev.stopPropagation();
      var t = app.tracks[i];
      if (t && t.kind === 'file') idbDel(t.id);
      app.tracks.splice(i, 1);
      if (app.idx > i) app.idx--;
      else if (app.idx === i) app.idx = Math.min(app.idx, app.tracks.length - 1);
      if (!app.tracks.length) app.idx = -1;
      saveState(); renderAll();
    });
  }

  // ===== 音源 =====
  srcRow.addEventListener('click', function () {
    app.exp.src = !app.exp.src; saveState(); renderSrc();
  });
  addBtn.addEventListener('click', function () {
    var lines = urlBox.value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    var added = 0;
    lines.forEach(function (line) {
      var parts = line.split('|');
      var name = '', url = '';
      if (parts.length >= 2) { name = parts[0].trim(); url = parts.slice(1).join('|').trim(); }
      else url = line;
      if (!/^(https?:|data:audio)/i.test(url)) return;
      if (app.tracks.some(function (t) { return t.url === url; })) return;
      if (!name) {
        try {
          var p = decodeURIComponent(new URL(url, location.href).pathname);
          name = (p.split('/').filter(Boolean).pop() || url).replace(/\.[a-z0-9]+$/i, '');
        } catch (err) { name = url.slice(0, 24); }
      }
      app.tracks.push({ kind: 'url', name: name, url: url });
      added++;
    });
    urlBox.value = '';
    saveState(); renderAll();
    setSongTitle(added ? '已添加 ' + added + ' 首' : '没有有效链接');
  });

  fileInput.addEventListener('change', function () {
    var fs = fileInput.files;
    if (!fs || !fs.length) return;
    var all = Array.prototype.slice.call(fs);
    var list = all.filter(function (f) {
      return /^audio\//i.test(f.type) || /\.(mp3|m4a|aac|wav|ogg|flac)$/i.test(f.name);
    });
    if (!list.length) {
      var nm = all.map(function (f) { return f.name + '(' + (f.type || '无类型') + ')'; });
      setSongTitle('选到 ' + all.length + ' 个，但都不是音频：' + nm.slice(0, 2).join('、'));
      fileInput.value = '';
      return;
    }
    var done = 0;
    Promise.all(list.map(function (f) {
      var id = 'f' + Date.now() + Math.random().toString(36).slice(2, 7);
      return idbPut({ id: id, name: f.name, blob: f }).then(function () {
        app.tracks.push({ kind: 'file', id: id, name: f.name.replace(/\.[^.]+$/, '') });
        done++;
      }).catch(function () {
        memFiles[id] = f;
        app.tracks.push({ kind: 'file', id: id, name: f.name.replace(/\.[^.]+$/, '') });
        done++;
      });
    })).then(function () {
      saveState(); renderAll();
      setSongTitle('已导入 ' + done + ' 首，点一下播');
      fileInput.value = '';
    });
  });

  // ===== 静音保活 =====
  kaSwitch.addEventListener('click', function (e) {
    e.stopPropagation();
    if (app.kaOn) stopAll(); else playSilent();
    renderKa();
  });
  kaTap.addEventListener('click', function () {
    app.exp.ka = !app.exp.ka; saveState(); renderKa();
  });
  kaPlus.addEventListener('click', function (e) {
    e.stopPropagation();
    app.exp.ka = !app.exp.ka; saveState(); renderKa();
  });
  fakeCb.addEventListener('change', function () {
    app.fake = fakeCb.checked;
    if (app.fake) patchVisible();
    saveState();
  });

  var patched = false;
  function patchVisible() {
    if (patched) return;
    try {
      Object.defineProperty(document, 'hidden', { configurable: true, get: function () { return false; } });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: function () { return 'visible'; } });
      Object.defineProperty(document, 'webkitHidden', { configurable: true, get: function () { return false; } });
      Object.defineProperty(document, 'webkitVisibilityState', { configurable: true, get: function () { return 'visible'; } });
      document.hasFocus = function () { return true; };
      var swallow = function (e) { e.stopImmediatePropagation(); };
      document.addEventListener('visibilitychange', swallow, true);
      document.addEventListener('webkitvisibilitychange', swallow, true);
      window.addEventListener('blur', swallow, true);
      patched = true;
    } catch (e) {}
  }

  // ===== 播放控制 =====
  playBtn.addEventListener('click', togglePlay);
  prevBtn.addEventListener('click', function () { step(-1, false); });
  nextBtn.addEventListener('click', function () { step(1, false); });
  modeBtn.addEventListener('click', function () {
    var i = 0;
    for (var k = 0; k < MODES.length; k++) if (MODES[k].k === app.mode) i = k;
    app.mode = MODES[(i + 1) % MODES.length].k;
    saveState(); renderPlayer();
  });

  // 进度条拖动
  var dragging = false;
  function seekRatio(e) {
    if (!audioEl || playingKind !== 'song' || !isFinite(audioEl.duration)) return null;
    var r = barWrap.getBoundingClientRect();
    var ratio = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    barFill.style.width = (ratio * 100) + '%';
    barKnob.style.left = (ratio * 100) + '%';
    curEl.textContent = fmtTime(ratio * audioEl.duration);
    return ratio;
  }
  barWrap.addEventListener('pointerdown', function (e) {
    if (!audioEl || playingKind !== 'song' || !isFinite(audioEl.duration)) return;
    dragging = true;
    try { barWrap.setPointerCapture(e.pointerId); } catch (err) {}
    seekRatio(e);
  });
  barWrap.addEventListener('pointermove', function (e) {
    if (!dragging) return;
    e.preventDefault();
    seekRatio(e);
  });
  function endSeek(e) {
    if (!dragging) return;
    dragging = false;
    var ratio = seekRatio(e);
    if (typeof ratio === 'number' && audioEl && isFinite(audioEl.duration)) {
      try { audioEl.currentTime = ratio * audioEl.duration; } catch (err) {}
    }
  }
  barWrap.addEventListener('pointerup', endSeek);
  barWrap.addEventListener('pointercancel', function () { dragging = false; });

  // ===== 分页 =====
  function setPage(p, instant) {
    p = Math.max(0, Math.min(1, p));
    app.page = p;
    if (instant) trackEl.style.transition = 'none';
    trackEl.style.transform = 'translateX(' + (-p * 50) + '%)';
    if (instant) setTimeout(function () {
      trackEl.style.transition = 'transform .3s cubic-bezier(.2,.8,.2,1)';
    }, 20);
    dot0.style.background = p === 0 ? INK : GRAY;
    dot1.style.background = p === 1 ? INK : GRAY;
  }
  pgPrev.addEventListener('click', function () { setPage(app.page - 1); });
  pgNext.addEventListener('click', function () { setPage(app.page + 1); });

  var swipe = null;
  panel.addEventListener('pointerdown', function (e) {
    if (e.target.closest('[data-nodrag]') || e.target.tagName === 'TEXTAREA' ||
      e.target.tagName === 'INPUT') { swipe = null; return; }
    swipe = { x: e.clientX, y: e.clientY };
  }, true);
  panel.addEventListener('pointerup', function (e) {
    if (!swipe) return;
    var dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
    swipe = null;
    if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.6) {
      setPage(app.page + (dx < 0 ? 1 : -1));
    }
  }, true);

  // ===== 回顶 / 回底 =====
  var scrollerCache = null, scrollerAt = 0;
  function findScroller() {
    var now = Date.now();
    if (scrollerCache && scrollerCache.isConnected && now - scrollerAt < 4000) return scrollerCache;
    var best = null, bestDiff = 0;
    var cands = document.querySelectorAll('div,main,section,article,ul');
    for (var i = 0; i < cands.length; i++) {
      var n = cands[i];
      if (n.closest('[data-ka]')) continue;
      var diff = n.scrollHeight - n.clientHeight;
      if (diff > bestDiff && diff > 120 && n.clientHeight >= window.innerHeight * 0.35) {
        var st = getComputedStyle(n);
        if (/(auto|scroll|overlay)/.test(st.overflowY)) { bestDiff = diff; best = n; }
      }
    }
    if (!best) best = (document.scrollingElement || document.documentElement);
    scrollerCache = best; scrollerAt = now;
    return best;
  }
  topBtn.addEventListener('click', function () {
    var c = findScroller();
    var before = c.scrollHeight;
    c.scrollTop = 0;
    setSongTitle('已回到当前最顶');
    setTimeout(function () {
      if (c.scrollHeight > before + 20) setSongTitle('还能往上 · 再点一次');
      else setSongTitle('已到最早一条');
    }, 700);
  });
  bottomBtn.addEventListener('click', function () {
    var c = findScroller();
    c.scrollTop = c.scrollHeight;
    setSongTitle('已到底部');
  });

  // ===== 备忘录 =====
  function noteSummary(t) {
    var s = String(t || '').replace(/\s+/g, ' ').trim();
    return s ? (s.length > 22 ? s.slice(0, 22) + '…' : s) : '（空）';
  }
  var editingNote = null;
  var undoStack = {}, undoPtr = {}, redoStack = {};
  var pendingDel = null;

  function findNote(id) {
    for (var i = 0; i < app.notes.length; i++) if (app.notes[i].id === id) return app.notes[i];
    return null;
  }
  function pushUndo(id, text) {
    if (!undoStack[id]) { undoStack[id] = [text]; undoPtr[id] = 0; redoStack[id] = []; return; }
    var st = undoStack[id];
    if (st[st.length - 1] === text) return;
    st.push(text);
    if (st.length > 50) st.shift();
    undoPtr[id] = st.length - 1;
    redoStack[id] = [];
  }

  function renderNotes() {
    if (!app.notes.length) {
      notesEl.innerHTML = '<div style="padding:10px 4px;font-size:11.5px;color:' + SUB + ';line-height:1.6;">' +
        '还没有备忘录 · 点上方 ＋ 新建</div>';
      return;
    }
    notesEl.innerHTML = app.notes.map(function (n) {
      var isEdit = editingNote === n.id;
      var isOpen = n.open === true;
      if (pendingDel === n.id) {
        return '<div class="ka-nrow" data-nid="' + n.id + '" style="display:flex;align-items:center;gap:8px;' +
          'padding:10px;border-radius:12px;background:rgba(143,63,63,.07);margin-bottom:8px;">' +
          '<span style="flex:1;font-size:11.5px;color:' + DANGER + ';">删除这条？</span>' +
          '<span class="ka-ndcancel" style="font-size:11.5px;color:' + SUB + ';padding:0 6px;">取消</span>' +
          '<span class="ka-ndok" style="font-size:11.5px;color:' + DANGER + ';font-weight:600;padding:0 6px;">确认删除</span>' +
          '</div>';
      }
      if (isEdit) {
        return '<div class="ka-nrow" data-nid="' + n.id + '" style="padding:10px;border-radius:12px;' +
          'background:#fff;border:1px solid ' + HAIR + ';margin-bottom:8px;">' +
          '<textarea class="ka-ntext" rows="4" style="width:100%;box-sizing:border-box;border:0;background:transparent;' +
            'color:' + INK + ';font-size:12px;line-height:1.6;resize:none;outline:none;font-family:inherit;">' +
            esc(n.text) + '</textarea>' +
          '<div style="display:flex;align-items:center;gap:10px;margin-top:4px;">' +
            '<span class="ka-nundo" style="font-size:14px;color:' + INK + ';padding:2px 6px;">↶</span>' +
            '<span class="ka-nredo" style="font-size:14px;color:' + INK + ';padding:2px 6px;">↷</span>' +
            '<span class="ka-ncount" style="flex:1;font-size:10.5px;color:' + SUB + ';">' + n.text.length + ' 字</span>' +
            '<span class="ka-ndone" style="width:26px;height:26px;border-radius:50%;background:' + INK + ';color:#fff;' +
              'display:flex;align-items:center;justify-content:center;font-size:13px;">✓</span>' +
          '</div>' +
        '</div>';
      }
      if (isOpen) {
        return '<div class="ka-nrow" data-nid="' + n.id + '" style="padding:10px;border-radius:12px;' +
          'background:#fff;border:1px solid ' + HAIR + ';margin-bottom:8px;">' +
          '<div style="display:flex;align-items:flex-start;gap:8px;">' +
            '<div class="ka-nbody" style="flex:1;font-size:12px;line-height:1.65;white-space:pre-wrap;' +
              'word-break:break-word;max-height:150px;overflow-y:auto;">' + esc(n.text || '（空）') + '</div>' +
            '<span class="ka-nmin" style="width:22px;height:22px;border-radius:50%;background:' + SOFT + ';' +
              'display:flex;align-items:center;justify-content:center;color:' + SUB + ';font-size:14px;' +
              'flex:none;">−</span>' +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:8px;margin-top:6px;">' +
            '<span style="font-size:10px;color:' + SUB + ';">点文字可编辑 · 长按可删除</span>' +
            '<span class="ka-ncopy" style="margin-left:auto;font-size:10.5px;color:' + INK + ';' +
              'padding:3px 9px;border-radius:8px;background:' + SOFT + ';">复制全文</span>' +
          '</div>' +
        '</div>';
      }
      return '<div class="ka-nrow" data-nid="' + n.id + '" style="display:flex;align-items:center;gap:8px;' +
        'padding:0 10px;height:38px;border-radius:12px;background:' + SOFT + ';margin-bottom:8px;">' +
        '<span class="ka-nsum" style="flex:1;min-width:0;font-size:12px;overflow:hidden;text-overflow:ellipsis;' +
          'white-space:nowrap;">' + esc(noteSummary(n.text)) + '</span>' +
        '<span class="ka-nopen" style="width:22px;height:22px;border-radius:50%;background:rgba(0,0,0,.05);' +
          'display:flex;align-items:center;justify-content:center;color:' + SUB + ';font-size:14px;flex:none;">+</span>' +
        '</div>';
    }).join('');
  }

  function copyNote(n, chip) {
    var text = String(n.text || '');
    function done() {
      chip.textContent = '已复制';
      chip.style.color = GREEN;
      setTimeout(function () {
        if (chip && chip.isConnected) { chip.textContent = '复制全文'; chip.style.color = INK; }
      }, 1200);
    }
    function fallback() {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        Object.assign(ta.style, { position: 'fixed', left: '0', top: '0', opacity: '0', zIndex: 1 });
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        document.execCommand('copy');
        document.body.removeChild(ta);
        done();
      } catch (e) {}
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else {
      fallback();
    }
  }

  noteAdd.addEventListener('click', function () {
    var id = 'n' + Date.now();
    app.notes.unshift({ id: id, text: '', open: true });
    editingNote = id;
    undoStack[id] = ['']; undoPtr[id] = 0; redoStack[id] = [];
    saveState(); renderNotes();
    setTimeout(function () {
      var ta = notesEl.querySelector('.ka-ntext');
      if (ta) ta.focus();
    }, 90);
  });

  notesEl.addEventListener('click', function (e) {
    var t = e.target;
    var row = t.closest ? t.closest('.ka-nrow') : null;
    if (!row) return;
    var n = findNote(row.dataset.nid);
    if (!n) return;

    if (t.classList.contains('ka-ncopy')) { copyNote(n, t); return; }
    if (t.classList.contains('ka-ndcancel')) { pendingDel = null; renderNotes(); return; }
    if (t.classList.contains('ka-ndok')) {
      app.notes = app.notes.filter(function (x) { return x.id !== n.id; });
      pendingDel = null; saveState(); renderNotes(); return;
    }
    if (t.classList.contains('ka-nopen')) {
      if (editingNote && editingNote !== n.id) {
        var other = findNote(editingNote);
        if (other) other.open = false;
        editingNote = null;
      }
      n.open = true; saveState(); renderNotes(); return;
    }
    if (t.classList.contains('ka-nmin')) {
      n.open = false; editingNote = null; saveState(); renderNotes(); return;
    }
    if (t.classList.contains('ka-nbody')) {
      editingNote = n.id;
      if (!undoStack[n.id]) { undoStack[n.id] = [n.text]; undoPtr[n.id] = 0; redoStack[n.id] = []; }
      saveState(); renderNotes();
      setTimeout(function () {
        var ta = notesEl.querySelector('.ka-ntext');
        if (ta) { ta.focus(); try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (err) {} }
      }, 90);
      return;
    }
    if (t.classList.contains('ka-ndone')) {
      var ta2 = notesEl.querySelector('.ka-ntext');
      if (ta2) n.text = ta2.value;
      editingNote = null; n.open = true; saveState(); renderNotes(); return;
    }
    if (t.classList.contains('ka-nundo')) {
      var st = undoStack[n.id] || [];
      if (undoPtr[n.id] > 0) {
        redoStack[n.id].push(st[undoPtr[n.id]]);
        undoPtr[n.id]--;
        n.text = st[undoPtr[n.id]];
        saveState(); renderNotes();
      }
      return;
    }
    if (t.classList.contains('ka-nredo')) {
      var rs = redoStack[n.id] || [];
      if (rs.length) {
        var val = rs.pop();
        undoStack[n.id].push(val);
        undoPtr[n.id] = undoStack[n.id].length - 1;
        n.text = val; saveState(); renderNotes();
      }
      return;
    }
  });

  notesEl.addEventListener('input', function (e) {
    if (!e.target.classList.contains('ka-ntext')) return;
    var row = e.target.closest('.ka-nrow');
    if (!row) return;
    var n = findNote(row.dataset.nid);
    if (!n) return;
    n.text = e.target.value;
    pushUndo(n.id, n.text);
    var cnt = row.querySelector('.ka-ncount');
    if (cnt) cnt.textContent = n.text.length + ' 字';
    if (this._sv) clearTimeout(this._sv);
    this._sv = setTimeout(function () { saveState(); }, 600);
  });

  var npTimer = null;
  notesEl.addEventListener('pointerdown', function (e) {
    var row = e.target.closest ? e.target.closest('.ka-nrow') : null;
    if (!row) return;
    if (editingNote === row.dataset.nid) return;
    if (npTimer) clearTimeout(npTimer);
    npTimer = setTimeout(function () {
      npTimer = null;
      pendingDel = row.dataset.nid;
      renderNotes();
    }, 800);
  });
  ['pointerup', 'pointercancel', 'pointermove'].forEach(function (ev) {
    notesEl.addEventListener(ev, function () {
      if (npTimer) { clearTimeout(npTimer); npTimer = null; }
    });
  });

  // ===== 悬浮球拖动 =====
  var drag = null;
  btn.addEventListener('pointerdown', function (e) {
    drag = {
      x: e.clientX, y: e.clientY,
      left: parseFloat(btn.style.left) || 0,
      top: parseFloat(btn.style.top) || 0,
      moved: false
    };
    try { btn.setPointerCapture(e.pointerId); } catch (err) {}
    btn.style.transition = 'none';
  });
  btn.addEventListener('pointermove', function (e) {
    if (!drag) return;
    var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
    drag.moved = true;
    btn.style.transform = 'scale(1.06)';
    setFabPos(drag.left + dx, drag.top + dy, false);
    if (panel.style.display === 'block') placePanel();
  });
  function endFabDrag() {
    if (!drag) return;
    var moved = drag.moved;
    drag = null;
    btn.style.transition = 'transform .12s ease, opacity .12s ease';
    btn.style.transform = 'scale(1)';
    if (moved) {
      setFabPos(parseFloat(btn.style.left) || 0, parseFloat(btn.style.top) || 0, true);
    } else if (panel.style.display === 'block') {
      panel.style.display = 'none';
    } else {
      placePanel(); renderAll();
    }
  }
  btn.addEventListener('pointerup', endFabDrag);
  btn.addEventListener('pointercancel', endFabDrag);

  function placePanel() {
    panel.style.display = 'block';
    var pw = panel.offsetWidth || 300;
    var ph = panel.offsetHeight || 380;
    var vw = window.innerWidth, vh = window.innerHeight;
    var r = btn.getBoundingClientRect();
    var left = r.left + r.width / 2 - pw / 2;
    left = Math.max(8, Math.min(vw - pw - 8, left));
    var top = r.top - ph - 12;
    if (top < 56) top = r.bottom + 12;
    if (top + ph > vh - 8) top = Math.max(56, vh - ph - 8);
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
    panel.style.right = 'auto'; panel.style.bottom = 'auto';
  }

  el('ka-close').addEventListener('click', function () { panel.style.display = 'none'; });
  el('ka-close2').addEventListener('click', function () { panel.style.display = 'none'; });

  // ===== 首次点按恢复（B 方案）=====
  function autoStart(e) {
    var t = e.target;
    if (t && t.closest && t.closest('[data-ka]')) return;
    document.removeEventListener('pointerdown', autoStart, true);
    document.removeEventListener('touchend', autoStart, true);
    if (running) return;
    if (!app.wantPlaying) return;          // 默认不开启：上次是停的就不擅自启动
    if (app.fake) patchVisible();
    restorePlayback();
  }
  document.addEventListener('pointerdown', autoStart, true);
  document.addEventListener('touchend', autoStart, true);

  // ===== 前台恢复 =====
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    if (!app.wantPlaying) return;
    retryCount = 0;
    if (running && audioEl && audioEl.paused) { resumeOnly(); return; }
    if (!running) restorePlayback();
  });
  window.addEventListener('pageshow', function () {
    if (app.wantPlaying && !running) restorePlayback();
  });
  window.addEventListener('orientationchange', function () {
    setTimeout(function () {
      setFabPos(parseFloat(btn.style.left) || 0, parseFloat(btn.style.top) || 0, true);
      if (panel.style.display === 'block') placePanel();
    }, 260);
  });
  window.addEventListener('resize', function () {
    setFabPos(parseFloat(btn.style.left) || 0, parseFloat(btn.style.top) || 0, false);
  });

  // ===== 挂载 / 启动 =====
  function mount() {
    if (!document.body) return;
    if (!btn.isConnected) document.body.appendChild(btn);
    if (!panel.isConnected) document.body.appendChild(panel);
    if (!fileInput.isConnected) fileBtn.appendChild(fileInput);
    if (!styleEl.isConnected) (document.head || document.documentElement).appendChild(styleEl);
  }

  loadState();
  mount();
  restoreFabPos();
  renderAll();
  if (app.fake) patchVisible();
  setInterval(mount, 3000);
  setInterval(function () { if (running) updateStatusLine(); }, 5000);
})();
