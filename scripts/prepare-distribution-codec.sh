#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
root=$(pwd)
source=third-party/lame
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
emcc --version | head -n 1 | grep -F '4.0.21 (d6f42310010ddec0753a69bab01a4b33aae255b7)'
cp "$source/lame-3.100-build-source.tar.gz" "$source/rebuild-lame.sh" "$work/"
cp "$source/packages/mp3-encoder/src/lame-bridge.c" "$work/"
(cd "$work" && sh rebuild-lame.sh)
(
  cd "$work/out"
  echo '258652fbf046878077ff8dc2e2e54f3b55d8d22be8db50c34e1f0670e0bf5191  studio.wasm' | sha256sum -c
)
mkdir -p public/codec public/licenses/sources
cp "$work/out/lame.mjs" "$work/out/studio.wasm" public/codec/
cp "$work/lame-bridge.c" "$work/lame-3.100-build-source.tar.gz" "$work/rebuild-lame.sh" public/licenses/sources/
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$root/$source" -czf public/licenses/sources/mp3-wrapper-source.tar.gz packages shared
