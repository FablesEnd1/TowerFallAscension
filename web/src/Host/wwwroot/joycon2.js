// Nintendo Switch 2 Joy-Con (L/R) and Pro Controller 2 over Web Bluetooth.
//
// Browsers don't show these controllers through the Gamepad API, so this page talks to them over
// Bluetooth LE directly and hands their input to gamepads.js, which gives it to the game as an
// ordinary controller. Protocol details come from community reverse engineering (libjoy2 and
// joycon2pc, both open source); nothing here is from Nintendo.
//
// Each Joy-Con on its own is one player, held sideways. With "pair" on, a left + right Joy-Con
// together act as one controller.

const SERVICE = 'ab7de9be-89fe-49ad-828f-118f09df7fd0';
const COMMAND = '649d4ac9-8eb7-4e6c-af44-1ea54fe5f005';   // write without response
const COMMON_INPUT = 'ab7de9be-89fe-49ad-828f-118f09df7fd2';
const MODEL_INPUT = {                                      // per-model input reports (63 bytes)
  L: 'cc1bbbb5-7354-4d32-a716-a81cb241a32a',
  R: 'd5a9e01e-2ffc-4cca-b20c-8b67142bf442',
  Pro: '7492866c-ec3e-4619-8258-32755ffcc0f8',
};
const NINTENDO_COMPANY_ID = 0x0553;
const DEBUG = new URLSearchParams(location.search).has('jcdebug');

