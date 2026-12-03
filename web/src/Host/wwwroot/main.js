import './gamepads.js'; // must run before the engine loads: makes Bluetooth/odd controllers safe
import { joycon, connectJoyCon, disconnectJoyCon } from './joycon2.js';

const GAME_ROOT = ''; // FNA's TitleContainer resolves Content/ against the app base directory (/)
const SAVE_DIR = '/save';
const CACHE_DB = 'towerfall-web-files';

const $ = (id) => document.getElementById(id);

// ---------- Status UI ----------
function status(msg, isError = false) {
  $('status').textContent = msg;
  $('status').className = isError ? 'error' : '';
}
function step(name, state, detail = '') {
  const li = document.querySelector(`#steps li[data-step="${name}"]`);
  if (!li) return;
  li.className = state; // pending | active | done | failed
  li.querySelector('.detail').textContent = detail;
}
function progress(fraction) {
  const p = $('progress');
  if (fraction == null) { p.hidden = true; return; }
  p.hidden = false; p.value = fraction;
}
function fail(stepName, message, details = '') {
  console.error(message, details);
  if (stepName) step(stepName, 'failed');
  progress(null);
  $('game').hidden = true; $('setup').hidden = false;
  status(message, true);
  const e = $('error');
  e.hidden = !details; e.textContent = details;
  setPickerEnabled(true);
}
function setPickerEnabled(on) {
  $('pick').disabled = !on;
  $('pick-label').classList.toggle('disabled', !on);
  $('cached').disabled = !on;
}
const mb = (n) => (n / 1048576).toFixed(n > 10485760 ? 0 : 1) + ' MB';

// ---------- 1. Browser check ----------
step('env', 'active');
const problems = [];
if (location.protocol === 'file:') problems.push('Opened from disk (file://) — serve it from a web address.');
if (typeof WebAssembly !== 'object') problems.push('WebAssembly is not supported.');
const gl = document.createElement('canvas').getContext('webgl2');
if (!gl) problems.push('WebGL 2 is not available (try another browser, or enable hardware acceleration).');
if (!('indexedDB' in window)) problems.push('IndexedDB is unavailable, so saves will not be kept.');
const fatal = problems.filter((p) => !p.startsWith('IndexedDB'));
if (fatal.length) {
  fail('env', 'This browser can\'t run the game.', problems.join('\n'));
  window.__tfHandled = true; throw new Error('environment check failed');
}
step('env', 'done', problems.length ? problems.join(' ') : 'WebGL 2 and WebAssembly OK');

// ---------- 2. Engine (.NET runtime + FNA) ----------
step('engine', 'active', 'starting download…');
status('Downloading the game engine (about 24 MB, once)…');
let dotnet;
try {
  ({ dotnet } = await import('./_framework/dotnet.js'));
} catch (e) {
  fail('engine', 'Could not load the game engine files.',
    `${e}\n\nIf you uploaded this site yourself, make sure the whole folder was uploaded, including _framework/.\n` +
    'On GitHub Pages, the repository needs an empty .nojekyll file, or folders starting with "_" are dropped.');
  window.__tfHandled = true; throw e;
}

const canvas = $('canvas');
let runtime;
try {
  runtime = await dotnet
    .withModuleConfig({
      canvas,
      onDownloadResourceProgress: (loaded, total) => {
        if (!total) return;
        progress(loaded / total);
        step('engine', 'active', `${loaded} / ${total} files`);
      },
    })
    .withApplicationArgumentsFromQuery()
    .create();
} catch (e) {
  fail('engine', 'The game engine failed to start.', String(e && (e.stack || e)));
  window.__tfHandled = true; throw e;
}
const { setModuleImports, getAssemblyExports, getConfig, Module } = runtime;
const FS = Module.FS;
setModuleImports('main.js', { onMessageBox: (text) => alert(text) });
const exports = (await getAssemblyExports(getConfig().mainAssemblyName)).TowerFallWeb.Program;
await runtime.runMain(getConfig().mainAssemblyName, []);
window.__tfEngineStarted = true;
progress(null);

