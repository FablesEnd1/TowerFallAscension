// TowerFall web: storage relay for pages that show the game in an <iframe>.
//
// Browsers often block or separate the storage of a page inside a frame from another site, so the
// game couldn't keep the player's game files and saves there. Add this script to the page that holds
// the iframe:
//
//   <script src="https://fablesend1.github.io/TowerFallAscension/tf-storage-relay.js"><\/script>  (without the backslash)
//
// The game then keeps its files and saves in this page's storage (normal, first-party storage that
// isn't blocked) by sending them here with postMessage. Only frames shown on this page, or the game's
// own site, can use it.
(function () {
  if (window.__tfStorageRelay) return;
  window.__tfStorageRelay = true;

  var DB_NAME = 'towerfall-host-storage';
  var GAME_ORIGIN = 'https://fablesend1.github.io';

  function allowed(origin) {
    if (origin === GAME_ORIGIN || origin === location.origin) return true;
    var frames = document.getElementsByTagName('iframe');
    for (var i = 0; i < frames.length; i++) {
      try { if (new URL(frames[i].src, location.href).origin === origin) return true; } catch (e) { /* bad src */ }
    }
    return false;
  }

  var dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise(function (resolve, reject) {
        var req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = function () {
          req.result.createObjectStore('files');
          req.result.createObjectStore('saves');
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
      dbPromise.catch(function () { dbPromise = null; });
    }
    return dbPromise;
  }
  function getAll(store) {
    return db().then(function (d) {
      return new Promise(function (resolve, reject) {
        var tx = d.transaction(store, 'readonly');
        var s = tx.objectStore(store);
        var keys = s.getAllKeys(), vals = s.getAll();
        tx.oncomplete = function () { resolve(keys.result.map(function (k, i) { return [k, vals.result[i]]; })); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }
  function replaceAll(store, entries) {
    return db().then(function (d) {
      return new Promise(function (resolve, reject) {
        var tx = d.transaction(store, 'readwrite');
        var s = tx.objectStore(store);
        s.clear();
        for (var i = 0; i < entries.length; i++) s.put(entries[i][1], entries[i][0]);
        tx.oncomplete = function () { resolve(true); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
    });
  }

  var ops = {
    ping: function () { return db().then(function () { return { pong: true }; }); },
    getFiles: function () { return getAll('files'); },
    putFiles: function (entries) {
      return replaceAll('files', entries).then(function (r) {
        try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) { /* optional */ }
        return r;
      });
    },
    getSaves: function () { return getAll('saves'); },
    putSaves: function (entries) { return replaceAll('saves', entries); },
  };

  window.addEventListener('message', function (ev) {
    var m = ev.data;
    if (!m || m.tfStorage !== 1 || !m.op || !ev.source || !ops[m.op]) return;
    if (!allowed(ev.origin)) return;
    var reply = function (msg) {
      msg.tfStorage = 1; msg.id = m.id;
      try { ev.source.postMessage(msg, ev.origin); } catch (e) { /* frame gone */ }
    };
    Promise.resolve()
      .then(function () { return ops[m.op](m.data); })
      .then(function (result) { reply({ result: result }); }, function (err) { reply({ error: String((err && err.message) || err) }); });
  });
})();
