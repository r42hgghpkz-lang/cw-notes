(() => {
  'use strict';

  const SITE_ID = '111837701b17';
  const IDB_NAME = `fn-key-${SITE_ID}`;
  const IDB_STORE = 'kv';
  const CACHE_NAME = `fn-cache-${SITE_ID}`;
  const SCHEMA_VER = 'wiki-web-snapshot/v1';
  const MAX_THUMB_BLOBS = 24;
  const MAX_CONCURRENCY = 3;
  const POLL_DELAYS_MS = [3000, 6000, 12000, 24000];
  const MAX_POLL_MS = 180000;

  const $ = (id) => document.getElementById(id);
  const dec = new TextDecoder();
  const enc = new TextEncoder();

  const TAB_ICONS = {
    today: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>',
    social: '<svg viewBox="0 0 24 24"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    items: '<svg viewBox="0 0 24 24"><rect x="3" y="7" width="18" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/></svg>',
    growth: '<svg viewBox="0 0 24 24"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
    timeline: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 15"/></svg>',
  };

  const FOCUS_KIND_LABELS = {
    delta: '新动态',
    deadline: '约定',
    conflict: '冲突',
    threshold: '节点',
    invite: '邀约',
  };

  const diag = {
    revokedCount: 0,
    activeThumbBlobs: 0,
    activeHdBlobs: 0,
    liveBlobUrls: [],
    idbName: IDB_NAME,
    cacheName: CACHE_NAME,
    swScope: '',
    searchIndexDecrypted: false,
    fallbackMode: false,
    maxEpochSeen: 1,
    currentEpoch: 1,
    currentSeq: 1,
    rejectedLowEpoch: 0,
    fastLaneUsed: false,
    pollDelaysSeen: [],
    syncText: '',
    sheetOpen: '',
  };
  window.__WIKI_DIAG__ = diag;

  const state = {
    dekKey: null,
    dekHkdfKey: null,
    epochKeys: new Map(),
    keyEnc: null,
    versionId: '',
    epoch: 1,
    seq: 1,
    maxEpochSeen: 1,
    manifest: null,
    core: null,
    activeTab: 'today',
    itemsSubTab: 'items_worn',
    socialFilter: 'all',
    timelineMode: 'timeline',
    searchItems: null,
    searchPromise: null,
    buckets: new Map(),
    galleryOrder: [],
    lbIndex: -1,
    newFocusIds: new Set(),
    pollTimer: null,
  };

  // --- Bottom sheet + scrollY restoration + history.pushState ---
  let activeSheetId = '';
  let sheetReturnY = 0;
  let sheetHasHistory = false;
  let closingByPopstate = false;
  if ('scrollRestoration' in history) {
    try { history.scrollRestoration = 'manual'; } catch (_e) {}
  }

  function openSheet(drawerId) {
    for (const id of ['search-drawer', 'wiki-dir-drawer', 'entry-drawer']) {
      if (id !== drawerId) $(id).classList.add('hidden');
    }
    if (!activeSheetId) {
      sheetReturnY = window.scrollY;
      document.body.classList.add('sheet-open');
      document.body.style.position = 'fixed';
      document.body.style.top = `-${sheetReturnY}px`;
      document.body.style.left = '0';
      document.body.style.right = '0';
      if (!closingByPopstate) {
        try {
          history.pushState({ wikiSheet: drawerId }, '', location.href);
          sheetHasHistory = true;
        } catch (_e) { sheetHasHistory = false; }
      }
    }
    activeSheetId = drawerId;
    diag.sheetOpen = drawerId;
    $('sheet-backdrop').classList.remove('hidden');
    $('top-bar').classList.toggle('searching', drawerId === 'search-drawer');
    $(drawerId).classList.remove('hidden');
  }

  function closeAllSheets(fromPopstate) {
    if (!activeSheetId) return;
    for (const id of ['search-drawer', 'wiki-dir-drawer', 'entry-drawer']) {
      $(id).classList.add('hidden');
    }
    $('sheet-backdrop').classList.add('hidden');
    $('top-bar').classList.remove('searching');
    document.body.classList.remove('sheet-open');
    document.body.style.position = '';
    document.body.style.top = '';
    document.body.style.left = '';
    document.body.style.right = '';
    const retY = sheetReturnY;
    activeSheetId = '';
    diag.sheetOpen = '';
    if (!fromPopstate && sheetHasHistory) {
      sheetHasHistory = false;
      history.back();
    } else {
      sheetHasHistory = false;
    }
    window.scrollTo(0, retY);
    requestAnimationFrame(() => window.scrollTo(0, retY));
  }

  window.addEventListener('popstate', () => {
    if (activeSheetId) {
      closingByPopstate = true;
      closeAllSheets(true);
      closingByPopstate = false;
    }
  });

  function syncDiagUrls() {
    diag.liveBlobUrls = [
      ...Array.from(thumbLRU.values()).map((v) => v.url),
      ...(activeHd ? [activeHd.url] : []),
    ];
    diag.activeThumbBlobs = thumbLRU.size;
    diag.activeHdBlobs = activeHd ? 1 : 0;
    diag.maxEpochSeen = state.maxEpochSeen;
    diag.currentEpoch = state.epoch;
    diag.currentSeq = state.seq;
  }

  function revokeUrl(url) {
    if (!url) return;
    URL.revokeObjectURL(url);
    diag.revokedCount += 1;
  }

  // --- Minimal IndexedDB helper (fn-key-<site_id> only) ---
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGet(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(id);
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  }

  async function idbPut(obj) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const req = tx.objectStore(IDB_STORE).put(obj);
      req.onsuccess = () => { db.close(); resolve(); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  }

  async function idbDel(id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const req = tx.objectStore(IDB_STORE).delete(id);
      req.onsuccess = () => { db.close(); resolve(); };
      req.onerror = () => { db.close(); reject(req.error); };
    });
  }

  // --- Non-extractable HKDF(DEK, epoch) subkey derivation ---
  async function getEpochKey(epoch) {
    const ep = Math.max(1, Number(epoch || 1));
    if (state.epochKeys.has(ep)) return state.epochKeys.get(ep);
    if (!state.dekHkdfKey) return state.dekKey;
    const salt = new Uint8Array(8);
    new DataView(salt.buffer).setBigUint64(0, BigInt(ep), false);
    const derived = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('wenshu-wiki-epoch-v1') },
      state.dekHkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    state.epochKeys.set(ep, derived);
    return derived;
  }

  function epochAad(epoch, seq, shardId) {
    const ep = Math.max(1, Number(epoch || 1));
    const sq = Math.max(1, Number(seq || 1));
    return `${SCHEMA_VER}:e${ep}:s${sq}:${shardId}`;
  }

  // --- Web Worker decrypt pool ---
  const worker = new Worker('./worker.js');
  let msgSeq = 0;
  const inflight = new Map();
  worker.onmessage = (ev) => {
    const { id, ok, buf, json, error } = ev.data;
    const h = inflight.get(id);
    if (!h) return;
    inflight.delete(id);
    if (ok) h.resolve(json !== undefined ? json : buf);
    else h.reject(new Error(error || 'Decrypt failed'));
  };

  function workerDecrypt(buf, aadStr, decodeJson, keyOverride) {
    return new Promise((resolve, reject) => {
      const id = ++msgSeq;
      inflight.set(id, { resolve, reject });
      worker.postMessage(
        { id, buf, dekKey: keyOverride || state.dekKey, aadStr, decodeJson },
        [buf]
      );
    });
  }

  // --- Helpers ---
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToHex(u8) {
    return Array.from(u8).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function sha256Hex(buf) {
    const dig = await crypto.subtle.digest('SHA-256', buf);
    return bytesToHex(new Uint8Array(dig));
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function parseBranchHash() {
    const h = String(window.location.hash || '');
    const m = h.match(/^#b=(\d+)\.(\d+)/);
    if (!m) return null;
    return { epoch: Number(m[1]), seq: Number(m[2]) };
  }

  function updateSyncStatusUI() {
    const pill = $('sync-pill');
    const link = parseBranchHash();
    const ep = state.epoch || 1;
    const sq = state.seq || 1;
    if (link && link.epoch < state.maxEpochSeen) {
      pill.classList.add('lag');
      pill.textContent = `已切至第 ${ep} 世`;
      showBanner(`此链接属已回滚分支（第 ${link.epoch} 世·第 ${link.seq} 拍）`, '跳至最新', () => {
        window.location.hash = `#b=${ep}.${sq}`;
        hideBanner();
        updateSyncStatusUI();
      });
      diag.syncText = pill.textContent;
      return;
    }
    if (link && link.epoch === ep && link.seq > sq) {
      const lag = link.seq - sq;
      pill.classList.add('lag');
      pill.textContent = `第 ${sq} 拍 · 第 ${link.seq} 拍同步中（落后 ${lag} 拍）`;
      diag.syncText = pill.textContent;
      return;
    }
    if (diag.fallbackMode) {
      pill.classList.add('lag');
      pill.textContent = `离线快照 · 停在第 ${sq} 拍`;
      diag.syncText = pill.textContent;
      return;
    }
    pill.classList.remove('lag');
    pill.textContent = `已同步 · 第 ${sq} 拍`;
    diag.syncText = pill.textContent;
  }

  function showBanner(msg, btnText, onClick) {
    const bar = $('sync-banner');
    $('sync-banner-text').textContent = msg;
    const btn = $('sync-banner-btn');
    if (btnText && onClick) {
      btn.textContent = btnText;
      btn.classList.remove('hidden');
      btn.onclick = onClick;
    } else {
      btn.classList.add('hidden');
      btn.onclick = null;
    }
    bar.classList.remove('hidden');
  }

  function hideBanner() {
    $('sync-banner').classList.add('hidden');
  }

  async function fetchObjectBytes(relPath, expectedSha) {
    const url = relPath.startsWith('./') ? relPath : `./${relPath}`;
    let cache = null;
    if ('caches' in window) {
      cache = await caches.open(CACHE_NAME);
      const hit = await cache.match(url);
      if (hit) {
        const buf = await hit.arrayBuffer();
        if (!expectedSha || (await sha256Hex(buf)) === expectedSha) {
          return buf;
        }
      }
    }
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) {
      const err = new Error(`Missing shard ${relPath}: HTTP ${res.status}`);
      err.isSyncError = true;
      throw err;
    }
    const buf = await res.arrayBuffer();
    if (expectedSha) {
      const got = await sha256Hex(buf);
      if (got !== expectedSha) {
        const err = new Error(`SHA256 mismatch on ${relPath}`);
        err.isSyncError = true;
        throw err;
      }
    }
    if (cache) {
      cache.put(url, new Response(buf.slice(0), { headers: { 'Content-Type': 'application/octet-stream' } })).catch(() => {});
    }
    return buf;
  }

  function assertMonotonicEpoch(ep) {
    const epochNum = Number(ep || 1);
    if (epochNum < state.maxEpochSeen) {
      diag.rejectedLowEpoch += 1;
      const err = new Error(`Rejected stale branch epoch ${epochNum} < ${state.maxEpochSeen}`);
      err.isLowEpoch = true;
      throw err;
    }
  }

  async function recordMaxEpoch(ep, sq) {
    const epochNum = Math.max(1, Number(ep || 1));
    if (epochNum > state.maxEpochSeen) {
      state.maxEpochSeen = epochNum;
      await idbPut({ id: 'max_epoch_seen', epoch: epochNum, seq: Number(sq || 1) });
    }
  }

  async function fetchAndVerifyVersion(latest) {
    if (!latest || !latest.manifest) {
      const err = new Error('Invalid latest.json');
      err.isSyncError = true;
      throw err;
    }
    const ep = Math.max(1, Number(latest.epoch || 1));
    const sq = Math.max(1, Number(latest.seq || 1));
    assertMonotonicEpoch(ep);
    const epKey = await getEpochKey(ep);

    const manRes = await fetch(`./${latest.manifest}?v=${encodeURIComponent(latest.version_id || '')}`, { cache: 'no-store' });
    if (!manRes.ok) {
      const err = new Error(`Missing manifest ${latest.manifest}`);
      err.isSyncError = true;
      throw err;
    }
    const manBuf = await manRes.arrayBuffer();
    if (latest.manifest_sha256) {
      const manHex = await sha256Hex(manBuf);
      if (manHex !== latest.manifest_sha256) {
        const err = new Error('manifest SHA256 mismatch');
        err.isSyncError = true;
        throw err;
      }
    }
    const manifest = await workerDecrypt(manBuf, epochAad(ep, sq, 'manifest'), true, epKey);
    const reqObjs = Array.isArray(latest.require_objects) ? latest.require_objects : [];
    for (const rel of reqObjs) {
      let expSha = '';
      if (manifest.core && manifest.core.object === rel) expSha = manifest.core.sha256;
      else if (manifest.search_index && manifest.search_index.object === rel) expSha = manifest.search_index.sha256;
      await fetchObjectBytes(rel, expSha);
    }
    const coreBuf = await fetchObjectBytes(manifest.core.object, manifest.core.sha256);
    const core = await workerDecrypt(coreBuf, epochAad(ep, sq, 'core'), true, epKey);
    await recordMaxEpoch(ep, sq);
    return { versionId: latest.version_id || '', epoch: ep, seq: sq, manifest, core };
  }

  async function tryFetchFastLaneDelta(fastObj, currentCore) {
    if (!fastObj || !fastObj.path || !currentCore) return null;
    const ep = Math.max(1, Number(fastObj.epoch || 1));
    const sq = Math.max(1, Number(fastObj.seq || 1));
    assertMonotonicEpoch(ep);
    if (ep !== Number(state.epoch || 1) || sq <= Number(state.seq || 0)) return null;
    const epKey = await getEpochKey(ep);
    const deltaBuf = await fetchObjectBytes(fastObj.path, fastObj.sha256);
    const delta = await workerDecrypt(deltaBuf, epochAad(ep, sq, 'fast_delta'), true, epKey);
    if (!delta || Number(delta.epoch) !== ep || Number(delta.seq) !== sq) return null;
    const mergedPages = { ...(currentCore.pages || {}), ...(delta.pages_patch || {}) };
    const nextCore = {
      ...currentCore,
      epoch: ep,
      seq: sq,
      cursor: delta.cursor || currentCore.cursor,
      day: delta.day || currentCore.day,
      snapshot_badge: delta.snapshot_badge || currentCore.snapshot_badge,
      focus_v1: delta.focus_v1 || currentCore.focus_v1,
      pages: mergedPages,
      derived_parity: delta.derived_parity || currentCore.derived_parity,
    };
    diag.fastLaneUsed = true;
    return {
      versionId: `${state.versionId}-f${sq}`,
      epoch: ep,
      seq: sq,
      manifest: { ...state.manifest, epoch: ep, seq: sq },
      core: nextCore,
    };
  }

  // --- Key Unlock / KEK unwrap ---
  async function loadKeyEnv() {
    const url = './key.enc';
    let cache = null;
    if ('caches' in window) cache = await caches.open(CACHE_NAME);
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) {
        const txt = await res.text();
        if (cache) cache.put(url, new Response(txt, { headers: { 'Content-Type': 'application/json' } })).catch(() => {});
        return JSON.parse(txt);
      }
    } catch (_e) { /* offline fallback below */ }
    if (cache) {
      const hit = await cache.match(url);
      if (hit) return await hit.json();
    }
    throw new Error('无法读取密钥信封 key.enc');
  }

  async function unlockWithPassphrase(passphrase) {
    const keyEnc = state.keyEnc || (await loadKeyEnv());
    state.keyEnc = keyEnc;
    const salt = b64ToBytes(keyEnc.salt_b64);
    const baseKey = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveBits']);
    const kekBits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations: keyEnc.iterations || 600000, hash: 'SHA-256' },
      baseKey,
      256
    );
    const hmacKey = await crypto.subtle.importKey('raw', kekBits, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const tagBuf = await crypto.subtle.sign('HMAC', hmacKey, enc.encode('wenshu-wiki-fast-check-v1'));
    const fastHex = bytesToHex(new Uint8Array(tagBuf)).slice(0, 32);
    if (fastHex !== keyEnc.fast_check) {
      throw new Error('WRONG_PASSPHRASE');
    }
    const kekAes = await crypto.subtle.importKey('raw', kekBits, 'AES-GCM', false, ['decrypt']);
    const aad = enc.encode(`key-wrap:${keyEnc.book_id}:${keyEnc.key_ver}`);
    const dekRaw = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64ToBytes(keyEnc.nonce_b64), additionalData: aad },
      kekAes,
      b64ToBytes(keyEnc.wrapped_dek_b64)
    );
    // CRITICAL: import DEK & HKDF master with extractable = false!
    const dekKey = await crypto.subtle.importKey('raw', dekRaw, { name: 'AES-GCM' }, false, ['decrypt']);
    const dekHkdfKey = await crypto.subtle.importKey('raw', dekRaw, 'HKDF', false, ['deriveKey']);
    new Uint8Array(dekRaw).fill(0);
    state.dekKey = dekKey;
    state.dekHkdfKey = dekHkdfKey;
    state.epochKeys.clear();
    await idbPut({ id: 'active_key', dekKey, dekHkdfKey, key_ver: keyEnc.key_ver, book_id: keyEnc.book_id });
  }

  // --- Media LRU + Concurrency <= 3 + IntersectionObserver ---
  const thumbLRU = new Map();
  const visibleMedia = new Set();
  const pendingQueue = [];
  const inflightMedia = new Map();
  let activeWorkers = 0;
  let activeHd = null;

  function touchThumb(mediaId, url) {
    const prev = thumbLRU.get(mediaId);
    const els = prev ? prev.els : new Set();
    if (prev) thumbLRU.delete(mediaId);
    thumbLRU.set(mediaId, { url, els });
    while (thumbLRU.size > MAX_THUMB_BLOBS) {
      let victimKey = null;
      for (const k of thumbLRU.keys()) {
        if (!visibleMedia.has(k)) {
          victimKey = k;
          break;
        }
      }
      if (!victimKey) victimKey = thumbLRU.keys().next().value;
      const victim = thumbLRU.get(victimKey);
      thumbLRU.delete(victimKey);
      if (victim) {
        for (const imgEl of victim.els) imgEl.removeAttribute('src');
        revokeUrl(victim.url);
      }
    }
    syncDiagUrls();
  }

  function pumpQueue() {
    while (activeWorkers < MAX_CONCURRENCY && pendingQueue.length > 0) {
      const task = pendingQueue.shift();
      if (!task || task.cancelled) continue;
      if (!visibleMedia.has(task.mediaId)) {
        task.cancelled = true;
        inflightMedia.delete(task.mediaId);
        continue;
      }
      activeWorkers += 1;
      (async () => {
        try {
          const mRec = state.manifest && state.manifest.media && state.manifest.media[task.mediaId];
          if (!mRec || !mRec.thumb) return;
          const encBuf = await fetchObjectBytes(mRec.thumb.object, mRec.thumb.sha256);
          const rawBuf = await workerDecrypt(encBuf, `${SCHEMA_VER}:media:${task.mediaId}:thumb`, false, state.dekKey);
          if (task.cancelled) return;
          const url = URL.createObjectURL(new Blob([rawBuf], { type: 'image/webp' }));
          touchThumb(task.mediaId, url);
          const rec = thumbLRU.get(task.mediaId);
          document.querySelectorAll(`img[data-media-id="${CSS.escape(task.mediaId)}"]`).forEach((imgEl) => {
            imgEl.src = url;
            if (rec) rec.els.add(imgEl);
          });
        } catch (_e) {
          /* ignore individual broken thumb */
        } finally {
          inflightMedia.delete(task.mediaId);
          activeWorkers -= 1;
          pumpQueue();
        }
      })();
    }
  }

  const io = ('IntersectionObserver' in window)
    ? new IntersectionObserver((entries) => {
      for (const ent of entries) {
        const img = ent.target;
        const mid = img.dataset.mediaId;
        if (!mid) continue;
        if (ent.isIntersecting) {
          visibleMedia.add(mid);
          if (thumbLRU.has(mid)) {
            const rec = thumbLRU.get(mid);
            touchThumb(mid, rec.url);
            img.src = rec.url;
            rec.els.add(img);
          } else if (!inflightMedia.has(mid)) {
            const job = { mediaId: mid, cancelled: false };
            inflightMedia.set(mid, job);
            pendingQueue.push(job);
            pumpQueue();
          }
        } else {
          visibleMedia.delete(mid);
          const queued = inflightMedia.get(mid);
          if (queued) queued.cancelled = true;
        }
      }
    }, { rootMargin: '100% 0px' })
    : null;

  function observeThumbImg(imgEl, mediaId) {
    imgEl.dataset.mediaId = mediaId;
    imgEl.decoding = 'async';
    if (thumbLRU.has(mediaId)) {
      const rec = thumbLRU.get(mediaId);
      touchThumb(mediaId, rec.url);
      imgEl.src = rec.url;
      rec.els.add(imgEl);
    }
    if (io) io.observe(imgEl);
  }

  async function openLightbox(index) {
    const order = state.galleryOrder;
    if (!order.length) return;
    const idx = ((index % order.length) + order.length) % order.length;
    state.lbIndex = idx;
    const item = order[idx];
    $('lb-title').textContent = `${item.title || '定格画作'} (${idx + 1}/${order.length})`;
    $('lb-cap').textContent = [item.day, item.location, item.caption].filter(Boolean).join(' · ');
    const sceneBtn = $('lb-scene');
    if (item.day || item.scene_id) {
      sceneBtn.classList.remove('hidden');
      sceneBtn.onclick = () => {
        closeLightbox();
        state.activeTab = 'timeline';
        state.timelineMode = 'timeline';
        renderShell();
        const target = document.querySelector(`[data-day="${CSS.escape(item.day || '')}"]`);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
    } else {
      sceneBtn.classList.add('hidden');
    }
    $('lightbox').classList.remove('hidden');

    if (activeHd) {
      $('lb-img').removeAttribute('src');
      revokeUrl(activeHd.url);
      activeHd = null;
      syncDiagUrls();
    }

    const mRec = state.manifest && state.manifest.media && state.manifest.media[item.media_id];
    if (!mRec) return;
    const spec = mRec.hd || mRec.thumb;
    const variant = mRec.hd ? 'hd' : 'thumb';
    const encBuf = await fetchObjectBytes(spec.object, spec.sha256);
    const rawBuf = await workerDecrypt(encBuf, `${SCHEMA_VER}:media:${item.media_id}:${variant}`, false, state.dekKey);
    if (state.lbIndex !== idx || $('lightbox').classList.contains('hidden')) return;
    const url = URL.createObjectURL(new Blob([rawBuf], { type: 'image/webp' }));
    if (activeHd) revokeUrl(activeHd.url);
    activeHd = { mediaId: item.media_id, url };
    $('lb-img').src = url;
    syncDiagUrls();
  }

  function closeLightbox() {
    $('lightbox').classList.add('hidden');
    $('lb-img').removeAttribute('src');
    if (activeHd) {
      revokeUrl(activeHd.url);
      activeHd = null;
      syncDiagUrls();
    }
  }

  // Lightbox horizontal swipe navigation
  let swipeStartX = 0;
  let swipeStartY = 0;
  $('lb-body').addEventListener('touchstart', (ev) => {
    if (ev.touches && ev.touches.length === 1) {
      swipeStartX = ev.touches[0].clientX;
      swipeStartY = ev.touches[0].clientY;
    }
  }, { passive: true });
  $('lb-body').addEventListener('touchend', (ev) => {
    if ($('lightbox').classList.contains('hidden')) return;
    const t = ev.changedTouches && ev.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - swipeStartX;
    const dy = t.clientY - swipeStartY;
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      if (dx < 0) openLightbox(state.lbIndex + 1);
      else openLightbox(state.lbIndex - 1);
    }
  }, { passive: true });

  // --- Search & Bucket Lazy Decrypt ---
  async function ensureSearchIndex() {
    if (state.searchItems) return state.searchItems;
    if (!state.searchPromise) {
      state.searchPromise = (async () => {
        const si = state.manifest.search_index;
        const ep = Math.max(1, Number((state.manifest && state.manifest.epoch) || state.epoch || 1));
        const sq = Math.max(1, Number((state.manifest && state.manifest.seq) || state.seq || 1));
        const epKey = await getEpochKey(ep);
        const encBuf = await fetchObjectBytes(si.object, si.sha256);
        const payload = await workerDecrypt(encBuf, epochAad(ep, sq, 'search_index'), true, epKey);
        state.searchItems = payload.items || [];
        diag.searchIndexDecrypted = true;
        return state.searchItems;
      })();
    }
    return state.searchPromise;
  }

  async function openCatalogEntry(entryId) {
    if (!entryId || !state.core) return;
    const map = state.core.entry_bucket_map || {};
    const bucketId = map[entryId];
    if (!bucketId) return;
    let entries = state.buckets.get(bucketId);
    if (!entries) {
      const bRec = state.manifest.buckets[bucketId];
      if (!bRec) return;
      const ep = Math.max(1, Number((state.manifest && state.manifest.epoch) || state.epoch || 1));
      const sq = Math.max(1, Number((state.manifest && state.manifest.seq) || state.seq || 1));
      const epKey = await getEpochKey(ep);
      const encBuf = await fetchObjectBytes(bRec.object, bRec.sha256);
      const payload = await workerDecrypt(encBuf, epochAad(ep, sq, bucketId), true, epKey);
      entries = payload.entries || [];
      state.buckets.set(bucketId, entries);
    }
    const found = entries.find((e) => e.id === entryId);
    if (!found) return;
    const drawer = $('entry-drawer');
    drawer.innerHTML = '';
    drawer.append(el('div', 'sheet-grip'));
    const head = el('div', 'sheet-head');
    head.append(el('div', 'sec-title', `${found.title} · ${found.category_label}`));
    const clsBtn = el('button', 'icon-btn', '关闭');
    clsBtn.type = 'button';
    clsBtn.onclick = () => closeAllSheets(false);
    head.append(clsBtn);
    drawer.append(head);
    const body = el('div', 'sheet-scroll');
    for (const blk of found.blocks || []) body.append(renderBlock(blk, { currentEntryId: found.id }));
    drawer.append(body);
    openSheet('entry-drawer');
  }

  // --- Block Renderer (10 core block types + auto long KV stack + vertical transactions) ---
  function renderKVRows(rows) {
    const box = el('div');
    for (const r of rows || []) {
      const kStr = String(r.k || '');
      const vStr = String(r.v || '');
      const isLong = kStr.length > 10 || vStr.length > 16 || vStr.includes('\n');
      const row = el('div', `kv-row${isLong ? ' kv-stack' : ''}${r.entry_id ? ' clickable' : ''}`);
      row.append(el('div', 'kv-k', kStr));
      const val = el('div', 'kv-v');
      if (r.badge) val.append(el('span', 'sec-badge', r.badge), ' ');
      val.append(document.createTextNode(vStr));
      if (r.entry_id) {
        row.onclick = () => openCatalogEntry(r.entry_id);
      }
      row.append(val);
      box.append(row);
    }
    return box;
  }

  function renderFocusHero(focusObj, newIds) {
    if (!focusObj) return null;
    const sec = el('section', 'sec focus-sec');
    const head = el('div', 'sec-head');
    head.append(el('div', 'sec-title', '本拍焦点概览'), el('span', 'sec-badge tnum', `第 ${focusObj.seq || state.seq} 拍`));
    sec.append(head);
    if (focusObj.summary) {
      const sum = el('div', 'card-sub', focusObj.summary);
      sum.style.marginBottom = '8px';
      sec.append(sum);
    }
    const items = focusObj.items || [];
    for (const it of items) {
      const isNew = newIds && newIds.has(it.id);
      const btn = el('button', `focus-item${isNew ? ' is-new' : ''}`);
      btn.type = 'button';
      const kLbl = FOCUS_KIND_LABELS[it.kind] || '动态';
      const kPill = el('span', `focus-kind k-${it.kind}`, it.badge || kLbl);
      const main = el('div', 'focus-main');
      main.append(el('div', 'focus-t', it.title || ''));
      if (it.detail) main.append(el('div', 'focus-d', it.detail));
      const chev = el('span', 'card-sub', '›');
      chev.style.fontSize = '18px';
      btn.append(kPill, main, chev);
      btn.onclick = () => {
        if (it.card_id) {
          openCatalogEntry(it.card_id);
        } else if (it.tab && it.tab !== state.activeTab) {
          state.activeTab = it.tab;
          renderShell();
        }
      };
      sec.append(btn);
    }
    return sec;
  }

  const sourceNames = { public: '公开', seen: '亲眼所见', heard: '听闻' };

  function renderSocialUpdates(rows) {
    const section = el('section', 'sec social-updates');
    section.append(el('div', 'sec-title', '身边近况'));
    for (const row of rows.slice(0, 3)) {
      const edge = row.edge;
      const btn = el('button', 'social-update');
      btn.type = 'button';
      btn.append(el('span', 'focus-kind', sourceNames[edge.src]),
        el('span', '', row.from_name + ' → ' + row.to_name + ' · ' + edge.summary));
      btn.onclick = () => openCatalogEntry('actor:' + edge.from);
      section.append(btn);
    }
    return section;
  }

  function svgElement(tag, attrs, text) {
    const item = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) item.setAttribute(k, v);
    if (text) item.textContent = text;
    return item;
  }

  function renderSocialGraph(graph) {
    const wrap = el('section', 'social-graph');
    wrap.append(el('div', 'sec-title', 'Ta 的人际圈'));
    const direct = new Set();
    for (const edge of graph.edges) {
      if (edge.from === graph.center_id) direct.add(edge.to);
      if (edge.to === graph.center_id) direct.add(edge.from);
    }
    const svg = svgElement('svg', { viewBox: '0 0 320 320', 'aria-label': '主角所见的人际脉络' });
    const pos = new Map([[graph.center_id, {x: 160, y: 160, ring: 'center'}]]);
    const neighbors = graph.nodes.filter(n => n.id !== graph.center_id);
    function ring(nodes, r, offset, level) {
      nodes.forEach((n, i) => {
        const angle = offset + 2 * Math.PI * i / nodes.length;
        pos.set(n.id, {x: 160 + r * Math.cos(angle), y: 160 + r * Math.sin(angle), ring: level});
      });
    }
    const near = neighbors.filter(n => direct.has(n.id));
    const far = neighbors.filter(n => !direct.has(n.id));
    ring(near, far.length ? Math.max(70, 10 * near.length) : 102, -Math.PI / 2, 'inner');
    ring(far, 133, -Math.PI / 2 + Math.PI / Math.max(1, near.length), 'outer');
    const names = new Map(graph.nodes.map(n => [n.id, n.name]));
    const detail = el('details');
    detail.append(el('summary', '', '查看来往'));
    for (const e of graph.edges) {
      const a = pos.get(e.from), b = pos.get(e.to);
      const dx = b.x - a.x, dy = b.y - a.y, distance = Math.hypot(dx, dy);
      const ux = dx / distance, uy = dy / distance;
      const gap = graph.edges.some(o => o.from === e.to && o.to === e.from) ? 4 : 0;
      const x = b.x - ux * 23 - uy * gap, y = b.y - uy * 23 + ux * gap;
      const color = e.src === 'seen' ? 'var(--accent2)' : 'var(--muted)';
      const line = svgElement('line', {x1: a.x + ux * 22 - uy * gap, y1: a.y + uy * 22 + ux * gap,
        x2: x, y2: y, stroke: color, 'stroke-width': e.src === 'seen' ? 3 : 1.5, 'data-src': e.src});
      if (e.src === 'heard') line.setAttribute('stroke-dasharray', '5 4');
      const words = names.get(e.from) + ' → ' + names.get(e.to) + ' · ' + e.label;
      line.append(svgElement('title', {}, words));
      svg.append(line, svgElement('path', {d: 'M0 0 L-6 -3 L-6 3 Z', fill: color,
        transform: 'translate(' + x + ' ' + y + ') rotate(' + Math.atan2(dy, dx) * 180 / Math.PI + ')'}));
      detail.append(el('p', '', sourceNames[e.src] + ' · ' + words + (e.summary === e.label ? '' : '，' + e.summary)));
    }
    for (const n of graph.nodes) {
      const {x, y, ring} = pos.get(n.id);
      const node = svgElement('g', {role: 'button', tabindex: 0, 'aria-label': n.name, 'data-actor': n.id,
        class: 'social-node ' + ring, transform: 'translate(' + x + ' ' + y + ')'});
      node.append(svgElement('rect', {x: -23, y: -23, width: 46, height: 46, fill: 'transparent'}),
        svgElement('circle', {r: 22}), svgElement('text', {'text-anchor': 'middle', y: 4},
          n.name.length > 3 ? n.name.slice(0, 2) + '…' : n.name));
      node.onclick = () => openCatalogEntry('actor:' + n.id);
      node.onkeydown = ev => {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); node.onclick(); }
      };
      svg.append(node);
    }
    if (neighbors.length) wrap.append(svg, el('div', 'social-key', '实线 公开 · 亮线 亲眼所见 · 虚线 听闻'), detail);
    else wrap.append(el('p', 'card-sub', '还没见过与旁人的来往。'));
    return wrap;
  }

  function renderBlock(blk, ctx) {
    if (blk && blk.type === 'social_graph') return renderSocialGraph(blk);
    const t = blk && blk.type;
    if (t === 'stat_bar') {
      const wrap = el('div', 'bar-wrap');
      const head = el('div', 'bar-head');
      head.append(el('span', '', blk.label), el('strong', 'tnum', blk.locked ? '🔒 未开盘' : `${blk.value}${blk.unit || ''}`));
      wrap.append(head);
      if (!blk.locked) {
        const track = el('div', 'bar-track');
        const pct = Math.max(0, Math.min(100, (Number(blk.value || 0) / Math.max(1, Number(blk.max || 100))) * 100));
        const fill = el('div', 'bar-fill');
        fill.style.width = `${pct}%`;
        track.append(fill);
        if (blk.wall) {
          const wall = el('div', 'bar-wall');
          wall.style.left = `${(Number(blk.wall) / Math.max(1, Number(blk.max || 100))) * 100}%`;
          wall.title = `${blk.wall} 分瓶颈墙`;
          track.append(wall);
        }
        wrap.append(track);
      }
      if (blk.hint) wrap.append(el('div', 'bar-hint tnum', blk.hint));
      return wrap;
    }

    if (t === 'meter') {
      const wrap = el('div', 'bar-wrap');
      const head = el('div', 'bar-head');
      head.append(el('span', '', blk.label), el('strong', 'mp-dots tnum', blk.caption || `${blk.value}/${blk.max}`));
      const track = el('div', 'bar-track');
      const pct = Math.max(0, Math.min(100, (Number(blk.value || 0) / Math.max(1, Number(blk.max || 1))) * 100));
      const fill = el('div', 'bar-fill');
      fill.style.width = `${pct}%`;
      track.append(fill);
      wrap.append(head, track);
      return wrap;
    }

    if (t === 'card') {
      const rar = blk.rarity || 'common';
      const acc = blk.accent ? `accent-${blk.accent}` : '';
      const card = el('div', `card rarity-${rar} ${acc}`);
      const top = el('div', 'card-top');
      const lead = el('div', 'card-lead');
      if (blk.actor_id) {
        const av = el('div', 'actor-avatar');
        const mono = el('span', 'actor-mono', String(blk.title || '人').slice(0, 1));
        av.append(mono);
        if (blk.media_id) {
          const img = el('img', 'actor-avatar-img');
          img.alt = '';
          img.setAttribute('aria-label', blk.title || '人物立绘');
          const showImg = () => { img.style.opacity = '1'; mono.style.display = 'none'; };
          img.onload = showImg;
          observeThumbImg(img, blk.media_id);
          if (img.complete && img.naturalWidth > 0) showImg();
          av.append(img);
        }
        lead.append(av);
      }
      const txtWrap = el('div');
      txtWrap.style.minWidth = '0';
      txtWrap.append(el('div', 'card-t', blk.title));
      if (blk.subtitle) txtWrap.append(el('div', 'card-sub', blk.subtitle));
      lead.append(txtWrap);
      top.append(lead);
      if (blk.badge) top.append(el('span', 'sec-badge tnum', blk.badge));
      card.append(top);
      if (blk.body) card.append(el('div', 'card-body', blk.body));
      if (Array.isArray(blk.tags) && blk.tags.length) {
        const tg = el('div', 'chips');
        tg.style.marginTop = '6px';
        for (const tag of blk.tags) {
          const isStory = String(tag).includes('信物');
          tg.append(el('span', `tag-pill${isStory ? ' story' : ''}`, tag));
        }
        card.append(tg);
      }
      if (blk.rows && blk.rows.length) {
        const det = el('details');
        det.style.marginTop = '6px';
        const sum = el('summary', '', `展开明细 (${blk.rows.length})`);
        det.append(sum, renderKVRows(blk.rows));
        card.append(det);
      }
      if (blk.entry_id && (!ctx || ctx.currentEntryId !== blk.entry_id)) {
        const linkBtn = el('button', 'chip', '查阅词条详情');
        linkBtn.type = 'button';
        linkBtn.style.marginTop = '8px';
        linkBtn.onclick = () => openCatalogEntry(blk.entry_id);
        card.append(linkBtn);
      }
      return card;
    }

    if (t === 'transactions') {
      const box = el('div');
      if (blk.title) box.append(el('div', 'card-sub', blk.title));
      const list = el('div', 'tx-list');
      for (const tx of blk.rows || []) {
        const item = el('div', 'tx-card');
        const top = el('div', 'tx-top');
        top.append(el('div', 'tx-title', tx.title || tx.kind_label));
        const amt = el('div', `tx-amt tnum ${Number(tx.delta_fen || 0) >= 0 ? 'pos' : 'neg'}`, tx.amount_str || '');
        top.append(amt);
        const meta = el('div', 'tx-meta tnum');
        meta.append(
          el('span', 'tag-pill', tx.account_label || '账户'),
          el('span', '', tx.kind_label || ''),
          el('span', '', tx.at || '')
        );
        item.append(top, meta);
        if (tx.note) item.append(el('div', 'card-sub', tx.note));
        list.append(item);
      }
      box.append(list);
      if (blk.total) box.append(el('div', 'bar-hint tnum', blk.total));
      return box;
    }

    if (t === 'kv_list') {
      const box = el('div');
      if (blk.title) box.append(el('div', 'card-sub', blk.title));
      if (blk.title === '分账余额' && Array.isArray(blk.rows) && blk.rows.length >= 2) {
        const grid = el('div', 'wallet-grid');
        for (const r of blk.rows) {
          const cell = el('div', 'wallet-cell');
          const kh = el('div', 'wallet-k');
          kh.append(el('span', '', r.k || ''));
          if (r.badge) kh.append(el('span', 'sec-badge', r.badge));
          cell.append(kh, el('div', 'wallet-v tnum', r.v || ''));
          grid.append(cell);
        }
        box.append(grid);
        return box;
      }
      box.append(renderKVRows(blk.rows));
      return box;
    }

    if (t === 'tag_chips') {
      const box = el('div');
      if (blk.title) box.append(el('div', 'card-sub', blk.title));
      const chips = el('div', 'chips');
      for (const c of blk.chips || []) {
        if (c.filter_key === 'actor' && c.filter_val) {
          const chip = el('button', `chip${c.active ? ' active' : ''}`, c.label);
          chip.type = 'button';
          chip.onclick = () => openCatalogEntry(`actor:${c.filter_val}`);
          chips.append(chip);
        } else {
          chips.append(el('span', 'tag-pill', c.label));
        }
      }
      box.append(chips);
      return box;
    }

    if (t === 'ledger') {
      const wrap = el('div', 'tbl-wrap');
      const tbl = el('table', 'ledger');
      const thead = el('thead');
      const tr = el('tr');
      for (const c of blk.columns || []) tr.append(el('th', '', c));
      thead.append(tr);
      tbl.append(thead);
      const tbody = el('tbody');
      for (const r of blk.rows || []) {
        const rtr = el('tr');
        for (const cell of r) rtr.append(el('td', 'tnum', cell));
        tbody.append(rtr);
      }
      tbl.append(tbody);
      wrap.append(tbl);
      if (blk.total) wrap.append(el('div', 'bar-hint tnum', blk.total));
      return wrap;
    }

    if (t === 'gallery') {
      const grid = el('div', 'gal-grid');
      const assetMap = {};
      for (const a of (state.core.gallery && state.core.gallery.assets) || []) assetMap[a.media_id] = a;
      for (const item of blk.items || []) {
        const asset = assetMap[item.media_id] || {};
        const card = el('button', 'gal-item');
        card.type = 'button';
        const box = el('div', 'gal-box');
        box.style.aspectRatio = asset.aspect_ratio || '4 / 3';
        const img = el('img', 'gal-img');
        img.alt = '';
        img.setAttribute('aria-label', item.title || '定格');
        observeThumbImg(img, item.media_id);
        box.append(img);
        card.append(box, el('div', 'gal-cap', `${item.starred ? '★ ' : ''}${item.title || ''}`));
        card.onclick = () => {
          const gIdx = state.galleryOrder.findIndex((g) => g.ref_id === item.ref_id);
          openLightbox(gIdx >= 0 ? gIdx : 0);
        };
        grid.append(card);
      }
      return grid;
    }

    if (t === 'timeline') {
      const box = el('div');
      let lastDay = '';
      for (const ev of blk.events || []) {
        if (ev.day && ev.day !== lastDay) {
          lastDay = ev.day;
          const dHead = el('div', 'sec-sub card-sub tnum', ev.day);
          dHead.dataset.day = ev.day;
          dHead.style.margin = '8px 0 4px';
          dHead.style.fontWeight = '700';
          box.append(dHead);
        }
        const row = el('div', 'tl-item');
        if (ev.day) row.dataset.day = ev.day;
        const hd = el('div', 'tl-head');
        hd.append(el('span', '', ev.title), el('span', 'sec-badge tnum', (ev.at || '').slice(11, 16) || ev.kind));
        row.append(hd);
        if (ev.summary) row.append(el('div', 'card-body', ev.summary));
        if (ev.media_id) {
          const jBtn = el('button', 'chip', '查看定格画作');
          jBtn.type = 'button';
          jBtn.style.marginTop = '6px';
          jBtn.onclick = () => {
            const gIdx = state.galleryOrder.findIndex((g) => g.media_id === ev.media_id);
            openLightbox(gIdx >= 0 ? gIdx : 0);
          };
          row.append(jBtn);
        }
        box.append(row);
      }
      return box;
    }

    if (t === 'link_list') {
      const chips = el('div', 'chips');
      for (const lk of blk.links || []) {
        const btn = el('button', 'chip', lk.label);
        btn.type = 'button';
        btn.onclick = () => { if (lk.entry_id) openCatalogEntry(lk.entry_id); };
        chips.append(btn);
      }
      return chips;
    }

    const fallbackRows = [];
    for (const [k, v] of Object.entries(blk || {})) {
      if (k !== 'type') fallbackRows.push({ k, v: typeof v === 'string' ? v : JSON.stringify(v), badge: '', entry_id: '' });
    }
    return renderKVRows(fallbackRows);
  }

  function renderSection(sec) {
    const wrap = sec.collapsible ? el('details', 'sec') : el('section', 'sec');
    if (sec.collapsible && sec.default_open) wrap.open = true;
    if (sec.collapsible) {
      const sum = el('summary');
      sum.append(el('span', '', sec.title), sec.badge ? el('span', 'sec-badge tnum', sec.badge) : el('span'));
      wrap.append(sum);
    } else {
      const head = el('div', 'sec-head');
      head.append(el('div', 'sec-title', sec.title));
      if (sec.badge) head.append(el('span', 'sec-badge tnum', sec.badge));
      wrap.append(head);
    }
    for (const blk of sec.blocks || []) wrap.append(renderBlock(blk));
    return wrap;
  }

  function renderShell(opts) {
    if (!state.core) return;
    $('unlock-view').classList.add('hidden');
    $('shell-view').classList.remove('hidden');

    const core = state.core;
    $('brand-title').textContent = (core.book_meta && core.book_meta.title) || '共创手账';
    $('snap-badge').textContent = core.snapshot_badge || '';
    state.galleryOrder = (core.gallery && core.gallery.items) || [];
    updateSyncStatusUI();

    const nav = $('nav-inner');
    nav.innerHTML = '';
    for (const t of core.nav_tabs || []) {
      const btn = el('button', `nav-btn${state.activeTab === t.id ? ' active' : ''}`);
      btn.type = 'button';
      btn.dataset.tab = t.id;
      btn.innerHTML = `${TAB_ICONS[t.id] || ''}<span>${t.label}</span>`;
      btn.onclick = () => {
        state.activeTab = t.id;
        closeAllSheets(false);
        renderShell();
        window.scrollTo(0, 0);
      };
      nav.append(btn);
    }

    const main = $('main-content');
    main.innerHTML = '';
    const page = (core.pages && core.pages[state.activeTab]) || { sections: [] };

    if (state.activeTab === 'today' && core.focus_v1) {
      const hero = renderFocusHero(core.focus_v1, (opts && opts.newFocusIds) || state.newFocusIds);
      if (hero) main.append(hero);
    }

    if (page.social_updates && page.social_updates.length) main.append(renderSocialUpdates(page.social_updates));

    if (state.activeTab === 'social') {
      const filters = el('div', 'chips');
      for (const [fk, fl] of [['all', '全部'], ['present', '在场'], ['亲近', '亲近'], ['熟悉', '熟悉'], ['认识', '认识']]) {
        const b = el('button', `chip${state.socialFilter === fk ? ' active' : ''}`, fl);
        b.type = 'button';
        b.onclick = () => { state.socialFilter = fk; renderShell(); };
        filters.append(b);
      }
      main.append(filters);
    }

    if (state.activeTab === 'items') {
      const bar = el('div', 'subtabs');
      for (const sec of page.sections || []) {
        const b = el('button', `subtab-btn${state.itemsSubTab === sec.id ? ' active' : ''}`, sec.title);
        b.type = 'button';
        b.dataset.subtab = sec.id;
        b.onclick = () => { state.itemsSubTab = sec.id; renderShell(); };
        bar.append(b);
      }
      const allBtn = el('button', `subtab-btn${state.itemsSubTab === 'items_all' ? ' active' : ''}`, '全部');
      allBtn.type = 'button';
      allBtn.dataset.subtab = 'items_all';
      allBtn.onclick = () => { state.itemsSubTab = 'items_all'; renderShell(); };
      bar.append(allBtn);
      main.append(bar);
    }

    if (state.activeTab === 'timeline') {
      const bar = el('div', 'subtabs');
      for (const [mk, ml] of [['timeline', '时间轴'], ['gallery', `画廊 (${state.galleryOrder.length})`]]) {
        const b = el('button', `subtab-btn${state.timelineMode === mk ? ' active' : ''}`, ml);
        b.type = 'button';
        b.onclick = () => { state.timelineMode = mk; renderShell(); };
        bar.append(b);
      }
      main.append(bar);
    }

    const orderedSections = (state.activeTab === 'items' && state.itemsSubTab === 'items_all')
      ? ['items_worn', 'items_wallet', 'items_keepsakes', 'items_carried']
          .map((sid) => (page.sections || []).find((s) => s.id === sid))
          .filter(Boolean)
      : (page.sections || []);

    for (const sec of orderedSections) {
      if (state.activeTab === 'items' && state.itemsSubTab !== 'items_all' && sec.id !== state.itemsSubTab) continue;
      if (state.activeTab === 'timeline') {
        if (state.timelineMode === 'timeline' && sec.id === 'timeline_gallery') continue;
        if (state.timelineMode === 'gallery' && sec.id !== 'timeline_gallery') continue;
      }
      if (state.activeTab === 'social' && sec.id === 'social_spotlight' && state.socialFilter !== 'all') {
        const filtered = (sec.blocks || []).filter((b) => Array.isArray(b.tags) && (
          state.socialFilter === 'present' ? b.tags.includes('在场') : b.tags.includes(state.socialFilter)
        ));
        main.append(renderSection({ ...sec, blocks: filtered }));
        continue;
      }
      main.append(renderSection(sec));
    }
    if (opts && typeof opts.preserveScrollY === 'number') {
      window.scrollTo(0, opts.preserveScrollY);
    }
    syncDiagUrls();
  }

  function renderWikiDirDrawer() {
    const drawer = $('wiki-dir-drawer');
    if (activeSheetId === 'wiki-dir-drawer') {
      closeAllSheets(false);
      return;
    }
    drawer.innerHTML = '';
    drawer.append(el('div', 'sheet-grip'));
    const head = el('div', 'sheet-head');
    head.append(el('div', 'sec-title', `百科全书快速入口 (${(state.core.categories || []).length} 类)`));
    const cls = el('button', 'icon-btn', '关闭');
    cls.type = 'button';
    cls.onclick = () => closeAllSheets(false);
    head.append(cls);
    drawer.append(head);
    const body = el('div', 'sheet-scroll');
    const grid = el('div', 'tile-grid');
    for (const cat of state.core.categories || []) {
      const btn = el('button', 'tile-btn');
      btn.type = 'button';
      btn.append(el('span', '', cat.label), el('span', 'sec-badge tnum', cat.count));
      btn.onclick = async () => {
        if (cat.kind === 'collection') {
          closeAllSheets(false);
          state.activeTab = cat.target_tab;
          if (cat.id === 'gallery') state.timelineMode = 'gallery';
          renderShell();
          return;
        }
        $('search-inp').value = cat.label;
        await runSearch(cat.id, true);
      };
      grid.append(btn);
    }
    body.append(grid);
    drawer.append(body);
    openSheet('wiki-dir-drawer');
  }

  async function runSearch(query, byCategory) {
    const q = String(query || '').trim().toLowerCase();
    const drawer = $('search-drawer');
    if (!q) {
      if (activeSheetId === 'search-drawer') closeAllSheets(false);
      return;
    }
    drawer.innerHTML = '';
    drawer.append(el('div', 'sheet-grip'));
    const loadHead = el('div', 'sheet-head');
    loadHead.append(el('div', 'sec-title', '正在检索词条...'));
    const clsLoad = el('button', 'icon-btn', '收起');
    clsLoad.type = 'button';
    clsLoad.onclick = () => closeAllSheets(false);
    loadHead.append(clsLoad);
    drawer.append(loadHead);
    openSheet('search-drawer');

    const items = await ensureSearchIndex();
    const hits = items.filter((it) => {
      if (byCategory) return it.c === q;
      return (
        String(it.t || '').toLowerCase().includes(q)
        || String(it.fp || '').includes(q)
        || String(it.ip || '').includes(q)
        || (it.al || []).some((a) => String(a).toLowerCase().includes(q))
        || String(it.cl || '').toLowerCase().includes(q)
      );
    }).slice(0, 30);

    drawer.innerHTML = '';
    drawer.append(el('div', 'sheet-grip'));
    const head = el('div', 'sheet-head');
    head.append(el('div', 'sec-title', `检索命中 ${hits.length} 条`));
    const cls = el('button', 'icon-btn', '收起');
    cls.type = 'button';
    cls.onclick = () => closeAllSheets(false);
    head.append(cls);
    drawer.append(head);

    const body = el('div', 'sheet-scroll');
    if (!hits.length) {
      body.append(el('div', 'card-sub', '无匹配词条'));
    } else {
      for (const h of hits) {
        const btn = el('button', 'tile-btn');
        btn.type = 'button';
        btn.style.width = '100%';
        btn.style.marginBottom = '8px';
        btn.append(el('span', '', `${h.t} (${h.cl})`), el('span', 'sec-badge', h.st || h.c));
        btn.onclick = () => openCatalogEntry(h.id);
        body.append(btn);
      }
    }
    drawer.append(body);
    openSheet('search-drawer');
  }

  function stopSyncPoller() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function applySilentUpdate(nextVer) {
    const keepY = window.scrollY;
    const prevIds = new Set(((state.core && state.core.focus_v1 && state.core.focus_v1.items) || []).map((x) => x.id));
    const nextIds = new Set(((nextVer.core && nextVer.core.focus_v1 && nextVer.core.focus_v1.items) || []).filter((x) => !prevIds.has(x.id)).map((x) => x.id));
    const epochChanged = Number(nextVer.epoch || 1) !== Number(state.epoch || 1);
    state.versionId = nextVer.versionId;
    state.epoch = nextVer.epoch;
    state.seq = nextVer.seq;
    state.manifest = nextVer.manifest;
    state.core = nextVer.core;
    state.newFocusIds = nextIds;
    if (epochChanged || !nextVer.versionId.includes('-f')) {
      state.buckets.clear();
      state.searchItems = null;
      state.searchPromise = null;
    }
    diag.fallbackMode = false;
    renderShell({ preserveScrollY: keepY, newFocusIds: nextIds });
  }

  async function raceDualLaneUpdate(latestJson) {
    const link = parseBranchHash();
    const shouldRaceFast = Boolean(
      window.__WIKI_FAST_LANE__
      || (latestJson && latestJson.fast_lane)
      || (link && latestJson && link.epoch === Number(latestJson.epoch || 1) && link.seq > Number(latestJson.seq || 0))
    );
    let fastObj = null;
    if (shouldRaceFast) {
      try {
        const fRes = await fetch(`./fast.json?t=${Date.now()}`, { cache: 'no-store' });
        if (fRes.ok) fastObj = await fRes.json();
      } catch (_e) { /* silent convergence to primary gh-pages */ }
    }
    if (fastObj && state.core && latestJson) {
      const fPos = [Number(fastObj.epoch || 1), Number(fastObj.seq || 1)];
      const lPos = [Number(latestJson.epoch || 1), Number(latestJson.seq || 1)];
      if (fPos[0] > lPos[0] || (fPos[0] === lPos[0] && fPos[1] > lPos[1])) {
        try {
          const deltaVer = await tryFetchFastLaneDelta(fastObj, state.core);
          if (deltaVer) return deltaVer;
        } catch (_e) { /* silently converge to latestJson */ }
      }
    }
    const baseVer = await fetchAndVerifyVersion(latestJson);
    if (fastObj) {
      const fPos = [Number(fastObj.epoch || 1), Number(fastObj.seq || 1)];
      if (fPos[0] === baseVer.epoch && fPos[1] > baseVer.seq) {
        try {
          state.epoch = baseVer.epoch;
          state.seq = baseVer.seq;
          state.manifest = baseVer.manifest;
          state.versionId = baseVer.versionId;
          const patched = await tryFetchFastLaneDelta(fastObj, baseVer.core);
          if (patched) return patched;
        } catch (_e) { /* keep verified baseVer */ }
      }
    }
    return baseVer;
  }

  function scheduleSyncBackoff() {
    stopSyncPoller();
    const startedAt = Date.now();
    let step = 0;
    const tick = async () => {
      if (!state.dekKey) return;
      const link = parseBranchHash();
      const stillLagging = link && link.epoch === state.epoch && link.seq > state.seq;
      if (!stillLagging || (Date.now() - startedAt) >= MAX_POLL_MS) return;
      const delay = POLL_DELAYS_MS[Math.min(step, POLL_DELAYS_MS.length - 1)];
      diag.pollDelaysSeen.push(delay);
      step += 1;
      state.pollTimer = setTimeout(async () => {
        try {
          const res = await fetch(`./latest.json?t=${Date.now()}`, { cache: 'no-store' });
          if (res.ok) {
            const latest = await res.json();
            const linkNow = parseBranchHash();
            const wantFast = Boolean(window.__WIKI_FAST_LANE__ || latest.fast_lane || (linkNow && linkNow.epoch === state.epoch && linkNow.seq > state.seq));
            if (Number(latest.epoch || 1) > state.epoch || Number(latest.seq || 1) > state.seq || wantFast) {
              const nextVer = await raceDualLaneUpdate(latest);
              if (nextVer && (nextVer.epoch > state.epoch || nextVer.seq > state.seq)) {
                await idbPut({ id: 'last_good', version_id: nextVer.versionId, epoch: nextVer.epoch, seq: nextVer.seq, manifest: nextVer.manifest, core: nextVer.core });
                applySilentUpdate(nextVer);
              }
            }
          }
        } catch (_e) { /* stay calm and keep backoff schedule */ }
        scheduleSyncBackoffStep(step, startedAt);
      }, delay);
    };
    const scheduleSyncBackoffStep = (nextStep, t0) => {
      const link = parseBranchHash();
      if (!state.dekKey || !link || link.epoch !== state.epoch || link.seq <= state.seq) return;
      if ((Date.now() - t0) >= MAX_POLL_MS) return;
      step = nextStep;
      tick();
    };
    tick();
  }

  async function bootstrapData(fromUnlock) {
    const cachedGood = await idbGet('last_good');
    const maxRec = await idbGet('max_epoch_seen');
    if (maxRec && maxRec.epoch) state.maxEpochSeen = Math.max(1, Number(maxRec.epoch));

    let latest = null;
    try {
      const res = await fetch(`./latest.json?t=${Date.now()}`, { cache: 'no-store' });
      if (res.ok) latest = await res.json();
    } catch (_e) { /* handled below */ }

    if (!fromUnlock && cachedGood && cachedGood.core && cachedGood.manifest) {
      state.versionId = cachedGood.version_id;
      state.epoch = Math.max(1, Number(cachedGood.epoch || cachedGood.manifest.epoch || 1));
      state.seq = Math.max(1, Number(cachedGood.seq || cachedGood.manifest.seq || 1));
      state.manifest = cachedGood.manifest;
      state.core = cachedGood.core;
      renderShell();
      if (latest && (latest.version_id !== cachedGood.version_id || Number(latest.epoch || 1) !== state.epoch || Number(latest.seq || 1) > state.seq || window.__WIKI_FAST_LANE__)) {
        try {
          const nextVer = await raceDualLaneUpdate(latest);
          if (nextVer && nextVer.versionId !== state.versionId) {
            await idbPut({ id: 'last_good', version_id: nextVer.versionId, epoch: nextVer.epoch, seq: nextVer.seq, manifest: nextVer.manifest, core: nextVer.core });
            applySilentUpdate(nextVer);
          }
        } catch (syncErr) {
          diag.fallbackMode = true;
          updateSyncStatusUI();
          if (syncErr && syncErr.isLowEpoch) {
            showBanner('检测到过旧分支快照，已拦截并保持当前最新时间线');
          } else {
            showBanner('新版同步中（已保持上一完整版本，非口令错误）');
          }
        }
      }
      scheduleSyncBackoff();
      return;
    }

    try {
      if (!latest) {
        const err = new Error('latest.json unavailable');
        err.isSyncError = true;
        throw err;
      }
      const loaded = await raceDualLaneUpdate(latest);
      state.versionId = loaded.versionId;
      state.epoch = loaded.epoch;
      state.seq = loaded.seq;
      state.manifest = loaded.manifest;
      state.core = loaded.core;
      diag.fallbackMode = false;
      await idbPut({ id: 'last_good', version_id: loaded.versionId, epoch: loaded.epoch, seq: loaded.seq, manifest: loaded.manifest, core: loaded.core });
      hideBanner();
      renderShell();
      scheduleSyncBackoff();
    } catch (err) {
      if (cachedGood && cachedGood.core && cachedGood.manifest) {
        diag.fallbackMode = true;
        state.versionId = cachedGood.version_id;
        state.epoch = Math.max(1, Number(cachedGood.epoch || cachedGood.manifest.epoch || 1));
        state.seq = Math.max(1, Number(cachedGood.seq || cachedGood.manifest.seq || 1));
        state.manifest = cachedGood.manifest;
        state.core = cachedGood.core;
        renderShell();
        showBanner(err && err.isLowEpoch ? '检测到过旧分支快照，已拦截并保持当前最新时间线' : '新版同步中（已回退至上一完整快照）');
      } else {
        throw err;
      }
    }
  }

  // --- Wire Events & Startup ---
  $('sheet-backdrop').onclick = () => closeAllSheets(false);

  $('unlock-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const errEl = $('unlock-err');
    errEl.style.color = '';
    errEl.classList.add('hidden');
    const pass = $('pass-inp').value.trim();
    if (!pass) return;
    $('unlock-btn').disabled = true;
    $('unlock-btn').textContent = '验证解密中...';
    try {
      await unlockWithPassphrase(pass);
      $('pass-inp').value = '';
      await bootstrapData(true);
    } catch (e) {
      errEl.textContent = e && e.message === 'WRONG_PASSPHRASE'
        ? '口令错误（校验未通过，未请求分片）'
        : `同步暂未就绪：${e && e.message ? e.message : e}`;
      errEl.classList.remove('hidden');
    } finally {
      $('unlock-btn').disabled = false;
      $('unlock-btn').textContent = '解锁手账';
    }
  };

  $('btn-wiki-dir').onclick = renderWikiDirDrawer;
  $('btn-theme').onclick = () => {
    const cur = document.documentElement.dataset.theme;
    const isDark = cur === 'dark' || (!cur && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = isDark ? 'light' : 'dark';
  };
  $('btn-lock').onclick = async () => {
    stopSyncPoller();
    closeAllSheets(false);
    closeLightbox();
    for (const rec of thumbLRU.values()) {
      for (const img of rec.els) img.removeAttribute('src');
      revokeUrl(rec.url);
    }
    thumbLRU.clear();
    syncDiagUrls();
    state.dekKey = null;
    state.dekHkdfKey = null;
    state.epochKeys.clear();
    state.core = null;
    state.manifest = null;
    state.searchItems = null;
    state.searchPromise = null;
    state.buckets.clear();
    await idbDel('active_key');
    $('shell-view').classList.add('hidden');
    $('unlock-view').classList.remove('hidden');
  };

  $('search-inp').onfocus = () => { ensureSearchIndex().catch(() => {}); };
  $('search-inp').oninput = (ev) => { runSearch(ev.target.value, false).catch(() => {}); };
  $('lb-close').onclick = closeLightbox;
  $('lb-prev').onclick = () => openLightbox(state.lbIndex - 1);
  $('lb-next').onclick = () => openLightbox(state.lbIndex + 1);

  window.addEventListener('hashchange', () => {
    if (state.core) {
      updateSyncStatusUI();
      scheduleSyncBackoff();
    }
  });

  (async () => {
    if ('serviceWorker' in navigator) {
      try {
        const hadCtrl = Boolean(navigator.serviceWorker.controller);
        let swReloading = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (hadCtrl && !swReloading) {
            swReloading = true;
            window.location.reload();
          }
        });
        const reg = await navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' });
        diag.swScope = reg && reg.scope ? reg.scope : './';
        if (reg && typeof reg.update === 'function') reg.update().catch(() => {});
      } catch (_e) { /* optional in http test fallback */ }
    }
    try {
      const keyEnv = await loadKeyEnv();
      state.keyEnc = keyEnv;
      const stored = await idbGet('active_key');
      if (stored && stored.dekKey && stored.dekHkdfKey && stored.key_ver === keyEnv.key_ver && stored.book_id === keyEnv.book_id) {
        state.dekKey = stored.dekKey;
        state.dekHkdfKey = stored.dekHkdfKey;
        await bootstrapData(false);
      } else if (stored && stored.dekKey && !stored.dekHkdfKey) {
        await idbDel('active_key');
        const errEl = $('unlock-err');
        if (errEl) {
          errEl.style.color = 'var(--accent)';
          errEl.textContent = '已升级至新版安全加密，请重新输入一次原口令完成无缝迁移';
          errEl.classList.remove('hidden');
        }
      }
    } catch (_e) {
      /* Wait for passphrase unlock */
    }
  })();
})();
