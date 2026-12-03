// Gamepad safety layer, installed before the engine loads.
//
// The engine (SDL2 on Emscripten) reads controllers straight from navigator.getGamepads() and the
// gamepadconnected/gamepaddisconnected events, with no checks. Bluetooth controllers trip it up:
//  * they drop out and reconnect for a moment (radio hiccups, power saving), sometimes at a different
//    index, and the engine's device list goes stale or gets changed mid-update;
//  * many report a non-"standard" layout: extra axes and buttons, a D-pad hat on an axis with values
//    outside -1..1, or missing/NaN values.
// This layer gives the engine a stable, clean view instead: at most 4 pads, each in a fixed slot,
// always 4 axes (-1..1) and 17 buttons in the standard layout. A pad that drops out stays in its
// slot (with nothing pressed) for a few seconds, so a quick reconnect is invisible to the game.
// Connect/disconnect events reach the engine only from here, never while it is reading the pads.

const SLOTS = 4;
const AXES = 4;
const BUTTONS = 17;
const GRACE_MS = 3000; // how long a dropped pad keeps its slot

const nav = navigator;
const realGetGamepads = typeof nav.getGamepads === 'function' ? nav.getGamepads.bind(nav) : null;

if (realGetGamepads) {
  const slots = new Array(SLOTS).fill(null); // { id, realIndex, lostAt, snap }
  const view = new Array(SLOTS).fill(null);  // what the engine sees
  const pending = [];                        // events waiting to be sent to the engine
  let flushScheduled = false;
  const SYNTHETIC = Symbol('tf-gamepad');

  const clampAxis = (v) => (Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0);
  const readButton = (b) => {
    if (b == null) return { pressed: false, touched: false, value: 0 };
    if (typeof b === 'number') { const v = Number.isFinite(b) ? Math.max(0, Math.min(1, b)) : 0; return { pressed: v > 0.5, touched: v > 0, value: v }; }
    const v = Number.isFinite(b.value) ? Math.max(0, Math.min(1, b.value)) : (b.pressed ? 1 : 0);
    return { pressed: !!b.pressed, touched: !!(b.touched ?? b.pressed), value: v };
  };

  // Many non-standard pads report the D-pad as one "hat" axis: -1 = up, then clockwise in steps of
  // 2/7, and a value outside -1..1 when nothing is pressed.
  function hatToDpad(v) {
    if (!Number.isFinite(v) || Math.abs(v) > 1.05) return null; // neutral
    const dir = Math.round((v + 1) * 3.5) % 8; // 0 up, 1 up-right, 2 right, ... 7 up-left
    return {
      up: dir === 7 || dir === 0 || dir === 1,
      right: dir >= 1 && dir <= 3,
      down: dir >= 3 && dir <= 5,
      left: dir >= 5 && dir <= 7,
    };
  }
  function findHatAxis(gp) {
    if (gp.mapping === 'standard' || !gp.axes) return -1;
    if (gp.axes.length > 9) return 9; // where Chrome puts it for most HID pads
    return -1;
  }

  function snapshot(gp, slot, now) {
    const axes = [];
    for (let i = 0; i < AXES; i++) axes.push(clampAxis(gp.axes ? gp.axes[i] : 0));
    const buttons = [];
    for (let i = 0; i < BUTTONS; i++) buttons.push(readButton(gp.buttons ? gp.buttons[i] : null));
    const hat = findHatAxis(gp);
    if (hat >= 0) {
      const d = hatToDpad(gp.axes[hat]);
      if (d) {
        const set = (i, on) => { if (on) buttons[i] = { pressed: true, touched: true, value: 1 }; };
        set(12, d.up); set(13, d.down); set(14, d.left); set(15, d.right);
      }
    }
    return {
      id: String(gp.id || 'Gamepad').slice(0, 60),
      index: slot,
      connected: true,
      mapping: 'standard',
      timestamp: now,
      axes,
      buttons,
    };
  }
  function neutral(snap, now) {
    return {
      ...snap,
      timestamp: now,
      axes: new Array(AXES).fill(0),
      buttons: Array.from({ length: BUTTONS }, () => ({ pressed: false, touched: false, value: 0 })),
    };
  }

  function queue(type, snap) {
    pending.push({ type, snap });
    if (!flushScheduled) { flushScheduled = true; setTimeout(flush, 0); }
  }
  // Runs as its own task, so the engine never gets a device event while it is polling the pads.
  function flush() {
    flushScheduled = false;
    while (pending.length) {
      const { type, snap } = pending.shift();
      const ev = new Event(type);
      Object.defineProperty(ev, 'gamepad', { value: type === 'gamepaddisconnected' ? { ...snap, connected: false } : snap });
      ev[SYNTHETIC] = true;
      try { window.dispatchEvent(ev); } catch (e) { console.warn('gamepad event failed', e); }
    }
  }

  function sync() {
    const now = performance.now();
    let real = [];
    try { real = Array.from(realGetGamepads() || []); } catch { real = []; }
    const seen = new Array(SLOTS).fill(false);

    for (const gp of real) {
      if (!gp || gp.connected === false) continue;
      let s = slots.findIndex((x, i) => x && !seen[i] && x.realIndex === gp.index && x.id === gp.id);
      if (s < 0) s = slots.findIndex((x, i) => x && !seen[i] && x.lostAt != null && x.id === gp.id); // came back
      let added = false;
      if (s < 0) {
        s = slots.findIndex((x) => !x);
        if (s < 0) continue; // more than 4 pads: ignore the extras
        slots[s] = { id: gp.id };
        added = true;
      }
      const slot = slots[s];
      seen[s] = true;
      slot.realIndex = gp.index;
      slot.lostAt = null;
      try { slot.snap = snapshot(gp, s, now); } catch { slot.snap = slot.snap ? neutral(slot.snap, now) : null; }
      if (!slot.snap) { slots[s] = null; continue; }
      if (added) queue('gamepadconnected', slot.snap);
    }

    // Controllers this page reads itself (Joy-Con 2 over Web Bluetooth, see joycon2.js).
    let virtual = [];
    try { virtual = (globalThis.__tfVirtualPads && globalThis.__tfVirtualPads()) || []; } catch { virtual = []; }
    for (const vp of virtual) {
      let s = slots.findIndex((x, i) => x && !seen[i] && x.realIndex === vp.key);
      let added = false;
      if (s < 0) {
        s = slots.findIndex((x) => !x);
        if (s < 0) continue;
        slots[s] = { id: vp.id };
        added = true;
      }
      const slot = slots[s];
      seen[s] = true;
      slot.realIndex = vp.key;
      slot.lostAt = null;
      try { slot.snap = snapshot({ id: vp.id, mapping: 'standard', axes: vp.axes, buttons: vp.buttons }, s, now); } catch { continue; }
      if (added) queue('gamepadconnected', slot.snap);
    }

    for (let s = 0; s < SLOTS; s++) {
      const slot = slots[s];
      if (!slot || seen[s]) continue;
      if (slot.lostAt == null) {
        slot.lostAt = now;
        slot.snap = neutral(slot.snap, now); // let go of everything while it's away
      } else if (now - slot.lostAt > GRACE_MS) {
        slots[s] = null;
        queue('gamepaddisconnected', slot.snap);
      }
    }

    for (let s = 0; s < SLOTS; s++) view[s] = slots[s] ? slots[s].snap : null;
    return view;
  }

  // The engine samples pads through this.
  Object.defineProperty(nav, 'getGamepads', { configurable: true, writable: true, value: () => sync().slice() });

  // Swallow the browser's own events (ours replace them) and resync. Capture listeners on window run
  // before the engine's, which are registered later without capture.
  const onReal = (ev) => {
    if (ev[SYNTHETIC]) return;
    ev.stopImmediatePropagation();
    sync();
  };
  window.addEventListener('gamepadconnected', onReal, true);
  window.addEventListener('gamepaddisconnected', onReal, true);

  // Keep noticing drop-outs and expiring them even when the game isn't polling.
  setInterval(sync, 250);
}