// ---------- Storage when embedded in another site ----------
// In a frame on a different site, browsers give this page separate ("partitioned") storage, or none
// at all (third-party cookies off, incognito, Safari, Brave). With the Storage Access API the player
// can let it use its normal storage, the same as when the game is opened directly. Once allowed,
// the browser remembers, and this runs without a click on later visits.
const inThirdPartyFrame = (() => {
  if (window.top === window.self) return false;
  try { return window.top.location.origin !== location.origin; } catch { return true; }
})();
let idb = null;
try { idb = window.indexedDB || null; } catch { idb = null; } // can throw when storage is blocked
let storageAccess = 'n/a';      // n/a | granted | prompt | unsupported
if (inThirdPartyFrame) {
  storageAccess = document.requestStorageAccess ? 'prompt' : 'unsupported';
  if (document.requestStorageAccess) {
    let state = null;
    try { state = (await navigator.permissions.query({ name: 'storage-access' })).state; } catch { /* unknown */ }
    let has = false;
    try { has = await document.hasStorageAccess(); } catch { /* ignore */ }
    if (state === 'granted' || has) {
      try {
        // Chrome: a handle to the unpartitioned IndexedDB. Firefox ignores the argument and simply
        // unpartitions the page's storage.
        const handle = await document.requestStorageAccess({ indexedDB: true });
        if (handle && handle.indexedDB) idb = handle.indexedDB;
        else { try { idb = window.indexedDB; } catch { /* still blocked */ } }
        storageAccess = 'granted';
      } catch (e) { console.warn('storage access not available without a click', e); }
    }
  }
}
async function idbUsable(factory) {
  if (!factory) return false;
  try {
    await new Promise((res, rej) => {
      const r = factory.open('tf-probe');
      r.onsuccess = () => { r.result.close(); res(); };
      r.onerror = () => rej(r.error);
      r.onblocked = () => res();
    });
    return true;
  } catch { return false; }
}
const storageWorks = await idbUsable(idb);
if (!storageWorks) idb = null;

// ---------- Host-page storage (tf-storage-relay.js) ----------
// Inside a frame, the page around the game (the site in the address bar) has normal storage that
// browsers don't block. If that page runs tf-storage-relay.js, keep game files and saves there.
async function findRelay() {
  if (window.top === window.self) return null;
  const targets = [];
  try { targets.push(window.top); } catch { /* ignore */ }
  for (let w = window.parent; w && !targets.includes(w); w = w.parent) { targets.push(w); if (w === window.top) break; }
  const id = Math.random().toString(36).slice(2);
  const replies = new Map();
  const onMsg = (ev) => {
    const m = ev.data;
    if (m && m.tfStorage === 1 && m.id === id && m.result && m.result.pong) replies.set(ev.source, ev.origin);
  };
  addEventListener('message', onMsg);
  for (const t of targets) { try { t.postMessage({ tfStorage: 1, id, op: 'ping' }, '*'); } catch { /* ignore */ } }
  await new Promise((r) => setTimeout(r, 1000));
  removeEventListener('message', onMsg);
  for (const t of targets) if (replies.has(t)) return { win: t, origin: replies.get(t) }; // the top page first
  return null;
}
const relay = await findRelay();
function relayCall(op, data, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2);
    const onMsg = (ev) => {
      const m = ev.data;
      if (ev.source !== relay.win || !m || m.tfStorage !== 1 || m.id !== id) return;
      removeEventListener('message', onMsg); clearTimeout(timer);
      if (m.error) reject(new Error(m.error)); else resolve(m.result);
    };
    const timer = setTimeout(() => { removeEventListener('message', onMsg); reject(new Error('the page around the game stopped answering')); }, timeoutMs);
    addEventListener('message', onMsg);
    relay.win.postMessage({ tfStorage: 1, id, op, data }, relay.origin);
  });
}
const storageMode = relay ? 'host' : (idb ? 'local' : 'none');
console.log('Storage:', storageMode);

