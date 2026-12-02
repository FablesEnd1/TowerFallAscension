const GAME_ROOT = '';
const SAVE_DIR = '/save';
const CACHE_DB = 'towerfall-web-files';
const GAME_ZIP_URL = 'https://api.github.com/repos/FablesEnd1/TowerFallAscension/releases/assets/823408411';

const $ = (id) => document.getElementById(id);
const status = (msg, isError = false) => {
  $('status').textContent = msg;
  $('status').classList.toggle('error', isError);
};
const formatBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
};
function showProgress(label, fraction = null, detail = '') {
  $('loading').hidden = false;
  $('progress-label').textContent = detail ? `${label} — ${detail}` : label;
  if (fraction === null || !Number.isFinite(fraction)) {
    $('progress').removeAttribute('value');
    $('progress-percent').textContent = '…';
  } else {
    $('progress').value = Math.max(0, Math.min(1, fraction));
    $('progress-percent').textContent = `${Math.round($('progress').value * 100)}%`;
  }
}
function hideProgress() { $('loading').hidden = true; }
const wanted = (rel) => rel === 'TowerFall.exe' || /^(Content|DarkWorldContent|Workshop)\//i.test(rel);

// IndexedDB game-file cache.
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
    entries.forEach(([rel, file], i) => {
      store.put(file, rel);
      if (i % 20 === 0 || i === entries.length - 1) onProgress(i + 1, entries.length);
    });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Browser storage transaction was aborted.'));
  });
  db.close();
}
async function loadCachedFiles() {
  const db = await openCache();
  const out = await new Promise((resolve, reject) => {
    const tx = db.transaction('files', 'readonly');
    const store = tx.objectStore('files');
    const keys = store.getAllKeys(), values = store.getAll();
    tx.oncomplete = () => resolve(keys.result.map((key, i) => [key, values.result[i]]));
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return out;
}

// Initialize .NET only after the page is interactive. This ensures the download
// button remains functional even if the game runtime fails to start.
let runtimeState = null;
let runtimePromise = null;
async function initializeRuntime() {
  if (runtimeState) return runtimeState;
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    status('Starting the TowerFall browser runtime…');
    showProgress('Starting browser runtime…', null, 'Loading .NET and WebAssembly');
    const { dotnet } = await import('./_framework/dotnet.js');
    const canvas = $('canvas');
    const runtime = await dotnet.withModuleConfig({ canvas }).withApplicationArgumentsFromQuery().create();
    const { setModuleImports, getAssemblyExports, getConfig, Module } = runtime;
    const FS = Module.FS;
    setModuleImports('main.js', { onMessageBox: (message) => alert(message) });
    const gameExports = (await getAssemblyExports(getConfig().mainAssemblyName)).TowerFallWeb.Program;
    await runtime.runMain(getConfig().mainAssemblyName, []);

    try { FS.mkdir(SAVE_DIR); } catch { /* directory already exists */ }
    FS.mount(Module.IDBFS ?? FS.filesystems.IDBFS, {}, SAVE_DIR);
    await new Promise((resolve, reject) => FS.syncfs(true, (err) => err ? reject(err) : resolve()));
    let saving = false;
    const persistSaves = () => {
      if (saving) return;
      saving = true;
      FS.syncfs(false, (err) => { saving = false; if (err) console.warn('Save sync failed', err); });
    };
    setInterval(persistSaves, 5000);
    addEventListener('visibilitychange', () => { if (document.hidden) persistSaves(); });
    addEventListener('pagehide', persistSaves);
    runtimeState = { FS, gameExports };
    return runtimeState;
  })();
  try { return await runtimePromise; }
  catch (error) { runtimePromise = null; throw error; }
}

function mkdirp(FS, path) {
  let current = '';
  for (const part of path.split('/').filter(Boolean)) {
    current += '/' + part;
    try { FS.mkdir(current); } catch { /* already exists */ }
  }
}
async function writeToFS(FS, entries) {
  let done = 0;
  showProgress('Loading files into the game…', 0, `0 / ${entries.length} files`);
  for (const [rel, file] of entries) {
    const destination = `${GAME_ROOT}/${rel}`;
    mkdirp(FS, destination.substring(0, destination.lastIndexOf('/')));
    FS.writeFile(destination, new Uint8Array(await file.arrayBuffer()));
    done++;
    if (done % 10 === 0 || done === entries.length) {
      showProgress('Loading files into the game…', done / entries.length, `${done} / ${entries.length} files`);
      status(`Loading game files… ${done} / ${entries.length}`);
      await new Promise(requestAnimationFrame);
    }
  }
}
async function boot(entries) {
  $('pick').disabled = true;
  $('cached').disabled = true;
  $('download').disabled = true;
  const { FS, gameExports } = await initializeRuntime();
  await writeToFS(FS, entries);
  status('Starting TowerFall…');
  showProgress('Starting TowerFall…', 1);
  $('setup').hidden = true;
  $('game').hidden = false;
  $('canvas').focus();
  const error = gameExports.Start('/');
  if (error) throw new Error(String(error));
  const frame = () => {
    try {
      const frameError = gameExports.Frame();
      if (frameError) throw new Error(String(frameError));
      requestAnimationFrame(frame);
    } catch (error) { showFailure(error); }
  };
  requestAnimationFrame(frame);
}
function showFailure(error) {
  console.error(error);
  $('game').hidden = true;
  $('setup').hidden = false;
  hideProgress();
  status('TowerFall could not start: ' + (error?.message || error), true);
  $('download').disabled = false;
  $('pick').disabled = false;
  $('cached').disabled = false;
}

