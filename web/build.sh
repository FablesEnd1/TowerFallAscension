#!/usr/bin/env bash
# Builds the TowerFall web loader into web/build/site.
# Requires: .NET 8 SDK, cmake, make, git, python3. Installs the wasm-tools workload if missing
# and uses the Emscripten toolchain that ships with it, so its version always matches .NET's.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD="$HERE/build"
DEPS="$BUILD/deps"
FNA_TAG="24.12"
SDL_TAG="release-2.30.9"
JOBS="$(nproc 2>/dev/null || echo 4)"
mkdir -p "$DEPS"
# web/global.json pins the .NET 8 SDK (its wasm toolchain is what this build targets).
cd "$HERE"
dotnet --version

# ---- Emscripten from the .NET workload ------------------------------------------------------
dotnet workload list | grep -q '^wasm-tools ' || dotnet workload install wasm-tools
EMSDK_PACK=""
for root in "${DOTNET_ROOT:-}" "$HOME/.dotnet" "$(dirname "$(readlink -f "$(command -v dotnet)")")"; do
  [ -n "$root" ] && [ -d "$root/packs" ] || continue
  cand="$(ls -d "$root"/packs/Microsoft.NET.Runtime.Emscripten.*.Sdk.* 2>/dev/null | head -1 || true)"
  if [ -n "$cand" ]; then EMSDK_PACK="$cand"; PACKS="$root/packs"; break; fi
done
[ -n "$EMSDK_PACK" ] || { echo "Could not find the Emscripten pack from the wasm-tools workload" >&2; exit 1; }
E="$(ls -d "$EMSDK_PACK"/*/tools | head -1)"
NODE="$(ls "$PACKS"/Microsoft.NET.Runtime.Emscripten.*.Node.*/*/tools/bin/node | head -1)"
CACHE_SRC="$(ls -d "$PACKS"/Microsoft.NET.Runtime.Emscripten.*.Cache.*/*/tools/emscripten/cache | head -1)"
mkdir -p "$BUILD/emcache"
[ -d "$BUILD/emcache/sysroot" ] || cp -r "$CACHE_SRC"/. "$BUILD/emcache/"
cat > "$BUILD/em_config.py" <<CFG
LLVM_ROOT = '$E/bin'
BINARYEN_ROOT = '$E'
NODE_JS = '$NODE'
CACHE = '$BUILD/emcache'
CFG
export EM_CONFIG="$BUILD/em_config.py"
export PATH="$E/emscripten:$E/bin:$PATH"
emcc --version | head -1

# ---- Sources ------------------------------------------------------------------------------
if [ ! -d "$DEPS/FNA" ]; then
  git clone --depth 1 --branch "$FNA_TAG" --recurse-submodules --shallow-submodules https://github.com/FNA-XNA/FNA "$DEPS/FNA"
  git -C "$DEPS/FNA" apply "$HERE/patches/fna-$FNA_TAG.patch"
fi
if [ ! -d "$DEPS/SDL2" ]; then
  git clone --depth 1 --branch "$SDL_TAG" https://github.com/libsdl-org/SDL "$DEPS/SDL2"
  git -C "$DEPS/SDL2" apply "$HERE/patches/sdl-${SDL_TAG#release-}.patch"
fi

# ---- Native libraries (static, linked into dotnet.native.wasm) -----------------------------
build_cmake() { # name srcdir extra-args...
  local name="$1" src="$2"; shift 2
  mkdir -p "$DEPS/build-$name"
  (cd "$DEPS/build-$name" && emcmake cmake "$src" -DCMAKE_BUILD_TYPE=Release "$@" >/dev/null && emmake make -j"$JOBS" >/dev/null)
}
build_cmake SDL2 "$DEPS/SDL2" -DSDL_SHARED=OFF -DSDL_STATIC=ON -DSDL_TEST=OFF -DSDL_THREADS=OFF \
  -DCMAKE_INSTALL_PREFIX="$DEPS/sdl2-install"
(cd "$DEPS/build-SDL2" && make install >/dev/null)
SDL_ARGS=(-DBUILD_SHARED_LIBS=OFF -DSDL2_INCLUDE_DIRS="$DEPS/sdl2-install/include/SDL2" -DSDL2_LIBRARIES="$DEPS/sdl2-install/lib/libSDL2.a")
build_cmake FNA3D "$DEPS/FNA/lib/FNA3D" "${SDL_ARGS[@]}"
build_cmake FAudio "$DEPS/FNA/lib/FAudio" "${SDL_ARGS[@]}" -DBUILD_UTILS=OFF -DBUILD_TESTS=OFF

# .NET matches P/Invoke library names ("SDL2", "FNA3D", "FAudio") against archive file names.
mkdir -p "$DEPS/link"
cp "$DEPS/sdl2-install/lib/libSDL2.a" "$DEPS/link/SDL2.a"
cp "$DEPS/build-FNA3D/libFNA3D.a"     "$DEPS/link/FNA3D.a"
cp "$DEPS/build-FNA3D/libmojoshader.a" "$DEPS/link/mojoshader.a"
cp "$DEPS/build-FAudio/libFAudio.a"   "$DEPS/link/FAudio.a"

# ---- Web app ------------------------------------------------------------------------------
rm -rf "$BUILD/publish" "$BUILD/site"
dotnet publish "$HERE/src/Host/TowerFallWeb.csproj" -c Release -o "$BUILD/publish" -p:DepsDir="$DEPS"
cp -r "$BUILD/publish/wwwroot" "$BUILD/site"
cp "$HERE/THIRD-PARTY-NOTICES.md" "$BUILD/site/"
touch "$BUILD/site/.nojekyll"
echo "Site ready in $BUILD/site ($(du -sh "$BUILD/site" | cut -f1))"
