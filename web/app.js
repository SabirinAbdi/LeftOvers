(() => {
  'use strict';
  const $ = (selector) => document.querySelector(selector);
  const libraryView = $('#libraryView');
  const gameView = $('#gameView');
  const cardStack = $('#cardStack');
  const collectionStage = $('.collection-stage');
  const waiterHand = $('#waiterHand');
  const addButton = $('#addButton');
  const coverButton = $('#coverButton');
  const romInput = $('#romInput');
  const coverInput = $('#coverInput');
  const curtain = $('#curtain');
  const toast = $('#toast');
  const status = $('#libraryStatus');
  const canvas = $('#screen');
  const pixelsContext = canvas.getContext('2d', { alpha: false });
  pixelsContext.imageSmoothingEnabled = false;

  let db;
  const volatileGames = new Map();
  let games = [];
  let selected = 0;
  let mode = 'library';
  let transitionBusy = false;
  let emulatorModule = null;
  let webEmulator = null;
  let activeGame = null;
  let loopHandle = 0;
  let lastFrameAt = 0;
  let audioContext = null;
  let audioNextTime = 0;
  let saveTimer = 0;
  let toastTimer = 0;
  const coverUrls = new Map();
  const pressed = new Set();
  const FRAME_MS = 1000 / 59.7275;
  const asset = (name) => window.LEFTOVERS_ASSETS?.[name] || new URL(`assets/${name}`, document.baseURI).href;

  const dbReady = new Promise((resolve) => {
    if (!('indexedDB' in window)) { resolve(null); return; }
    let request;
    try { request = indexedDB.open('LeftOvers-web-library', 1); } catch { resolve(null); return; }
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('games', { keyPath: 'id' });
      store.createIndex('addedAt', 'addedAt');
    };
    request.onsuccess = () => { db = request.result; resolve(db); };
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });

  function dbGetAll() {
    return dbReady.then((database) => {
      if (!database) return [...volatileGames.values()];
      return new Promise((resolve, reject) => {
        const tx = database.transaction('games', 'readonly');
        const request = tx.objectStore('games').getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      });
    });
  }
  function dbPut(game) {
    return dbReady.then((database) => {
      if (!database) { volatileGames.set(game.id, game); return; }
      return new Promise((resolve, reject) => {
        const tx = database.transaction('games', 'readwrite');
        tx.objectStore('games').put(game);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Library write was cancelled'));
      });
    });
  }

  function showToast(message) {
    toast.textContent = message;
    toast.classList.add('show');
    status.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2100);
  }
  function parseRomTitle(bytes, filename) {
    let title = '';
    if (bytes.length >= 0x144) {
      const end = (bytes[0x143] & 0x80) ? 0x143 : 0x144;
      for (let i = 0x134; i < end && bytes[i]; i++) {
        if (bytes[i] >= 32 && bytes[i] < 127) title += String.fromCharCode(bytes[i]);
      }
    }
    const parsed = title.trim() || filename.replace(/\.(gbc?|gba?)$/i, '').replace(/[_-]+/g, ' ').trim() || 'Untitled Game';
    return parsed.replace(/spider[\s-]*man/i, 'Spider Man');
  }
  async function hashRom(bytes) {
    if (globalThis.crypto?.subtle) {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    }
    let hash = 2166136261;
    for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
    return (hash >>> 0).toString(16);
  }
  function knownCover(title) {
    const name = title.toLowerCase();
    if (name.includes('wario')) return 'wario-land-3.jpg';
    if (name.includes('pokemon') || name.includes('pocket monsters')) {
      if (name.includes('blue')) return 'pokemon-blue.jpg';
      if (name.includes('red')) return 'pokemon-red.jpg';
    }
    return '';
  }
  function coverSource(game) {
    if (game.coverBlob instanceof Blob) {
      if (!coverUrls.has(game.id)) coverUrls.set(game.id, URL.createObjectURL(game.coverBlob));
      return coverUrls.get(game.id);
    }
    const file = knownCover(game.title);
    return file ? asset(file) : '';
  }
  function makeCard(game, className = '') {
    const card = document.createElement('article');
    card.className = `game-card ${className}`.trim();
    card.setAttribute('aria-label', `Play ${game.title}`);
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    card.title = `Play ${game.title}`;
    const cover = coverSource(game);
    if (cover) {
      const art = document.createElement('img');
      art.className = 'cover-art';
      art.alt = `${game.title} cover`;
      art.draggable = false;
      art.src = cover;
      card.append(art);
    } else {
      const title = document.createElement('div');
      title.className = 'title-card';
      title.textContent = game.title;
      card.append(title);
    }
    const film = document.createElement('img');
    film.className = 'cover-film';
    film.src = asset('plastic-highlights.png');
    film.alt = '';
    film.draggable = false;
    card.append(film);
  card.addEventListener('click', () => launchSelected());
  card.addEventListener('dblclick', (event) => event.preventDefault());
  return card;
  }
  function syncControls() {
    coverButton.hidden = games.length === 0;
  }
  function persistSelection() {
    const game = games[selected];
    if (!game) return;
    try { localStorage.setItem('leftovers:selected-id', game.id); } catch {}
  }
  function animateIncomingCard(card, direction, offset, duration) {
    const startY = direction > 0 ? offset : -offset;
    return card.animate([
      { transform: `translate(-50%, calc(-50% + ${startY}px)) scale(0.92)`, opacity: 0, filter: 'blur(12px)' },
      { transform: 'translate(-50%, -50%) scale(1)', opacity: 1, filter: 'blur(0px)' }
    ], { duration, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'both' }).finished.catch(() => {});
  }
  function animateOutgoingCard(card, duration) {
    return card.animate([
      { transform: 'translate(-50%, -50%) scale(1)', opacity: 1, filter: 'blur(0px)' },
      { transform: 'translate(-50%, -50%) scale(0.96)', opacity: 0, filter: 'blur(8px)' }
    ], { duration, easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'both' }).finished.catch(() => {});
  }
  function displayCard(direction = 0) {
    cardStack.replaceChildren();
    syncControls();
    if (!games.length) return;
    const current = games[selected];
    if (direction === 0) {
      cardStack.append(makeCard(current));
      return;
    }
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const incomingDuration = reducedMotion ? 1 : 400;
    const outgoingDuration = reducedMotion ? 1 : 250;
    const incomingOffset = 16;
    const outgoingIndex = (selected - direction + games.length) % games.length;
    const outgoing = makeCard(games[outgoingIndex]);
    const incoming = makeCard(current);
    cardStack.append(outgoing, incoming);
    Promise.all([
      animateOutgoingCard(outgoing, outgoingDuration),
      animateIncomingCard(incoming, direction, incomingOffset, incomingDuration)
    ]).then(() => {
      if (cardStack.contains(incoming)) cardStack.replaceChildren(incoming);
    });
  }
  function moveSelection(direction) {
    if (games.length < 2 || transitionBusy || mode !== 'library') return;
    selected = (selected + direction + games.length) % games.length;
    persistSelection();
    displayCard(direction);
  }

  async function loadLibrary() {
    await dbReady;
    games = await dbGetAll();
    games.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
    let lastId = null;
    try { lastId = localStorage.getItem('leftovers:selected-id'); } catch {}
    const found = games.findIndex((game) => game.id === lastId);
    selected = found >= 0 ? found : Math.max(0, games.length - 1);
    displayCard();
  }

  async function addRoms(files) {
    if (!files?.length) return;
    let added = 0;
    for (const file of files) {
      if (!/\.gbc?$/i.test(file.name)) { showToast(`${file.name}: choose a .gb or .gbc ROM`); continue; }
      try {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        if (bytes.length < 0x150) { showToast(`${file.name}: that ROM is too small`); continue; }
        const id = await hashRom(bytes);
        const existing = games.findIndex((game) => game.id === id);
        if (existing >= 0) { selected = existing; continue; }
        const title = parseRomTitle(bytes, file.name);
        const game = { id, title, fileName: file.name, rom: buffer, coverBlob: null, saveRam: null, addedAt: Date.now() + added };
        await dbPut(game);
        games.push(game);
        added++;
      } catch (error) {
        console.error(error);
        showToast('Could not save that ROM in this browser. Check storage space and try again.');
      }
    }
    games.sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
    if (added) selected = games.length - 1;
    persistSelection();
    displayCard(added ? 1 : 0);
    if (added) {
      try { await navigator.storage?.persist?.(); } catch {}
      showToast(added === 1 ? `Added ${games[selected].title}` : `Added ${added} games`);
    }
    romInput.value = '';
  }

  async function chooseCover(file) {
    if (!games.length || !file) return;
    const type = (file.type || '').toLowerCase();
    const extOk = /\.(png|jpe?g)$/i.test(file.name);
    if (!(type === 'image/png' || type === 'image/jpeg' || extOk)) {
      showToast('Choose a PNG or JPG cover image'); coverInput.value = ''; return;
    }
    try {
      const bitmap = await createImageBitmap(file);
      bitmap.close();
      const game = games[selected];
      const old = coverUrls.get(game.id);
      if (old) { URL.revokeObjectURL(old); coverUrls.delete(game.id); }
      const storedType = type === 'image/png' || type === 'image/jpeg' ? type : (/\.png$/i.test(file.name) ? 'image/png' : 'image/jpeg');
      game.coverBlob = file.slice(0, file.size, storedType);
      await dbPut(game);
      displayCard();
      showToast(`Cover saved for ${game.title}`);
    } catch (error) {
      console.error(error);
      showToast('Could not open that image');
    }
    coverInput.value = '';
  }

  function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
  async function reachWithHand() {
    waiterHand.hidden = false;
    collectionStage.classList.remove('hand-reaching');
    void waiterHand.getBoundingClientRect();
    requestAnimationFrame(() => collectionStage.classList.add('hand-reaching'));
    await wait(860);
  }
  function resetHand() {
    collectionStage.classList.remove('hand-reaching');
    waiterHand.hidden = true;
  }
  function closeCurtain() {
    curtain.classList.remove('closed');
  }
  function blackenScreen() {
    curtain.classList.add('closed');
    return wait(430);
  }
  function ensureAudio() {
    if (!audioContext) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) audioContext = new AudioContextClass({ sampleRate: 48000 });
    }
    if (audioContext?.state === 'suspended') audioContext.resume().catch(() => {});
    if (audioContext) audioNextTime = Math.max(audioNextTime, audioContext.currentTime + 0.02);
  }
  async function saveCurrentRam() {
    if (!webEmulator || !activeGame) return;
    try {
      const bytes = webEmulator.saveRam();
      if (bytes?.length) {
        activeGame.saveRam = new Uint8Array(bytes);
        await dbPut(activeGame);
      }
    } catch (error) { console.warn('Could not persist cartridge RAM', error); }
  }
  function playAudio(samples) {
    if (!audioContext || !samples?.length) return;
    const frames = Math.floor(samples.length / 2);
    if (!frames) return;
    const buffer = audioContext.createBuffer(2, frames, 48000);
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    for (let i = 0, j = 0; i < frames; i++, j += 2) {
      left[i] = samples[j] / 32768;
      right[i] = samples[j + 1] / 32768;
    }
    const source = audioContext.createBufferSource();
    source.buffer = buffer;
    source.connect(audioContext.destination);
    const startAt = Math.max(audioContext.currentTime + 0.015, audioNextTime);
    source.start(startAt);
    audioNextTime = startAt + buffer.duration;
  }
  function drawFrame(words) {
    if (!words) return;
    const image = pixelsContext.createImageData(160, 144);
    const dst = image.data;
    for (let i = 0, j = 0; i < words.length; i++, j += 4) {
      const pixel = words[i] >>> 0;
      dst[j] = (pixel >>> 16) & 255;
      dst[j + 1] = (pixel >>> 8) & 255;
      dst[j + 2] = pixel & 255;
      dst[j + 3] = 255;
    }
    pixelsContext.putImageData(image, 0, 0);
  }
  function gameLoop(now) {
    if (mode !== 'playing' || !webEmulator) return;
    if (now - lastFrameAt >= FRAME_MS) {
      lastFrameAt = now;
      try {
        drawFrame(webEmulator.frame());
        playAudio(webEmulator.audio());
      } catch (error) {
        console.error(error);
        showToast('The game stopped unexpectedly');
        returnToCollection();
        return;
      }
    }
    loopHandle = requestAnimationFrame(gameLoop);
  }
  function press(name, down) {
    if (!webEmulator || mode !== 'playing') return;
    webEmulator.button(name, down);
  }
  function releaseAll() {
    for (const name of pressed) press(name, false);
    pressed.clear();
  }

  async function launchSelected() {
    if (!games.length || mode !== 'library' || transitionBusy) return;
    transitionBusy = true;
    const game = games[selected];
    ensureAudio();
    await reachWithHand();
    await blackenScreen();
    try {
      if (!emulatorModule) throw new Error('The WebAssembly emulator did not load. Reload the page and try again.');
      const core = new emulatorModule.BrowserEmulator();
      const bytes = new Uint8Array(game.rom);
      if (!core.loadRom(bytes)) throw new Error(core.error() || 'The emulator could not load this ROM.');
      if (game.saveRam?.length) core.loadSaveRam(new Uint8Array(game.saveRam));
      webEmulator = core;
      activeGame = game;
      $('#gameTitle').textContent = core.title() || game.title;
      libraryView.hidden = true;
      gameView.hidden = false;
      resetHand();
      mode = 'playing';
      lastFrameAt = 0;
      closeCurtain();
      clearInterval(saveTimer);
      saveTimer = setInterval(saveCurrentRam, 5000);
      loopHandle = requestAnimationFrame(gameLoop);
    } catch (error) {
      console.error(error);
      resetHand();
      mode = 'library';
      showToast(error.message || 'Could not start this ROM');
      closeCurtain();
    } finally {
      transitionBusy = false;
    }
  }
  async function returnToCollection() {
    if (mode !== 'playing' || transitionBusy) return;
    transitionBusy = true;
    await blackenScreen();
    mode = 'library';
    cancelAnimationFrame(loopHandle);
    clearInterval(saveTimer);
    releaseAll();
    await saveCurrentRam();
    webEmulator = null;
    activeGame = null;
    gameView.hidden = true;
    libraryView.hidden = false;
    if (audioContext?.state === 'running') audioContext.suspend().catch(() => {});
    closeCurtain();
    transitionBusy = false;
  }

  addButton.addEventListener('click', () => romInput.click());
  coverButton.addEventListener('click', () => { if (games.length) coverInput.click(); });
  romInput.addEventListener('change', (event) => addRoms([...event.target.files]));
  coverInput.addEventListener('change', (event) => chooseCover(event.target.files?.[0]));
  $('#backButton').addEventListener('click', returnToCollection);
  document.addEventListener('keydown', (event) => {
    const key = event.key;
    if (mode === 'library') {
      if (key === 'ArrowUp') { event.preventDefault(); moveSelection(1); }
      else if (key === 'ArrowDown') { event.preventDefault(); moveSelection(-1); }
      else if (key === 'Enter') { event.preventDefault(); launchSelected(); }
      else if (key.toLowerCase() === 'o') { event.preventDefault(); romInput.click(); }
      else if (key.toLowerCase() === 'c' && games.length) { event.preventDefault(); coverInput.click(); }
      return;
    }
    if (key === 'Escape') { event.preventDefault(); returnToCollection(); return; }
    const bindings = { ArrowRight: 'right', ArrowLeft: 'left', ArrowUp: 'up', ArrowDown: 'down', z: 'a', Z: 'a', x: 'b', X: 'b', Backspace: 'select', Enter: 'start' };
    const name = bindings[key];
    if (name) {
      event.preventDefault();
      if (!pressed.has(name)) { pressed.add(name); press(name, true); }
    }
  });
  document.addEventListener('keyup', (event) => {
    const bindings = { ArrowRight: 'right', ArrowLeft: 'left', ArrowUp: 'up', ArrowDown: 'down', z: 'a', Z: 'a', x: 'b', X: 'b', Backspace: 'select', Enter: 'start' };
    const name = bindings[event.key];
    if (name && pressed.has(name)) { pressed.delete(name); press(name, false); }
  });
  window.addEventListener('blur', releaseAll);
  document.querySelectorAll('[data-button]').forEach((button) => {
    const name = button.dataset.button;
    const down = (event) => { event.preventDefault(); button.setPointerCapture?.(event.pointerId); if (!pressed.has(name)) { pressed.add(name); press(name, true); } };
    const up = (event) => { event.preventDefault(); if (pressed.has(name)) { pressed.delete(name); press(name, false); } };
    button.addEventListener('pointerdown', down);
    button.addEventListener('pointerup', up);
    button.addEventListener('pointercancel', up);
    button.addEventListener('lostpointercapture', up);
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveCurrentRam(); });
  window.addEventListener('pagehide', () => { saveCurrentRam(); });

  (async () => {
    try {
      const moduleOptions = window.LEFTOVERS_ASMJS ? {} : (window.LEFTOVERS_WASM_INLINE ? { wasmBinary: Uint8Array.from(atob(window.LEFTOVERS_WASM_INLINE.split(',')[1]), (char) => char.charCodeAt(0)) } : {});
      emulatorModule = await window.LeftOversModule(moduleOptions);
    } catch (error) {
      console.error('WASM startup failed', error);
      const reason = error && (error.message || String(error));
      $('#bootError').textContent = `The browser emulator could not start: ${reason || 'unknown startup error'}`;
      $('#bootError').hidden = false;
    }
    try {
      await loadLibrary();
    } catch (error) {
      console.error('Library storage failed', error);
      showToast('This browser could not open its local game library');
    }
    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      navigator.serviceWorker.register('service-worker.js').catch((error) => console.warn('Offline install not available', error));
    }
  })();
})();
