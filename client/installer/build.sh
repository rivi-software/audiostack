#!/usr/bin/env bash
# Builds the Windows installer: client/dist/AudioStack-Link-Setup-<version>.exe
#
#   ./build.sh && installer/build.sh                  from the client folder
#   VERSION=1.2.0 ./build.sh && VERSION=1.2.0 installer/build.sh
#
# The installer holds dist/audiostack-link.exe, which ../build.sh makes, and
# the ffmpeg named in installer/ffmpeg.env. That ffmpeg is downloaded once and
# kept in client/.cache.
#
# Needs makensis (the package is called nsis), curl and unzip. Without
# makensis the script runs itself in a Debian container.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="${VERSION:-0.1.0}"
VERSION="${VERSION#v}"
PUBLISHER="${PUBLISHER:-AudioStack}"
NSIS_IMAGE="${NSIS_IMAGE:-debian:trixie-slim}"
DIST=dist
STAGE="$DIST/installer"
CACHE=.cache/ffmpeg

die() { echo "$*" >&2; exit 1; }

[ -f "$DIST/audiostack-link.exe" ] || die "dist/audiostack-link.exe is missing. Run ./build.sh first, with the same VERSION."
[ -f "$DIST/LICENSES.txt" ] || die "dist/LICENSES.txt is missing. Run ./build.sh first."

if ! command -v makensis >/dev/null 2>&1; then
  command -v docker >/dev/null 2>&1 || die "makensis was not found, and neither was docker. Install NSIS (apt install nsis, brew install makensis) and run this again."
  echo "No local makensis, building in a ${NSIS_IMAGE} container."
  exec docker run --rm \
    -v "$PWD":/src -w /src \
    -e VERSION="$VERSION" -e PUBLISHER="$PUBLISHER" \
    "$NSIS_IMAGE" sh -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq nsis curl unzip ca-certificates >/dev/null && installer/build.sh'
fi

# Windows wants the version as four numbers. 1.2.0-rc.1 becomes 1.2.0.0.
core="${VERSION%%[-+]*}"
[[ "$core" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "VERSION must look like 1.2.0 or 1.2.0-rc.1, not \"$VERSION\"."
quad="$core.0"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

# ---------- ffmpeg ----------

# shellcheck source=ffmpeg.env
. installer/ffmpeg.env
zip="$CACHE/$FFMPEG_SHA256.zip"
# The cache can come from another CI run, so a cached zip is checked like a
# download. A zip that does not match is thrown away and downloaded again.
if [ -f "$zip" ] && [ "$(sha256 "$zip")" != "$FFMPEG_SHA256" ]; then
  echo "The cached ${zip##*/} does not match installer/ffmpeg.env; downloading it again."
  rm -f "$zip"
fi
if [ ! -f "$zip" ]; then
  mkdir -p "$CACHE"
  echo "Downloading ${FFMPEG_URL##*/}"
  curl -fL --retry 3 --retry-delay 5 -sS -o "$zip.part" "$FFMPEG_URL"
  actual="$(sha256 "$zip.part")"
  if [ "$actual" != "$FFMPEG_SHA256" ]; then
    rm -f "$zip.part"
    die "The ffmpeg download does not match installer/ffmpeg.env.
  expected $FFMPEG_SHA256
  received $actual"
  fi
  mv "$zip.part" "$zip"
fi

rm -rf "$STAGE"
mkdir -p "$STAGE"
unzip -q -j "$zip" '*/bin/ffmpeg.exe' '*/LICENSE.txt' -d "$STAGE"
mv "$STAGE/LICENSE.txt" "$STAGE/ffmpeg-LICENSE.txt"

# ffmpeg keeps the options it was built with as text inside the exe. A build
# without these two cannot stream: SRT is the connection, Opus the default codec.
for option in --enable-libsrt --enable-libopus; do
  grep -a -q -e "$option" "$STAGE/ffmpeg.exe" || die "The ffmpeg in installer/ffmpeg.env was built without $option. Choose another build."
done

# ---------- the other files ----------

cp "$DIST/audiostack-link.exe" installer/audiostack-link.ico "$STAGE/"
# Windows opens a .txt file with a double-click, and has nothing for .md.
cp README.md "$STAGE/README.txt"

ffmpeg_name="${FFMPEG_URL##*/}"
ffmpeg_name="${ffmpeg_name%.zip}"
{
  cat "$DIST/LICENSES.txt"
  printf '\n\n================================================================\n'
  printf 'FFmpeg (ffmpeg.exe)\n'
  printf '================================================================\n\n'
  cat <<NOTICE
ffmpeg.exe is a separate program that AudioStack Link starts. It is FFmpeg
(https://ffmpeg.org), in the build $ffmpeg_name
from https://github.com/BtbN/FFmpeg-Builds, unchanged:

  $FFMPEG_URL

That name holds the FFmpeg version and the commit of the source code it was
built from. The source code is at https://github.com/FFmpeg/FFmpeg, and the
scripts that built it, with the libraries it includes, are at
https://github.com/BtbN/FFmpeg-Builds.

You may replace ffmpeg.exe with another FFmpeg build that includes libsrt.

FFmpeg is licensed as follows.

NOTICE
  cat "$STAGE/ffmpeg-LICENSE.txt"
} > "$STAGE/LICENSES.txt"
rm "$STAGE/ffmpeg-LICENSE.txt"

# ---------- the installer ----------

out="$DIST/AudioStack-Link-Setup-$VERSION.exe"
rm -f "$out"
echo "Building $out (takes a minute: ffmpeg is large)"
makensis -V2 -WX \
  -DVERSION="$VERSION" -DVERSION_QUAD="$quad" -DPUBLISHER="$PUBLISHER" \
  -DSRC="$PWD/$STAGE" -DOUT="$PWD/$out" \
  installer/audiostack-link.nsi

echo
echo "Done: $out ($(( $(wc -c < "$out") / 1048576 )) MB)"