function mkdirp(path) {
  let cur = '';
  for (const part of path.split('/').filter(Boolean)) {
    cur += '/' + part;
    try { FS.mkdir(cur); } catch { /* exists */ }
  }
}

// Persisted saves.
let savesOk = storageMode !== 'none';
let persistSaves = () => {};
if (storageMode === 'host') {
  // The save folder lives in memory; copy it to the host page whenever it changes.
  const listSaves = (dir = SAVE_DIR, out = []) => {
    for (const name of FS.readdir(dir)) {
      if (name === '.' || name === '..') continue;
      const path = `${dir}/${name}`;
      const st = FS.stat(path);
      if (FS.isDir(st.mode)) listSaves(path, out);
      else out.push({ rel: path.slice(SAVE_DIR.length + 1), path, sig: `${st.size}:${+st.mtime}` });
    }
    return out;
  };
  let lastSig = '', sending = false;
  try {
    mkdirp(SAVE_DIR);
    for (const [rel, data] of await relayCall('getSaves', null, 30000)) {
      const dest = `${SAVE_DIR}/${rel}`;
      mkdirp(dest.substring(0, dest.lastIndexOf('/')));
      FS.writeFile(dest, data instanceof Uint8Array ? data : new Uint8Array(data));
    }
    lastSig = listSaves().map((f) => f.rel + '=' + f.sig).join('|');
  } catch (e) { console.warn('could not load saves from the host page', e); }
  persistSaves = () => {
    if (sending) return;
    let files;
    try { files = listSaves(); } catch { return; }
    const sig = files.map((f) => f.rel + '=' + f.sig).join('|');
    if (sig === lastSig) return;
    sending = true;
    const entries = files.map((f) => [f.rel, FS.readFile(f.path)]);
    relayCall('putSaves', entries, 30000)
      .then(() => { lastSig = sig; }, (e) => console.warn('save sync failed', e))
      .finally(() => { sending = false; });
  };
} else if (storageMode === 'local') {
  try {
    FS.filesystems.IDBFS.indexedDB = () => idb; // use the same storage as the file cache
    FS.mkdir(SAVE_DIR);
    FS.mount(FS.filesystems.IDBFS, {}, SAVE_DIR);
    await new Promise((res, rej) => FS.syncfs(true, (err) => (err ? rej(err) : res())));
    let saving = false;
    persistSaves = () => {
      if (saving) return; saving = true;
      FS.syncfs(false, (err) => { saving = false; if (err) console.warn('save sync failed', err); });
    };
  } catch (e) {
    savesOk = false;
    console.warn('Saves will not persist:', e);
  }
}
if (!savesOk) mkdirp(SAVE_DIR);
setInterval(persistSaves, 5000);
addEventListener('visibilitychange', () => { if (document.hidden) persistSaves(); });
addEventListener('pagehide', () => persistSaves());

step('engine', 'done', savesOk ? 'ready' : 'ready (saves won\'t be kept in this browser)');
step('files', 'active', 'waiting for you to choose the folder');
status('Ready! Choose your TowerFall folder to begin.');
setPickerEnabled(true);