async function downloadAndPlay() {
  $('download').disabled = true;
  $('pick').disabled = true;
  try {
    status('Connecting to GitHub Releases…');
    showProgress('Downloading game archive…', null, 'Connecting to GitHub');
    const response = await fetch(GAME_ZIP_URL, { mode: 'cors', cache: 'no-cache', headers: { Accept: 'application/octet-stream' } });
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} while downloading the ZIP.`);
    const total = Number(response.headers.get('content-length')) || 0;
    let received = 0;
    const chunks = [];
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        showProgress('Downloading game archive…', total ? received / total : null,
          total ? `${formatBytes(received)} / ${formatBytes(total)}` : `${formatBytes(received)} downloaded`);
      }
    } else {
      const blob = await response.blob();
      chunks.push(new Uint8Array(await blob.arrayBuffer()));
      received = blob.size;
    }
    const zipBlob = new Blob(chunks, { type: 'application/zip' });

    status('Opening ZIP archive…');
    showProgress('Opening game archive…', null, formatBytes(received));
    const { BlobReader, Uint8ArrayWriter, ZipReader } =
      await import('https://cdn.jsdelivr.net/npm/@zip.js/zip.js@2.7.57/+esm');
    const zipReader = new ZipReader(new BlobReader(zipBlob));
    const zipEntries = await zipReader.getEntries();
    const selected = zipEntries.filter((entry) =>
      !entry.directory && wanted(entry.filename) && !entry.filename.includes('..'));
    if (!selected.length) throw new Error('The ZIP contains no TowerFall game files.');
    const totalUncompressed = selected.reduce((sum, entry) => sum + (entry.uncompressedSize || 0), 0);
    let extracted = 0;
    const entries = [];
    for (let i = 0; i < selected.length; i++) {
      const entry = selected[i];
      status(`Extracting ${entry.filename}…`);
      const data = await entry.getData(new Uint8ArrayWriter());
      entries.push([entry.filename, new File([data], entry.filename)]);
      extracted += data.byteLength;
      showProgress('Extracting game files…',
        totalUncompressed ? extracted / totalUncompressed : (i + 1) / selected.length,
        `${i + 1} / ${selected.length} files · ${formatBytes(extracted)}`);
    }
    await zipReader.close();

    if (!entries.some(([name]) => name.toLowerCase() === 'towerfall.exe')) throw new Error('TowerFall.exe is missing from the ZIP.');
    if (!entries.some(([name]) => /^Content\//i.test(name))) throw new Error('The Content folder is missing from the ZIP.');

    status('Saving game files in this browser…');
    showProgress('Saving game files…', 0, `0 / ${entries.length} files`);
    await cacheFiles(entries, (done, count) => {
      showProgress('Saving game files…', done / count, `${done} / ${count} files`);
    });
    await boot(entries);
  } catch (error) {
    showFailure(error);
    if (error instanceof TypeError && /fetch/i.test(error.message)) {
      status('The browser could not fetch the GitHub release asset. Try reloading the page; if this repeats, the GitHub download endpoint is blocking this browser request. Details: ' + (error?.message || String(error))', true);
    }
  }
}

$('download').addEventListener('click', downloadAndPlay);
$('pick').addEventListener('change', async (event) => {
  try {
    const files = [...event.target.files];
    const exe = files.find((file) => /(^|\/)TowerFall\.exe$/i.test(file.webkitRelativePath));
    if (!exe) throw new Error('That folder does not contain TowerFall.exe.');
    const prefix = exe.webkitRelativePath.slice(0, -'TowerFall.exe'.length);
    const entries = files
      .filter((file) => file.webkitRelativePath.startsWith(prefix))
      .map((file) => [file.webkitRelativePath.slice(prefix.length), file])
      .filter(([rel]) => wanted(rel));
    await cacheFiles(entries);
    await boot(entries);
  } catch (error) { showFailure(error); }
});
$('cached').addEventListener('click', async () => {
  try {
    const entries = await loadCachedFiles();
    if (!entries.some(([rel]) => rel.toLowerCase() === 'towerfall.exe')) throw new Error('No saved game files were found.');
    await boot(entries);
  } catch (error) { showFailure(error); }
});
$('fullscreen').addEventListener('click', () => $('game').requestFullscreen?.());

// Global errors are shown on the page instead of leaving an apparently dead button.
addEventListener('error', (event) => {
  console.error(event.error || event.message);
  if (!$('status').textContent) status('Page error: ' + event.message, true);
});
addEventListener('unhandledrejection', (event) => {
  console.error(event.reason);
  status('Startup error: ' + (event.reason?.message || event.reason), true);
});

status('Ready. Click “Download game files & play” to begin.');
loadCachedFiles().then((entries) => {
  if (entries.some(([rel]) => rel.toLowerCase() === 'towerfall.exe')) {
    $('cached').hidden = false;
  }
}).catch(() => {});
