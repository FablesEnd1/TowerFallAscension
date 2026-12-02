import { dotnet } from './_framework/dotnet.js';

const GAME_ROOT = ''; // FNA's TitleContainer resolves Content/ against the app base directory (/)
const SAVE_DIR = '/save';
const CACHE_DB = 'towerfall-web-files';

const $ = (id) => document.getElementById(id);
const status = (msg, isError = false) => { $('status').textContent = msg; $('status').classList.toggle('error', isError); };

// Only the parts of the install the game actually reads.
const wanted = (rel) => rel === 'TowerFall.exe' || /^(Content|DarkWorldContent|Workshop)\//i.test(rel);

// ---------- IndexedDB cache of the player's own files (so they don't re-pick every visit) ----------
function openCache() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(CACHE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function cacheFiles(entries) {
  const db = await openCache();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite');
    const store = tx.objectStore('files');
    store.clear();
    for (const [rel, file] of entries) store.put(file, rel);
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
  });
  db.close();
}
async function loadCachedFiles() {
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

// ---------- .NET runtime ----------
const canvas = $('canvas');
const runtime = await dotnet
  .withModuleConfig({ canvas })
  .withApplicationArgumentsFromQuery()
  .create();
const { setModuleImports, getAssemblyExports, getConfig, Module } = runtime;
const FS = Module.FS;

setModuleImports('main.js', {
  onMessageBox: (text) => alert(text),
});
const exports = (await getAssemblyExports(getConfig().mainAssemblyName)).TowerFallWeb.Program;
await runtime.runMain(getConfig().mainAssemblyName, []);

// Persisted saves (IndexedDB-backed folder).
FS.mkdir(SAVE_DIR);
FS.mount(Module.IDBFS ?? FS.filesystems.IDBFS, {}, SAVE_DIR);
await new Promise((res) => FS.syncfs(true, () => res()));
let saving = false;
const persistSaves = () => {
  if (saving) return; saving = true;
  FS.syncfs(false, (err) => { saving = false; if (err) console.warn('save sync failed', err); });
};
setInterval(persistSaves, 5000);
addEventListener('visibilitychange', () => { if (document.hidden) persistSaves(); });
addEventListener('pagehide', persistSaves);

status('Ready. Choose your TowerFall folder to begin.');
try { if ((await loadCachedFiles()).some(([rel]) => rel === 'TowerFall.exe')) $('cached').hidden = false; } catch { /* no cache yet */ }

function mkdirp(path) {
  let cur = '';
  for (const part of path.split('/').filter(Boolean)) {
    cur += '/' + part;
    try { FS.mkdir(cur); } catch { /* exists */ }
  }
}

async function writeToFS(entries) {
  $('progress').hidden = false;
  let done = 0;
  for (const [rel, file] of entries) {
    const dest = `${GAME_ROOT}/${rel}`;
    mkdirp(dest.substring(0, dest.lastIndexOf('/')));
    FS.writeFile(dest, new Uint8Array(await file.arrayBuffer()));
    done++;
    if (done % 25 === 0 || done === entries.length) {
      $('progress').value = done / entries.length;
      status(`Loading game files… ${done} / ${entries.length}`);
      await new Promise(requestAnimationFrame);
    }
  }
}

async function boot(entries) {
  $('pick').disabled = true; $('cached').disabled = true;
  await writeToFS(entries);
  status('Starting…');
  $('setup').hidden = true; $('game').hidden = false;
  canvas.focus();
  const err = exports.Start('/');
  if (err) return fail(err);
  const frame = () => {
    const e = exports.Frame();
    if (e) return fail(e);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

function fail(err) {
  console.error(err);
  $('game').hidden = true; $('setup').hidden = false;
  status('The game stopped with an error:\n' + err, true);
}

$('pick').addEventListener('change', async (ev) => {
  const files = [...ev.target.files];
  const exe = files.find((f) => /(^|\/)TowerFall\.exe$/i.test(f.webkitRelativePath));
  if (!exe) return status('That folder does not contain TowerFall.exe. Pick the game\'s install folder.', true);
  const prefix = exe.webkitRelativePath.slice(0, -'TowerFall.exe'.length);
  const entries = files
    .filter((f) => f.webkitRelativePath.startsWith(prefix))
    .map((f) => [f.webkitRelativePath.slice(prefix.length), f])
    .filter(([rel]) => wanted(rel));
  status('Remembering files in this browser for next time…');
  try { await cacheFiles(entries); } catch (e) { console.warn('could not cache files', e); }
  boot(entries);
});

$('cached').addEventListener('click', async () => {
  const entries = await loadCachedFiles();
  if (!entries.some(([rel]) => rel === 'TowerFall.exe')) return status('No saved game files found. Choose your TowerFall folder instead.', true);
  boot(entries);
});

$('fullscreen').addEventListener('click', () => $('game').requestFullscreen?.());

// Expose for automated testing.
globalThis.towerfallWeb = { boot, FS, exports };