// ---------- Cache of the player's own files (so they don't re-pick every visit) ----------
function openCache() {
  return new Promise((resolve, reject) => {
    if (!idb) { reject(new Error('storage is blocked in this browser/frame')); return; }
    const req = idb.open(CACHE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function cacheFiles(entries) {
  if (storageMode === 'host') return relayCall('putFiles', entries);
  const db = await openCache();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite');
    const store = tx.objectStore('files');
    store.clear();
    for (const [rel, file] of entries) store.put(file, rel);
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
  });
  db.close();
}
async function loadCachedFiles() {
  if (storageMode === 'host') return relayCall('getFiles');
  const db = await openCache();
  const out = await new Promise((resolve, reject) => {
    const tx = db.transaction('files', 'readonly');
    const store = tx.objectStore('files');
    const keysReq = store.getAllKeys(); const valsReq = store.getAll();
    tx.oncomplete = () => resolve(keysReq.result.map((k, i) => [k, valsReq.result[i]]));
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return out;
}
let cachedEntries = [];
try { cachedEntries = await loadCachedFiles(); } catch { /* no cache yet */ }
const hasCache = cachedEntries.some(([rel]) => rel === 'TowerFall.exe');
if (hasCache) $('cached').hidden = false;

// In a frame whose storage is blocked or separate, and no relay on the page around it: say what fixes it.
if (inThirdPartyFrame && storageMode !== 'host' && storageAccess !== 'granted') {
  const el = $('storage-note');
  el.hidden = false;
  el.innerHTML = `<h2>Saving inside this frame</h2>
    <p>${storageMode === 'none' ? 'Your browser blocks this frame from saving, so your game files and progress can\'t be kept.'
                                : 'Your browser keeps this frame\'s files separately and may clear them.'}
       To fix it, the page that shows the game needs this line (anywhere in its HTML):</p>
    <pre>&lt;script src="${new URL('tf-storage-relay.js', location.href).href}"&gt;&lt;/script&gt;</pre>`;
}

// ---------- 3. Game files ----------
// Only the parts of the install the game actually reads.
const wanted = (rel) => rel === 'TowerFall.exe' || /^(Content|DarkWorldContent|Workshop)\//i.test(rel);

async function writeToFS(entries) {
  const total = entries.reduce((n, [, f]) => n + f.size, 0);
  let bytes = 0, done = 0;
  for (const [rel, file] of entries) {
    const dest = `${GAME_ROOT}/${rel}`;
    mkdirp(dest.substring(0, dest.lastIndexOf('/')));
    FS.writeFile(dest, new Uint8Array(await file.arrayBuffer()));
    bytes += file.size; done++;
    if (done % 25 === 0 || done === entries.length) {
      progress(bytes / total);
      step('files', 'active', `${done} / ${entries.length} files · ${mb(bytes)} / ${mb(total)}`);
      await new Promise(requestAnimationFrame);
    }
  }
  return total;
}

function describe(entries) {
  const has = (re) => entries.some(([rel]) => re.test(rel));
  if (!has(/^TowerFall\.exe$/)) return { error: 'TowerFall.exe was not found in that folder.' };
  if (!has(/^Content\//i)) return { error: 'The Content folder is missing next to TowerFall.exe.' };
  return { dlc: has(/^DarkWorldContent\//i) };
}

// ---------- 4. Start ----------
async function boot(entries) {
  setPickerEnabled(false);
  $('error').hidden = true;
  const info = describe(entries);
  if (info.error) return fail('files', info.error, 'Pick the folder TowerFall is installed in — the one containing TowerFall.exe and Content.');

  step('files', 'active');
  status('Loading your game files into memory…');
  let total;
  try {
    total = await writeToFS(entries);
  } catch (e) {
    return fail('files', 'Could not load the game files (the browser may be out of memory).', String(e && (e.stack || e)));
  }
  progress(null);
  step('files', 'done', `${entries.length} files, ${mb(total)}${info.dlc ? ' · Dark World found' : ''}`);

  step('start', 'active', 'patching and starting (the screen may pause for a few seconds)…');
  status('Starting the game…');
  await new Promise((r) => setTimeout(r, 50)); // let the status paint before the synchronous start
  $('setup').hidden = true; $('game').hidden = false;
  canvas.focus();

  const err = exports.Start('/');
  if (err) return fail('start', 'The game could not start.', err);
  step('start', 'done', 'running');
  runLoop();
}

// ---------- Frame loop + in-game status ----------
let frames = 0, lastFpsTime = performance.now(), hudTimer = 0;
function showHud(text, ok = true) {
  $('hud-text').textContent = text;
  $('hud').classList.toggle('bad', !ok);
  $('hud').classList.add('visible');
  clearTimeout(hudTimer);
  hudTimer = setTimeout(() => $('hud').classList.remove('visible'), 3000);
}
// One bad frame (e.g. a controller dropping out mid-update) shouldn't end the game: skip it and
// carry on. Only stop if the errors keep coming.
const MAX_BAD_FRAMES = 120;
let badFrames = 0;
function runLoop() {
  showHud(navigator.userActivation && !navigator.userActivation.hasBeenActive
    ? 'Running · click or press a key to turn on sound' : 'Running');
  const frame = (now) => {
    let e;
    try { e = exports.Frame(); } catch (ex) { e = String(ex && (ex.stack || ex)); }
    if (e) {
      badFrames++;
      if (badFrames === 1) console.warn('Frame error (continuing):', e);
      if (badFrames >= MAX_BAD_FRAMES) return fail('start', 'The game stopped with an error.', e);
      requestAnimationFrame(frame);
      return;
    }
    badFrames = 0;
    frames++;
    if (now - lastFpsTime >= 1000) {
      const fps = Math.round((frames * 1000) / (now - lastFpsTime));
      $('hud-text').textContent = `Running · ${fps} fps${savesOk ? ' · saves on' : ' · saves off'}`;
      $('hud').classList.toggle('bad', fps < 40);
      frames = 0; lastFpsTime = now;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
addEventListener('mousemove', () => { if (!$('game').hidden) showHud($('hud-text').textContent, !$('hud').classList.contains('bad')); });
addEventListener('gamepadconnected', (e) => { if (!$('game').hidden) showHud(`Gamepad connected: ${e.gamepad.id.split('(')[0].trim()}`); });
addEventListener('gamepaddisconnected', () => { if (!$('game').hidden) showHud('Gamepad disconnected', false); });

// ---------- Inputs ----------
$('pick').addEventListener('change', async (ev) => {
  const files = [...ev.target.files];
  ev.target.value = '';
  if (!files.length) return;
  const exe = files.find((f) => /(^|\/)TowerFall\.exe$/i.test(f.webkitRelativePath || f.name));
  if (!exe) {
    return fail('files', 'That folder does not contain TowerFall.exe.',
      `You picked ${files.length} files from "${(files[0].webkitRelativePath || '').split('/')[0]}". ` +
      'Pick the game\'s install folder (the one with TowerFall.exe and Content inside).');
  }
  const prefix = exe.webkitRelativePath.slice(0, -'TowerFall.exe'.length);
  const entries = files
    .filter((f) => f.webkitRelativePath.startsWith(prefix))
    .map((f) => [f.webkitRelativePath.slice(prefix.length), f])
    .filter(([rel]) => wanted(rel));
  step('files', 'active', 'remembering files in this browser for next time…');
  try {
    await cacheFiles(entries);
    try { await navigator.storage?.persist?.(); } catch { /* optional */ }
  } catch (e) {
    console.warn('could not cache files', e);
    status(`Your files couldn't be saved for next time (${(e && e.message) || e}). The game will still start now.`, true);
    await new Promise((r) => setTimeout(r, 2500));
  }
  boot(entries);
});

$('cached').addEventListener('click', async () => {
  let entries = [];
  try { entries = await loadCachedFiles(); } catch (e) { console.warn(e); }
  if (!entries.some(([rel]) => rel === 'TowerFall.exe')) return fail('files', 'No saved game files found. Choose your TowerFall folder instead.');
  boot(entries);
});

$('fullscreen').addEventListener('click', () => $('game').requestFullscreen?.());

// ---------- Switch 2 Joy-Con / Pro Controller 2 (Web Bluetooth) ----------
let jcMessage = '';
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Inside a frame that doesn't allow Bluetooth (e.g. an embed without allow="bluetooth"), the browser
// refuses requestDevice; say what the embedding page needs to change.
const inFrame = window.top !== window.self;
const policyAllowsBluetooth = () => {
  const fp = document.permissionsPolicy || document.featurePolicy;
  try { return !fp || !fp.features().includes('bluetooth') || fp.allowsFeature('bluetooth'); } catch { return true; }
};
function renderJoyCon() {
  const items = joycon.list();
  const html = joycon.supported && !policyAllowsBluetooth()
    ? `<p class="fine">The page around the game doesn't allow Bluetooth, so Joy-Cons can't connect yet.
       Its <code>&lt;iframe&gt;</code> needs <code>bluetooth</code> in its <code>allow</code> list, e.g.
       <code>allow="fullscreen; gamepad; bluetooth"</code>.</p>`
    : !joycon.supported
    ? `<p class="fine">Connecting a Joy-Con 2 needs Web Bluetooth: use Chrome or Edge on ChromeOS, Windows, macOS or Android.
       (On Linux, turn on chrome://flags/#enable-experimental-web-platform-features.)</p>`
    : `<button class="button jc-connect">Connect a Joy-Con 2…</button>
       <ul class="jc-list">${items.map((p) => `<li><span class="jc-name">${esc(p.name)}</span>
         <span class="jc-status${p.status === 'connected' ? ' ok' : ''}">${esc(p.status)}${p.battery != null ? ` · battery ${Math.round(p.battery / 9 * 100)}%` : ''}</span>
         <button data-uid="${p.uid}" class="jc-remove">Disconnect</button></li>`).join('')}</ul>
       <label><input type="checkbox" class="jc-pair" ${joycon.pair ? 'checked' : ''}> Use a left + right Joy-Con together as one controller</label>
       <p class="jc-msg">${esc(jcMessage)}</p>
       <p class="fine">Hold the small sync button on the Joy-Con until its lights run, then click Connect and pick it.
         Connect one at a time. On its own, each Joy-Con is one player, held sideways. Don't pair it in your computer's Bluetooth settings first.</p>`;
  document.querySelectorAll('.jc-ui').forEach((el) => { el.innerHTML = html; });
}
document.addEventListener('click', async (ev) => {
  const t = ev.target;
  if (t.closest?.('.jc-connect')) {
    jcMessage = ''; renderJoyCon();
    try {
      const p = await connectJoyCon();
      if (!$('game').hidden) showHud(`${p.name} connected`);
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (e && e.name === 'NotFoundError') jcMessage = ''; // closed the chooser
      else if (/permissions? policy|disallowed/i.test(msg) || (inFrame && e && e.name === 'SecurityError'))
        jcMessage = 'Bluetooth is blocked by the page around the game: its <iframe> needs allow="bluetooth".';
      else if (e && e.stage === 'connect')
        jcMessage = `Could not connect (${msg}). The Bluetooth link to the controller failed. Try this:\n` +
          '1. If it is paired in your computer\'s Bluetooth settings, remove ("forget") it there.\n' +
          '2. Keep any Switch / Switch 2 it is paired with switched off, or out of range.\n' +
          '3. Hold the sync button until the lights run, then click Connect within a few seconds.\n' +
          '4. Still failing? Wait a minute (the controller blocks quick retries), then reload the page and try again.';
      else if (e && e.stage === 'service')
        jcMessage = `Connected, but this doesn't look like a Switch 2 controller (${msg}). Only Switch 2 Joy-Cons and the Pro Controller 2 are supported; original Switch Joy-Cons connect as normal gamepads through your computer's Bluetooth settings.`;
      else jcMessage = `Could not connect: ${msg}`;
    }
    renderJoyCon();
    canvas.focus();
  } else if (t.classList?.contains('jc-remove')) {
    disconnectJoyCon(Number(t.dataset.uid));
  } else if (t.id === 'jc-toggle') {
    $('jc-popover').hidden = !$('jc-popover').hidden;
    t.classList.toggle('open', !$('jc-popover').hidden);
  }
});
document.addEventListener('change', (ev) => { if (ev.target.classList?.contains('jc-pair')) joycon.pair = ev.target.checked; });
joycon.onChange(renderJoyCon);
renderJoyCon();

// Files were loaded on an earlier visit: start straight away. Add ?pick to the address to choose a folder instead.
if (hasCache && !new URLSearchParams(location.search).has('pick')) {
  status('Found your saved game files — starting automatically…');
  const entries = cachedEntries; cachedEntries = [];
  boot(entries);
} else {
  cachedEntries = [];
}

// Expose for automated testing.
globalThis.towerfallWeb = { boot, FS, exports };
