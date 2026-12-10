/*
 * Sinewave web player.
 *
 * Runs in any modern browser (a Chrome kiosk tab today, an Electron or Android WebView shell later).
 * Flow: get a pairing code -> wait for an admin to claim it -> receive a device token ->
 * fetch the content manifest -> cache its files -> loop through the playlist.
 * A WebSocket delivers instant "content changed" pushes; polling covers the gaps.
 *
 * A wrapper can set window.SINEWAVE_CONFIG = { serverUrl, storage } before this script loads
 * to point the player at a server and swap in native storage.
 */
(() => {
  'use strict';

  const PLAYER_VERSION = window.SINEWAVE_VERSION || 'dev'; // from version.js
  const MEDIA_CACHE = 'sinewave-media-v1';
  const POLL_CONNECTED_MS = 5 * 60_000; // safety net while the socket is up
  const POLL_DISCONNECTED_MS = 30_000; // fallback while the socket is down
  const PAIR_POLL_MS = 3_000;
  const UPDATE_KEY = 'sinewave.updateReload';
  const UPDATE_RETRY_MS = 60 * 60_000; // after a reload that didn't bring the new version, wait this long

  const cfg = window.SINEWAVE_CONFIG || {};
  const params = new URLSearchParams(location.search);
  const serverUrl = (cfg.serverUrl || new URL('..', location.href).href).replace(/\/+$/, '');
  const storage = cfg.storage || window.localStorage;
  const debugEnabled = params.has('debug');
  const canCache = 'caches' in window && window.isSecureContext;

  const $ = (id) => document.getElementById(id);
  const layers = [$('layer-a'), $('layer-b')];

  const state = {
    token: storage.getItem('sinewave.token'),
    manifest: null,
    ws: null,
    wsConnected: false,
    reconnectDelay: 1000,
    pollTimer: null,
    playToken: 0, // bumps to cancel the current playback loop
    index: -1,
    activeLayer: 0,
    onScreen: null, // { key, el } for the item currently showing
    nowPlaying: null,
    nowPlayingMediaId: null,
    lastSync: null,
    lastError: null,
    online: navigator.onLine,
  };

  // ---------- helpers ----------

  const api = (path) => `${serverUrl}${path}`;
  const absolute = (url) => new URL(url, serverUrl + '/').href;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function log(...args) {
    console.log('[player]', ...args);
  }

  function renderDebug() {
    if (!debugEnabled) return;
    const el = $('debug');
    el.hidden = false;
    el.textContent = [
      `player ${PLAYER_VERSION}  server ${serverUrl}`,
      `socket ${state.wsConnected ? 'connected' : 'down'}  network ${state.online ? 'online' : 'offline'}  cache ${canCache ? 'on' : 'off'}`,
      `manifest ${state.manifest?.version || '-'}  synced ${state.lastSync ? state.lastSync.toLocaleTimeString() : '-'}`,
      `playing ${state.nowPlaying || '-'}`,
      state.lastError ? `error ${state.lastError}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  /** The small version label in the corner. On unless the dashboard turned it off. */
  function renderVersion() {
    const el = $('version');
    el.textContent = `v${PLAYER_VERSION}`;
    el.hidden = state.manifest?.display?.showVersion === false;
  }

  function show(panel) {
    $('pairing').hidden = panel !== 'pairing';
    $('idle').hidden = panel !== 'idle';
  }

  // ---------- pairing ----------

  async function pair() {
    stopPlayback();
    show('pairing');
    $('pair-server').textContent = serverUrl;
    for (;;) {
      let request;
      try {
        const res = await fetch(api('/api/player/pairing'), { method: 'POST' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        request = await res.json();
        $('pair-code').textContent = request.code;
        $('pair-error').hidden = true;
      } catch (err) {
        $('pair-error').textContent = `Can't reach the server (${err.message}). Retrying…`;
        $('pair-error').hidden = false;
        await sleep(5000);
        continue;
      }

      for (;;) {
        await sleep(PAIR_POLL_MS);
        let status;
        try {
          const res = await fetch(api(`/api/player/pairing/${request.pairingId}`), {
            headers: { 'X-Pairing-Secret': request.secret },
          });
          if (res.status === 404) break; // request vanished; get a fresh code
          status = await res.json();
          $('pair-error').hidden = true;
        } catch (err) {
          $('pair-error').textContent = `Lost connection to the server. Retrying…`;
          $('pair-error').hidden = false;
          continue;
        }
        if (status.status === 'paired') {
          state.token = status.token;
          storage.setItem('sinewave.token', status.token);
          log('paired as screen', status.screenId);
          return;
        }
        if (status.status !== 'pending') break; // expired or claimed elsewhere
      }
    }
  }

  function unpair() {
    log('device token rejected, returning to pairing');
    storage.removeItem('sinewave.token');
    storage.removeItem('sinewave.manifest');
    state.token = null;
    state.manifest = null;
    renderVersion();
    if (state.ws) {
      state.ws.onclose = null;
      state.ws.close();
    }
    clearTimeout(state.pollTimer);
    if (canCache) caches.delete(MEDIA_CACHE).catch(() => {});
    pair().then(run);
  }

  // ---------- updates ----------

  /**
   * When the server runs a different version than this page, reload so the screen picks up the
   * new player (the service worker fetches fresh files while online). If a reload didn't bring
   * the new version, for instance because a cache kept serving the old files, don't try again
   * for an hour instead of reloading in a loop. Returns true when it reloads.
   */
  function reloadIfOutdated(serverVersion) {
    if (typeof serverVersion !== 'string' || !serverVersion) return false;
    if (serverVersion === PLAYER_VERSION) {
      storage.removeItem(UPDATE_KEY);
      return false;
    }
    try {
      const last = JSON.parse(storage.getItem(UPDATE_KEY) || 'null');
      if (last?.version === serverVersion && Date.now() - last.at < UPDATE_RETRY_MS) return false;
    } catch {
      // A damaged record is the same as none.
    }
    storage.setItem(UPDATE_KEY, JSON.stringify({ version: serverVersion, at: Date.now() }));
    log(`server is ${serverVersion}, player is ${PLAYER_VERSION}: reloading`);
    location.reload();
    return true;
  }

  // ---------- sync ----------

  async function sync() {
    clearTimeout(state.pollTimer);
    try {
      const headers = { Authorization: `Bearer ${state.token}` };
      if (state.manifest) headers['If-None-Match'] = `"${state.manifest.version}"`;
      const res = await fetch(api('/api/player/manifest'), { headers, cache: 'no-store' });
      if (res.status === 401) return unpair();
      state.lastSync = new Date();
      state.lastError = null;
      if (res.status === 304) return;
      if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
      const manifest = await res.json();
      if (reloadIfOutdated(manifest.appVersion)) return;
      if (manifest.version !== state.manifest?.version) {
        log('new manifest', manifest.version);
        await cacheMedia(manifest);
        applyManifest(manifest);
      }
    } catch (err) {
      state.lastError = err.message;
      log('sync failed', err.message);
    } finally {
      renderDebug();
      if (state.token) {
        state.pollTimer = setTimeout(sync, state.wsConnected ? POLL_CONNECTED_MS : POLL_DISCONNECTED_MS);
      }
    }
  }

  /** Download every file in the manifest into Cache Storage, then drop files no longer used. */
  async function cacheMedia(manifest) {
    if (!canCache) return;
    const cache = await caches.open(MEDIA_CACHE);
    const wanted = new Set();
    for (const item of manifest.playlist?.items || []) {
      if (item.cacheable) wanted.add(absolute(item.url));
      // Extra files an item needs, such as the pictures a slide uses.
      for (const asset of item.assets || []) wanted.add(absolute(asset));
    }
    for (const url of wanted) {
      if (await cache.match(url)) continue;
      try {
        // Fetch directly so a partial download never lands in the cache.
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await cache.put(url, res);
        log('cached', url);
      } catch (err) {
        log('could not cache', url, err.message); // it will stream from the network instead
      }
    }
    for (const req of await cache.keys()) {
      if (!wanted.has(req.url)) await cache.delete(req);
    }
  }

  function applyManifest(manifest) {
    const previous = state.manifest;
    state.manifest = manifest;
    storage.setItem('sinewave.manifest', JSON.stringify(manifest));
    renderVersion();
    const items = manifest.playlist?.items || [];
    const prevItems = previous?.playlist?.items || [];
    const current = prevItems[state.index];
    // An edited slide is shown again straight away.
    const sameLook = (a, b) => JSON.stringify(a.slide) === JSON.stringify(b.slide);
    const currentStillThere = current && items.some((i) => i.id === current.id && i.url === current.url && sameLook(i, current));
    if (!currentStillThere || previous?.playlist?.id !== manifest.playlist?.id) {
      // What's on screen was removed or the playlist was swapped: switch right away.
      startPlayback();
    } else {
      // Otherwise let the current item finish and continue in the new order.
      state.index = items.findIndex((i) => i.id === current.id);
    }
    reportStatus();
  }

  // ---------- socket ----------

  function connect() {
    const wsUrl = api(`/ws/player?token=${encodeURIComponent(state.token)}`).replace(/^http/, 'ws');
    const ws = new WebSocket(wsUrl);
    state.ws = ws;
    ws.onopen = () => {
      state.wsConnected = true;
      state.reconnectDelay = 1000;
      log('socket connected');
      reportStatus();
      sync(); // catch anything missed while disconnected
    };
    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'hello') reloadIfOutdated(msg.version);
      else if (msg.type === 'content-changed') sync();
      else if (msg.type === 'reload') location.reload();
      else if (msg.type === 'unpaired') unpair();
    };
    ws.onclose = (event) => {
      state.wsConnected = false;
      renderDebug();
      if (event.code === 4001) return unpair();
      // Back off up to a minute so a server restart doesn't get hammered by every screen.
      const delay = Math.min(state.reconnectDelay, 60_000) * (0.75 + Math.random() * 0.5);
      state.reconnectDelay *= 2;
      log(`socket closed (${event.code}), retrying in ${Math.round(delay / 1000)}s`);
      clearTimeout(state.pollTimer);
      state.pollTimer = setTimeout(sync, POLL_DISCONNECTED_MS);
      setTimeout(() => state.token && connect(), delay);
    };
  }

  function reportStatus() {
    renderDebug();
    if (state.ws?.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'status', nowPlaying: state.nowPlaying, nowPlayingMediaId: state.nowPlayingMediaId, playerVersion: PLAYER_VERSION }));
    }
  }

  // ---------- playback ----------

  function stopPlayback() {
    state.playToken++;
    clearOnScreen();
    for (const layer of layers) {
      layer.classList.remove('visible');
      layer.replaceChildren();
    }
  }

  function startPlayback() {
    const token = ++state.playToken;
    state.index = -1;
    playLoop(token);
  }

  async function playLoop(token) {
    while (token === state.playToken) {
      const items = state.manifest?.playlist?.items || [];
      if (!items.length) {
        showIdle();
        return;
      }
      show(null);
      state.index = (state.index + 1) % items.length;
      const item = items[state.index];
      state.nowPlaying = item.name;
      state.nowPlayingMediaId = item.mediaId;
      reportStatus();
      try {
        await playItem(item, token);
      } catch (err) {
        log('could not play', item.name, err.message);
        state.lastError = `${item.name}: ${err.message}`;
        renderDebug();
        await sleep(items.length === 1 ? 5000 : 500); // don't spin on a broken item
      }
    }
  }

  function showIdle() {
    clearOnScreen();
    for (const layer of layers) layer.classList.remove('visible');
    state.nowPlaying = null;
    state.nowPlayingMediaId = null;
    $('idle-name').textContent = state.manifest?.screen?.name || '';
    $('idle-message').textContent = state.manifest?.playlist
      ? 'The assigned playlist is empty.'
      : 'No content has been assigned to this screen yet.';
    show('idle');
    reportStatus();
  }

  /**
   * What makes an item look different on screen. When the next item has the same key as the one
   * already showing (a playlist with a single item), it stays up instead of being drawn again.
   */
  const itemKey = (item) => JSON.stringify([item.id, item.url, item.checksum]);

  /** Forget the item on screen. */
  function clearOnScreen() {
    state.onScreen = null;
  }

  /** Wait for the item's time on screen: its duration, the end of a video, or 10s by default. */
  function waitOnScreen(item, ended) {
    const waits = [];
    if (item.durationSeconds) waits.push(sleep(item.durationSeconds * 1000));
    if (ended) waits.push(ended);
    if (!waits.length) waits.push(sleep(10_000));
    return Promise.race(waits);
  }

  /**
   * Keep the item already on screen for another turn without reloading it, so a playlist with one
   * item never blinks. Images, slides and web pages simply stay; a video plays again from the
   * start. Returns false if it can't be kept.
   */
  async function holdItem(item) {
    const current = state.onScreen;
    const layer = layers[state.activeLayer];
    if (!current || current.key !== itemKey(item) || !layer.classList.contains('visible') || !layer.contains(current.el)) {
      return false;
    }
    let ended;
    if (item.kind === 'video') {
      const video = current.el;
      ended = new Promise((resolve) => {
        video.onended = resolve;
        video.onerror = resolve;
      });
      video.currentTime = 0;
      await video.play();
    }
    await waitOnScreen(item, ended);
    return true;
  }

  /** Put an element on the hidden layer, wait until it can render, then cross-fade to it. */
  async function playItem(item, token) {
    if (await holdItem(item)) return;
    const next = layers[1 - state.activeLayer];
    const prev = layers[state.activeLayer];
    next.replaceChildren();
    const src = item.kind === 'web' ? item.url : item.url ? absolute(item.url) : null;
    let el;
    let ended;

    if (item.kind === 'image') {
      el = new Image();
      el.decoding = 'async';
      el.src = src;
      next.append(el);
      await el.decode();
    } else if (item.kind === 'video') {
      el = document.createElement('video');
      Object.assign(el, { muted: true, playsInline: true, autoplay: false, preload: 'auto', src });
      el.setAttribute('muted', '');
      next.append(el);
      await new Promise((resolve, reject) => {
        el.oncanplay = resolve;
        el.onerror = () => reject(new Error(el.error?.message || 'video failed to load'));
      });
      ended = new Promise((resolve) => {
        el.onended = resolve;
        el.onerror = resolve;
      });
      await el.play();
    } else if (item.kind === 'web') {
      el = document.createElement('iframe');
      el.src = src;
      el.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
      // Send our origin (never the full URL): many embeds (maps, video players) refuse to load without a referrer.
      el.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      next.append(el);
      await Promise.race([new Promise((r) => (el.onload = r)), sleep(8000)]);
    } else if (item.kind === 'slide') {
      el = slideElement(item);
      next.append(el);
      // Wait for any pictures (from the offline cache when there is one), but never for long.
      await Promise.all([...el.querySelectorAll('img')].map((img) => loadImage(img.src, 4000)));
    } else {
      throw new Error(`unknown kind ${item.kind}`);
    }

    if (token !== state.playToken) return;
    clearOnScreen();
    state.onScreen = { key: itemKey(item), el };
    next.classList.add('visible');
    prev.classList.remove('visible');
    state.activeLayer = 1 - state.activeLayer;
    // Clear the old layer once the fade is done so a finished video stops decoding.
    setTimeout(() => {
      if (!prev.classList.contains('visible')) prev.replaceChildren();
    }, 700);

    await waitOnScreen(item, ended);
  }

  // ---------- slides ----------

  /** Draw a slide made in the dashboard. slides.js builds it from the template and text. */
  function slideElement(item) {
    const slide = { ...item.slide };
    if (slide.imageUrl) slide.imageUrl = absolute(slide.imageUrl);
    if (slide.backgroundUrl) slide.backgroundUrl = absolute(slide.backgroundUrl);
    const wrap = document.createElement('div');
    wrap.innerHTML = window.SinewaveSlides.toHTML(slide); // all text is escaped by toHTML
    return wrap.firstElementChild;
  }

  // ---------- helpers ----------

  /** Load an image, resolving either way within `ms` so a slow or missing picture never stalls the loop. */
  function loadImage(src, ms = 4000) {
    return new Promise((resolve) => {
      if (!src) return resolve(null);
      const img = new Image();
      img.decoding = 'async';
      const done = (ok) => resolve(ok ? img : null);
      img.onload = () => img.decode().then(() => done(true), () => done(true));
      img.onerror = () => done(false);
      setTimeout(() => done(img.complete && img.naturalWidth > 0), ms);
      img.src = src;
    });
  }

  // ---------- boot ----------

  async function run() {
    // Start straight away from the last manifest we saw, so a reboot with no network still shows content.
    const saved = storage.getItem('sinewave.manifest');
    if (saved && !state.manifest) {
      try {
        state.manifest = JSON.parse(saved);
        renderVersion();
        startPlayback();
      } catch {
        storage.removeItem('sinewave.manifest');
      }
    }
    connect();
    sync();
  }

  async function boot() {
    if ('serviceWorker' in navigator && window.isSecureContext && !cfg.disableServiceWorker) {
      navigator.serviceWorker.register('sw.js').catch((err) => log('service worker failed', err.message));
    } else {
      log('offline caching unavailable: needs HTTPS or localhost');
    }
    window.addEventListener('online', () => {
      state.online = true;
      sync();
    });
    window.addEventListener('offline', () => {
      state.online = false;
      renderDebug();
    });
    renderDebug();
    renderVersion();
    if (!state.token) await pair();
    run();
  }

  // Exposed for debugging and for wrappers.
  window.sinewavePlayer = { state, sync, unpair, version: PLAYER_VERSION };
  boot();
})();
