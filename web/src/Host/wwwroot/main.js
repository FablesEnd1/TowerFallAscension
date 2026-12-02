import { dotnet } from './_framework/dotnet.js';

const GAME_ROOT = ''; // FNA's TitleContainer resolves Content/ against the app base directory (/)
const SAVE_DIR = '/save';
const CACHE_DB = 'towerfall-web-files';
const GAME_ZIP_URL = 'https://github.com/FablesEnd1/TowerFallAscension/releases/download/V1.0/towerfall-web-files.zip';

const $ = (id) => document.getElementById(id);
const status = (msg, isError = false) => { $('status').textContent = msg; $('status').classList.toggle('error', isError); };
const formatBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
};
function showProgress(label, fraction = null, detail = '') {
  $('loading').hidden = false;
  $('progress-label').textContent = detail ? `${label} — ${detail}` : label;
  if (fraction === null || !Number.isFinite(fraction)) {
    $('progress').removeAttribute('value');
    $('progress-percent').textContent = '…';
  } else {
    const value = Math.max(0, Math.min(1, fraction));
    $('progress').value = value;
    $('progress-percent').textContent = `${Math.round(value * 100)}%`;
  }
}
function hideProgress() { $('loading').hidden = true; }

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
async function cacheFiles(entries, onProgress = () => {}) {
  const db = await openCache();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite');
    const store = tx.objectStore('files');
    store.clear();
    for (let i = 0; i < entries.length; i++) {
      const [rel, file] = entries[i];
      store.put(file, rel);
      if (i % 20 === 0 || i === entries.length - 1) onProgress(i + 1, entries.length);
    }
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
  let done = 0;
  showProgress('Loading files into the game…', 0, `0 / ${entries.length} files`);
  for (const [rel, file] of entries) {
    const dest = `${GAME_ROOT}/${rel}`;
    mkdirp(dest.substring(0, dest.lastIndexOf('/')));
    FS.writeFile(dest, new Uint8Array(await file.arrayBuffer()));
    done++;
    if (done % 25 === 0 || done === entries.length) {
      showProgress('Loading files into the game…', done / entries.length, `${done} / ${entries.length} files`);
      status(`Loading game files… ${done} / ${entries.length}`);
      await new Promise(requestAnimationFrame);
    }
  }
}

async function boot(entries) {
  $('pick').disabled = true; $('cached').disabled = true; $('download').disabled = true;
  await writeToFS(entries);
  status('Starting TowerFall…');
  showProgress('Starting TowerFall…', 1);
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
    status('Downloading TowerFall game files…');
    showProgress('Downloading game archive…', null, 'Connecting to GitHub');
    const response = await fetch(GAME_ZIP_URL);
    if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
    const total = Number(response.headers.get('content-length')) || 0;
    let received = 0;
    let zipBlob;
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      const chunks = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        const detail = total
          ? `${formatBytes(received)} / ${formatBytes(total)}`
          : `${formatBytes(received)} downloaded`;
        showProgress('Downloading game archive…', total ? received / total : null, detail);
      }
      zipBlob = new Blob(chunks, { type: 'application/zip' });
    } else {
      zipBlob = await response.blob();
      received = zipBlob.size;
      showProgress('Download complete', 1, formatBytes(received));
    }

    status('Opening game archive…');
    showProgress('Opening game archive…', 1);
    const { BlobReader, Uint8ArrayWriter, ZipReader } =
      await import('https://cdn.jsdelivr.net/npm/@zip.js/zip.js@2.7.57/+esm');
    const zipReader = new ZipReader(new BlobReader(zipBlob));
    const zipEntries = await zipReader.getEntries();
    const wantedEntries = zipEntries.filter((entry) =>
      !entry.directory && wanted(entry.filename) && !entry.filename.includes('..')
    );
    const extractTotal = wantedEntries.reduce((sum, entry) => sum + (entry.uncompressedSize || 0), 0);
    let extractedBytes = 0;
    let extractedFiles = 0;
    const entries = [];

    for (const entry of wantedEntries) {
      status(`Extracting ${entry.filename}…`);
      const data = await entry.getData(new Uint8ArrayWriter());
      entries.push([entry.filename, new File([data], entry.filename)]);
      extractedBytes += data.byteLength;
      extractedFiles++;
      const fraction = extractTotal ? extractedBytes / extractTotal : extractedFiles / wantedEntries.length;
      showProgress('Extracting game files…', fraction,
        `${extractedFiles} / ${wantedEntries.length} files · ${formatBytes(extractedBytes)}`);
    }
    await zipReader.close();

    if (!entries.some(([rel]) => rel.toLowerCase() === 'towerfall.exe')) {
      throw new Error('The archive does not contain TowerFall.exe.');
    }
    if (!entries.some(([rel]) => /^Content\//i.test(rel))) {
      throw new Error('The archive does not contain the Content folder.');
    }

    status('Saving game files in this browser for next time…');
    showProgress('Saving game files in this browser…', 0, `0 / ${entries.length} files`);
    await cacheFiles(entries, (done, totalFiles) => {
      showProgress('Saving game files in this browser…', done / totalFiles, `${done} / ${totalFiles} files`);
    });
    await boot(entries);
  } catch (error) {
    console.error(error);
    hideProgress();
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
  showProgress('Saving selected game files…', 0);
  try {
    await cacheFiles(entries, (done, totalFiles) =>
      showProgress('Saving selected game files…', done / totalFiles, `${done} / ${totalFiles} files`));
  } catch (e) { console.warn('could not cache files', e); }
  boot(entries);
});

$('cached').addEventListener('click', async () => {
  const entries = await loadCachedFiles();
  if (!entries.some(([rel]) => rel === 'TowerFall.exe')) return status('No saved game files found. Choose your TowerFall folder instead.', true);
  showProgress('Loading saved game files…', 0);
  boot(entries);
});

$('fullscreen').addEventListener('click', () => $('game').requestFullscreen?.());

// Expose for automated testing.
globalThis.towerfallWeb = { boot, FS, exports };