const supported = !!(navigator.bluetooth && navigator.bluetooth.requestDevice);
const pads = new Map(); // uid -> pad
let nextUid = 1;
let pairMode = localStorage.getItem('tf-joycon-pair') === '1';
const listeners = new Set();
const changed = () => listeners.forEach((f) => { try { f(); } catch (e) { console.warn(e); } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (dv) => Array.from(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength), (b) => b.toString(16).padStart(2, '0')).join(' ');

function kindFromName(name) {
  const n = String(name || '').toLowerCase(); // some controllers don't give the browser a name
  if (/\(l\)|\bleft\b/.test(n)) return 'L';
  if (/\(r\)|\bright\b/.test(n)) return 'R';
  if (n.includes('pro')) return 'Pro';
  return null;
}

// ---------- Report decoding -> one logical state ----------
function emptyState() {
  return { up: 0, down: 0, left: 0, right: 0, l: 0, zl: 0, minus: 0, l3: 0, capture: 0, slL: 0, srL: 0,
    a: 0, b: 0, x: 0, y: 0, r: 0, zr: 0, plus: 0, r3: 0, home: 0, c: 0, slR: 0, srR: 0,
    lstick: null, rstick: null, battery: null };
}
const stick = (dv, o) => {
  if (dv.byteLength < o + 3) return null;
  const b0 = dv.getUint8(o), b1 = dv.getUint8(o + 1), b2 = dv.getUint8(o + 2);
  const x = b0 | ((b1 & 0x0f) << 8), y = (b1 >> 4) | (b2 << 4);
  if ((x === 0 && y === 0) || (x === 0x7ff && y === 0x7ff) || (x === 0xfff && y === 0xfff)) return null;
  return [x, y];
};
const bit = (v, m) => ((v & m) ? 1 : 0);
function leftBits(s, v) { s.down = bit(v, 1); s.right = bit(v, 2); s.left = bit(v, 4); s.up = bit(v, 8); s.l = bit(v, 0x10); s.zl = bit(v, 0x20); s.minus = bit(v, 0x40); s.l3 = bit(v, 0x80); }
function rightBits(s, v) { s.b = bit(v, 1); s.a = bit(v, 2); s.y = bit(v, 4); s.x = bit(v, 8); s.r = bit(v, 0x10); s.zr = bit(v, 0x20); s.plus = bit(v, 0x40); s.r3 = bit(v, 0x80); }

// Per-model reports (libjoy2): [0]=counter [1]=power [2..4]=buttons [5..]=sticks
function decodeModel(kind, dv) {
  if (dv.byteLength >= 64) dv = new DataView(dv.buffer, dv.byteOffset + 1, dv.byteLength - 1); // report id included
  if (dv.byteLength < 8) return null;
  const s = emptyState();
  const p = dv.getUint8(1);
  s.battery = Math.min(9, (p >> 2) & 0x0f);
  const b2 = dv.getUint8(2), b3 = dv.getUint8(3), b4 = dv.getUint8(4);
  if (kind === 'L') {
    leftBits(s, b2); s.capture = bit(b3, 1); s.srL = bit(b3, 0x40); s.slL = bit(b3, 0x80);
    s.lstick = stick(dv, 5);
  } else if (kind === 'R') {
    rightBits(s, b2); s.home = bit(b3, 1); s.c = bit(b3, 0x10); s.slR = bit(b3, 0x40); s.srR = bit(b3, 0x80);
    s.rstick = stick(dv, 5);
  } else {
    rightBits(s, b2); leftBits(s, b3);
    s.home = bit(b4, 1); s.capture = bit(b4, 2); s.c = bit(b4, 0x10);
    s.lstick = stick(dv, 5); s.rstick = stick(dv, 8);
  }
  return s;
}

// Common report (joycon2pc): 32-bit buttons at 4..7, sticks at 10..15.
function decodeCommon(dv) {
  let o = dv.byteLength && dv.getUint8(0) === 0xa1 ? 1 : 0;
  if (dv.byteLength < o + 16 || dv.getUint8(o) === 0x21) return null; // too short, or a command reply
  const v = dv.getUint32(o + 4, true);
  const s = emptyState();
  s.y = bit(v, 1 << 0); s.x = bit(v, 1 << 1); s.b = bit(v, 1 << 2); s.a = bit(v, 1 << 3);
  s.srR = bit(v, 1 << 4); s.slR = bit(v, 1 << 5); s.r = bit(v, 1 << 6); s.zr = bit(v, 1 << 7);
  s.minus = bit(v, 1 << 8); s.plus = bit(v, 1 << 9); s.r3 = bit(v, 1 << 10); s.l3 = bit(v, 1 << 11);
  s.home = bit(v, 1 << 12); s.capture = bit(v, 1 << 13); s.c = bit(v, 1 << 14);
  s.down = bit(v, 1 << 16); s.up = bit(v, 1 << 17); s.right = bit(v, 1 << 18); s.left = bit(v, 1 << 19);
  s.srL = bit(v, 1 << 20); s.slL = bit(v, 1 << 21); s.l = bit(v, 1 << 22); s.zl = bit(v, 1 << 23);
  s.lstick = stick(dv, o + 10); s.rstick = stick(dv, o + 13);
  return s;
}

// ---------- Stick calibration (self-learning: centre from the first reading, range grows) ----------
function makeCal() { return { cx: null, cy: null, minX: 0, maxX: 0, minY: 0, maxY: 0 }; }
// Learn from every report. The centre is the first reading if it looks untouched (near the middle of
// the 12-bit range); otherwise the nominal middle. The range only grows.
function learnStick(cal, raw) {
  if (!raw) return;
  const [x, y] = raw;
  if (cal.cx == null) {
    const near = (v) => Math.abs(v - 2048) < 450;
    cal.cx = near(x) ? x : 2048; cal.cy = near(y) ? y : 2048;
    cal.minX = cal.cx - 1000; cal.maxX = cal.cx + 1000; cal.minY = cal.cy - 1000; cal.maxY = cal.cy + 1000;
  }
  cal.minX = Math.min(cal.minX, x); cal.maxX = Math.max(cal.maxX, x);
  cal.minY = Math.min(cal.minY, y); cal.maxY = Math.max(cal.maxY, y);
}
function normStick(cal, raw) {
  if (!raw || cal.cx == null) return [0, 0];
  const [x, y] = raw;
  let nx = x >= cal.cx ? (x - cal.cx) / (cal.maxX - cal.cx) : (x - cal.cx) / (cal.cx - cal.minX);
  let ny = y >= cal.cy ? (y - cal.cy) / (cal.maxY - cal.cy) : (y - cal.cy) / (cal.cy - cal.minY);
  const mag = Math.hypot(nx, ny);
  if (mag < 0.18) return [0, 0];                       // deadzone
  const k = Math.min(1, (mag - 0.18) / 0.82) / mag;    // rescale outside the deadzone
  return [nx * k, ny * k];                             // y: up is positive
}

// ---------- Turning logical state into a standard-layout gamepad ----------
// Standard layout: 0 A(bottom) 1 B(right) 2 X(left) 3 Y(top) 4 LB 5 RB 6 LT 7 RT 8 back 9 start
// 10 L3 11 R3 12-15 D-pad up/down/left/right 16 home. Axes: 0/1 left stick, 2/3 right stick (+y = down).
function standardPad(buttons, axes) {
  return { axes, buttons: buttons.map((on) => ({ pressed: !!on, touched: !!on, value: on ? 1 : 0 })) };
}
function sidewaysLeft(s, cal) {
  const [x, y] = normStick(cal, s.lstick);
  // Held sideways (rail away from you): stick on the left; D-pad buttons become the face buttons.
  return standardPad([
    s.down, s.left, s.up, s.right, s.slL, s.srL, s.l, s.zl, 0, s.minus, s.l3, 0, 0, 0, 0, 0, s.capture,
  ], [-y, -x, 0, 0]);
}
function sidewaysRight(s, cal) {
  const [x, y] = normStick(cal, s.rstick);
  return standardPad([
    s.a, s.x, s.b, s.y, s.slR, s.srR, s.r, s.zr, s.c, s.plus, s.r3, 0, 0, 0, 0, 0, s.home,
  ], [y, x, 0, 0]);
}
function fullPad(s, calL, calR) {
  const [lx, ly] = normStick(calL, s.lstick);
  const [rx, ry] = normStick(calR, s.rstick);
  // Nintendo positions: B bottom, A right, Y left, X top.
  return standardPad([
    s.b, s.a, s.y, s.x, s.l, s.r, s.zl, s.zr, s.minus, s.plus, s.l3, s.r3, s.up, s.down, s.left, s.right, s.home,
  ], [lx, -ly, rx, -ry]);
}
function merge(a, b) {
  const s = emptyState();
  for (const k of Object.keys(s)) if (typeof s[k] === 'number') s[k] = (a[k] || b[k]) ? 1 : 0;
  s.lstick = a.lstick || b.lstick; s.rstick = b.rstick || a.rstick;
  return s;
}

// Called by gamepads.js every time the game reads its controllers.
function virtualPads() {
  const live = [...pads.values()].filter((p) => p.connected && p.state);
  const out = [];
  const used = new Set();
  if (pairMode) {
    const L = live.filter((p) => p.kind === 'L'), R = live.filter((p) => p.kind === 'R');
    for (let i = 0; i < Math.min(L.length, R.length); i++) {
      const l = L[i], r = R[i];
      used.add(l); used.add(r);
      out.push({ key: `jc-${l.uid}+${r.uid}`, id: 'Joy-Con 2 (L+R)', ...fullPad(merge(l.state, r.state), l.calL, r.calR) });
    }
  }
  for (const p of live) {
    if (used.has(p)) continue;
    const pad = p.kind === 'L' ? sidewaysLeft(p.state, p.calL)
      : p.kind === 'R' ? sidewaysRight(p.state, p.calR)
        : fullPad(p.state, p.calL, p.calR);
    out.push({ key: `jc-${p.uid}`, id: p.name, ...pad });
  }
  return out;
}
globalThis.__tfVirtualPads = virtualPads;

// ---------- Bluetooth ----------
async function write(p, bytes) {
  if (!p.cmd) return;
  const data = new Uint8Array(bytes);
  try {
    if (p.cmd.writeValueWithoutResponse) await p.cmd.writeValueWithoutResponse(data);
    else await p.cmd.writeValue(data);
  } catch (e) { if (DEBUG) console.warn('[joycon] write failed', e); }
}
function ledMask(slot) { return [0x01, 0x03, 0x07, 0x0f][slot % 4]; }
async function setLed(p) {
  const slot = [...pads.values()].filter((x) => x.connected).indexOf(p);
  await write(p, [0x09, 0x91, 0x01, 0x07, 0x00, 0x08, 0x00, 0x00, ledMask(Math.max(0, slot)), 0, 0, 0, 0, 0, 0, 0]);
}

const hooked = new WeakSet();
function stageError(stage, e) {
  const err = new Error(String((e && e.message) || e || 'unknown error'));
  err.name = (e && e.name) || 'Error'; err.stage = stage; err.cause = e;
  return err;
}
function setName(p) {
  const known = { L: 'Joy-Con 2 (L)', R: 'Joy-Con 2 (R)', Pro: 'Pro Controller 2' };
  p.name = (p.lockedKind && known[p.kind]) || p.device.name || 'Joy-Con 2';
}

async function setup(p) {
  p.status = 'connecting…'; changed();
  // Chrome's first GATT connect often fails with "Unknown error"/NetworkError; retry, spaced out
  // (the controller refuses rapid retries for a while).
  let server = null, lastError = null;
  for (let attempt = 1; attempt <= 4 && !server; attempt++) {
    try {
      server = await p.device.gatt.connect();
    } catch (e) {
      lastError = e;
      if (DEBUG) console.warn(`[joycon] connect attempt ${attempt} failed`, e);
      if (attempt < 4) { p.status = `connecting… (try ${attempt + 1} of 4)`; changed(); await sleep(1200 * attempt); }
    }
  }
  if (!server) throw stageError('connect', lastError);
  let svc;
  try { svc = await server.getPrimaryService(SERVICE); } catch (e) { throw stageError('service', e); }
  try { p.cmd = await svc.getCharacteristic(COMMAND); } catch { p.cmd = null; }

  // Prefer the per-model input report; fall back to the common one. If the controller didn't say
  // which model it is (no name) and has more than one per-model report, listen to all of them and
  // keep the one that actually sends data (see onReport).
  const found = [];
  for (const k of ['L', 'R', 'Pro']) {
    try { found.push({ kind: k, ch: await svc.getCharacteristic(MODEL_INPUT[k]) }); } catch { /* not this model */ }
  }
  let channels = found.filter((c) => c.kind === p.kind);
  if (!channels.length) channels = found;
  if (channels.length) {
    p.layout = 'model';
    if (channels.length === 1) { p.kind = channels[0].kind; p.lockedKind = p.kind; } else p.lockedKind = null;
  } else {
    channels = [{ kind: p.kind || 'Pro', ch: await svc.getCharacteristic(COMMON_INPUT) }];
    p.layout = 'common'; p.kind = channels[0].kind; p.lockedKind = p.kind;
  }
  p.channels = channels;
  setName(p);

  let subscribed = 0; lastError = null;
  for (const c of channels) {
    if (!hooked.has(c.ch)) {
      hooked.add(c.ch);
      c.ch.addEventListener('characteristicvaluechanged', (ev) => onReport(p, ev.target.value, c));
    }
    for (let attempt = 1; ; attempt++) {
      try { await c.ch.startNotifications(); subscribed++; break; } catch (e) { lastError = e; if (attempt >= 3) break; await sleep(250 * attempt); }
    }
  }
  if (!subscribed) throw stageError('notify', lastError || new Error('the controller would not send input'));

  if (p.layout === 'common') {
    // Some controllers only send real button data on this report after a read like this one.
    await write(p, [0x21, 0x01, 0x00, 0x10, 0x00, 0x18, 0x00, 0x00, 0xd0, 0x3d, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00]);
  }
  // Turn on buttons + sticks, then light this player's LEDs.
  await write(p, [0x0c, 0x91, 0x01, 0x02, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00]);
  await sleep(500);
  await write(p, [0x0c, 0x91, 0x01, 0x04, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00]);
  p.connected = true; p.retries = 0; p.status = 'connected';
  for (const x of pads.values()) if (x.connected) setLed(x);
  changed();

  // Idle controllers go to sleep; poke them now and then.
  clearInterval(p.keepalive);
  p.keepalive = setInterval(() => { if (p.connected) setLed(p); }, 30000);
  // Warn if nothing arrives.
  setTimeout(() => { if (p.connected && !p.reports) { p.status = 'connected, but no input yet — press a button'; changed(); } }, 3000);
}

function onReport(p, dv, channel) {
  if (channel && p.lockedKind == null) {
    // First report on one of several candidate channels: that tells us the model. Stop the others.
    p.lockedKind = p.kind = channel.kind;
    for (const c of p.channels || []) if (c !== channel) c.ch.stopNotifications().catch(() => {});
    p.channels = [channel];
    setName(p); changed();
  } else if (channel && channel.kind !== p.lockedKind) {
    return;
  }
  p.reports = (p.reports || 0) + 1;
  if (DEBUG && (p.reports < 5 || p.reports % 60 === 0)) console.log(`[joycon ${p.name} ${p.layout}] ${dv.byteLength}B: ${hex(dv)}`);
  let s = null;
  try { s = p.layout === 'model' ? decodeModel(p.kind, dv) : decodeCommon(dv); } catch (e) { if (DEBUG) console.warn(e); }
  if (!s) return;
  learnStick(p.calL, s.lstick); learnStick(p.calR, s.rstick);
  p.state = s;
  if (s.battery != null && s.battery !== p.battery) { p.battery = s.battery; changed(); }
  if (p.status !== 'connected') { p.status = 'connected'; changed(); }
}

async function onDisconnected(p) {
  p.connected = false; p.state = null; clearInterval(p.keepalive);
  if (p.forgotten) return;
  // Reconnect with backoff (the controller refuses rapid retries).
  while (!p.forgotten && p.retries < 6) {
    const wait = 1000 * 2 ** p.retries; p.retries++;
    p.status = `disconnected — retrying in ${Math.round(wait / 1000)} s`; changed();
    await sleep(wait);
    if (p.forgotten) return;
    try { await setup(p); return; } catch (e) { if (DEBUG) console.warn('[joycon] reconnect failed', e); }
  }
  p.status = 'disconnected (press "Connect" to add it again)'; changed();
}

export async function connectJoyCon() {
  if (!supported) throw new Error('This browser has no Web Bluetooth. Use Chrome or Edge (ChromeOS, Windows, macOS or Android).');
  const base = {
    filters: [
      { namePrefix: 'Joy-Con' },
      { namePrefix: 'Pro Controller' },
      { services: [SERVICE] },
      { manufacturerData: [{ companyIdentifier: NINTENDO_COMPANY_ID }] },
    ],
    optionalServices: [SERVICE],
  };
  let device;
  try {
    device = await navigator.bluetooth.requestDevice(base);
  } catch (e) {
    if (e.name !== 'TypeError') throw e;                     // older Chrome: no manufacturerData filter
    device = await navigator.bluetooth.requestDevice({ ...base, filters: base.filters.slice(0, 3) });
  }
  let p = [...pads.values()].find((x) => x.device === device);
  if (!p) {
    p = { uid: nextUid++, device, kind: kindFromName(device.name), name: device.name || 'Joy-Con 2',
      calL: makeCal(), calR: makeCal(), retries: 0, status: 'connecting…' };
    pads.set(p.uid, p);
    device.addEventListener('gattserverdisconnected', () => onDisconnected(p));
  }
  p.forgotten = false; p.retries = 0;
  try {
    await setup(p);
  } catch (e) {
    p.status = 'could not connect'; changed();
    pads.delete(p.uid); p.forgotten = true;
    try { device.gatt.disconnect(); } catch { /* ignore */ }
    throw e;
  }
  return p;
}

export function disconnectJoyCon(uid) {
  const p = pads.get(uid);
  if (!p) return;
  p.forgotten = true; p.connected = false; clearInterval(p.keepalive);
  try { p.device.gatt.disconnect(); } catch { /* ignore */ }
  pads.delete(uid); changed();
}

export const joycon = {
  supported,
  list: () => [...pads.values()].map((p) => ({ uid: p.uid, name: p.name, kind: p.kind, status: p.status, battery: p.battery, connected: !!p.connected })),
  get pair() { return pairMode; },
  set pair(on) { pairMode = !!on; localStorage.setItem('tf-joycon-pair', on ? '1' : '0'); changed(); },
  onChange: (f) => { listeners.add(f); return () => listeners.delete(f); },
  // for testing
  _decodeModel: decodeModel, _decodeCommon: decodeCommon, _virtualPads: virtualPads, _pads: pads,
};
