#!/usr/bin/env bash
# Builds everything a release of AudioStack Link holds, into client/dist/release:
#
#   AudioStack-Link-Setup-<version>.exe              Windows x64 installer, ffmpeg included
#   audiostack-link-<version>-linux-amd64.tar.gz     the command line program
#   audiostack-link-<version>-linux-arm64.tar.gz
#   audiostack-link-<version>-macos-arm64.tar.gz
#   audiostack-link-<version>-macos-amd64.tar.gz
#   SHA256SUMS.txt
#
#   VERSION=1.2.0 ./release.sh
#
# The release workflow runs this, and so does every CI run, so that a release
# never is the first time it is tried. See build.sh and installer/build.sh for
# what it needs.
set -euo pipefail
cd "$(dirname "$0")"

VERSION="${VERSION:?Set VERSION, for example: VERSION=1.2.0 ./release.sh}"
export VERSION="${VERSION#v}"
PLATFORMS="linux/amd64 linux/arm64 darwin/arm64 darwin/amd64"

TARGETS="windows/amd64 $PLATFORMS" ./build.sh
installer/build.sh

rm -rf dist/release dist/pack
mkdir -p dist/release
cp "dist/AudioStack-Link-Setup-$VERSION.exe" dist/release/

for platform in $PLATFORMS; do
  os="${platform%/*}"
  arch="${platform#*/}"
  label="$os"
  [ "$os" = darwin ] && label=macos
  name="audiostack-link-$VERSION-$label-$arch"
  mkdir -p "dist/pack/$name"
  cp "dist/audiostack-link-$os-$arch" "dist/pack/$name/audiostack-link"
  cp README.md dist/LICENSES.txt "dist/pack/$name/"
  # COPYFILE_DISABLE keeps the tar of macOS from adding "._" files.
  COPYFILE_DISABLE=1 tar -C dist/pack -czf "dist/release/$name.tar.gz" "$name"
done
rm -rf dist/pack

(
  cd dist/release
  if command -v sha256sum >/dev/null 2>&1; then sha256sum -- *; else shasum -a 256 -- *; fi > ../SHA256SUMS.txt
  mv ../SHA256SUMS.txt .
)

echo
echo "Release files:"
ls -l dist/release
