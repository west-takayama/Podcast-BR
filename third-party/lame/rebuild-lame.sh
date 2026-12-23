#!/bin/sh
set -eu
# Activate Emscripten SDK 4.0.21 before running. Execute with sh from this directory.
test "2256d4baa734933cc8e19a8e774861a15e237b6efda53b4227916e35e3dd0dab" = "$(sha256sum lame-3.100-build-source.tar.gz | cut -d ' ' -f 1)"
tar -xf lame-3.100-build-source.tar.gz
(cd lame-3.100 && emconfigure ./configure CFLAGS="-DNDEBUG -DNO_STDIO -O3 -msimd128" --disable-dependency-tracking --disable-shared --disable-gtktest --disable-analyzer-hooks --disable-decoder --disable-frontend && emmake make -j2)
mkdir -p lib out
cp lame-3.100/include/lame.h lame-3.100/libmp3lame/.libs/libmp3lame.a lib/
emcc lame-bridge.c -Ilib lib/libmp3lame.a -s MODULARIZE=1 -s EXPORT_ES6=1 -s ALLOW_MEMORY_GROWTH=1 -s ENVIRONMENT=web,worker -s EXPORTED_RUNTIME_METHODS=cwrap,HEAPU8 -s EXPORTED_FUNCTIONS=_malloc,_free -msimd128 -O3 -o out/studio.mjs
mv out/studio.mjs out/lame.mjs
