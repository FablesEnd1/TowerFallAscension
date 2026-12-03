# TowerFall Ascension — web loader

Plays TowerFall Ascension in a desktop browser **using the player's own installed copy**.
The site ships only open-source parts (FNA, SDL2, FNA3D, FAudio and the .NET WebAssembly runtime)
plus a small loader. No game files are hosted.

## How it works

1. The player picks their TowerFall install folder (Windows/GOG/Steam XNA build; Dark World optional).
2. `main.js` copies `TowerFall.exe`, `Content/`, `DarkWorldContent/` and `Workshop/` into the
   in-memory file system. It also keeps a copy in the browser's IndexedDB, and later visits start the game
   from that copy automatically (add `?pick` to the URL to choose a folder instead).
3. `Patcher.cs` rewrites the game assembly **in memory** with Mono.Cecil:
   - XNA 4.0 references → FNA
   - SharpDX DirectInput and WinForms → no-op stubs (`src/Stubs`). Gamepads still work through FNA's
     `GamePad`, which SDL maps to the browser Gamepad API. `gamepads.js` sits in front of that API: it gives
     the engine a fixed 4-slot, standard-layout view, keeps a controller's slot through short Bluetooth
     drop-outs, cleans out-of-range/NaN values and turns a D-pad "hat" axis into D-pad buttons.
   - save directory → `/save`, an IndexedDB-backed folder (synced every 5 s and when the tab is hidden)
   - Switch 2 Joy-Con (L/R) and Pro Controller 2: browsers don't expose them as gamepads, so `joycon2.js`
     connects over Web Bluetooth (Chrome/Edge), decodes their input reports (layout from the open-source
     libjoy2 / joycon2pc projects) and feeds them into `gamepads.js` as standard-layout pads. A lone Joy-Con
     is one player held sideways; an L + R pair can be one controller. `?jcdebug` logs raw reports.
4. FNA renders through FNA3D → WebGL 2 (shaders translated by MojoShader). Audio, including XACT music,
   goes through FAudio → SDL → Web Audio. `requestAnimationFrame` drives `Game.Tick()`.

Patches to upstream code (`patches/`):
- **FNA**: `Game.RunWebBegin()` starts the game without a blocking loop, and `AudioEngine` shares
  SoundEffect's FAudio device, because browsers allow SDL only one audio device.
- **SDL 2.30.9**: removes two `EM_JS_DEPS` lines that conflict with .NET 8's Emscripten 3.1.34 export list.

## Building

Needs the .NET 8 SDK, cmake, make, git and python3 (Linux or macOS; on Windows use WSL).

```sh
./web/build.sh          # output: web/build/site
cd web/build/site && python3 -m http.server 8080
```

The site is served from the prebuilt `docs/` folder (GitHub Pages → Deploy from a branch).
After changing anything under `web/`, rebuild and replace `docs/` with `web/build/site`.
The workflow `.github/workflows/web.yml` checks the build and uploads the result as a `site` artifact.

## Embedding in another site
In an iframe on a different site, browsers partition or block the page's storage, so game files and
saves can't be kept inside the frame. Add the storage relay to the page that holds the iframe:

```html
<script src="https://fablesend1.github.io/TowerFallAscension/tf-storage-relay.js"></script>
```

The game finds it with `postMessage` and keeps its files and saves in that page's (first-party)
storage instead. `towerfall-inabox.html` already includes it. Give the iframe
`allow="fullscreen; gamepad; bluetooth"` for Joy-Cons.

## Known limitations
- Desktop browsers with WebGL 2 (Chrome, Edge, Firefox, Safari 15+). There are no touch controls.
- The level editor's Open/Save dialogs do nothing (there are no WinForms file dialogs in the browser).
- The first load copies ~300 MB into memory, so it can take a few seconds.
- The game's loading step runs in one go (browsers give this runtime one thread), so the loading
  screen briefly freezes.
