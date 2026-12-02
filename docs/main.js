import { dotnet } from './_framework/dotnet.js';

const GAME_ROOT = ''; // FNA's TitleContainer resolves Content/ against the app base directory (/)
const SAVE_DIR = '/save';
const CACHE_DB = 'towerfall-web-files';
const GAME_ZIP_URL = 'https://github.com/FablesEnd1/TowerFallAscension/releases/download/V1.0/towerfall-web-files.zip';

const $ = (id) => document.getElementById(id);
const status = (msg, isError = false) => { $('status').textContent = msg; $('status').classList.toggle('error', isError); };

// Only the parts of the install the game actually reads.
const wanted = (rel) => rel === 'TowerFall.exe' || /^(Content|DarkWorldContent|Workshop)\//i.test(rel);

// ---------- IndexedDB cache ----------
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

status('Ready. Download the game files or choose a local TowerFall folder.');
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
  $('pick').disabled = true; $('cached').disabled = true; $('download').disabled = true;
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
  $('download').disabled = false;
  $('pick').disabled = false;
  $('cached').disabled = false;
}

// Download and unpack the release ZIP one file at a time.
$('download').addEventListener('click', async () => {
  const button = $('download');
  button.disabled = true;
  $('pick').disabled = true;
  try {
    status('Downloading TowerFall game files (about 283 MB)…');
    const response = await fetch(GAME_ZIP_URL);
    if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
    const zipBlob = await response.blob();

    status('Opening game archive…');
    const { BlobReader, Uint8ArrayWriter, ZipReader } =
      await import('https://cdn.jsdelivr.net/npm/@zip.js/zip.js@2.7.57/+esm');
    const zipReader = new ZipReader(new BlobReader(zipBlob));
    const zipEntries = await zipReader.getEntries();
    const entries = [];

    for (const entry of zipEntries) {
      if (entry.directory || !wanted(entry.filename) || entry.filename.includes('..')) continue;
      status(`Extracting ${entry.filename}…`);
      const data = await entry.getData(new Uint8ArrayWriter());
      entries.push([entry.filename, new File([data], entry.filename)]);
    }
    await zipReader.close();

    if (!entries.some(([rel]) => rel.toLowerCase() === 'towerfall.exe')) {
      throw new Error('The archive does not contain TowerFall.exe.');
    }
    if (!entries.some(([rel]) => /^Content\//i.test(rel))) {
      throw new Error('The archive does not contain the Content folder.');
    }

    status('Saving game files in this browser for next time…');
    await cacheFiles(entries);
    await boot(entries);
  } catch (error) {
    console.error(error);
    status('Could not download or prepare the game: ' + (error?.message || error), true);
    button.disabled = false;
    $('pick').disabled = false;
  }
});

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
