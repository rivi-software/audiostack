#!/usr/bin/env bash
# Builds AudioStack Link for Windows into client/dist.
#
#   ./build.sh                  Windows x64 exe
#   VERSION=1.2.0 ./build.sh    with a version number
#   TARGETS="windows/amd64 windows/arm64 linux/amd64" ./build.sh
#
# Uses a local Go when there is one, and a golang container otherwise.
# No C compiler is needed: the program is pure Go.
set -euo pipefail
cd "$(dirname "$0")"

VERSION="${VERSION:-0.1.0}"
TARGETS="${TARGETS:-windows/amd64}"
GO_IMAGE="${GO_IMAGE:-golang:1.27}"
OUT=dist

if ! command -v go >/dev/null 2>&1; then
  if ! command -v docker >/dev/null 2>&1; then
    echo "Neither go nor docker was found. Install Go from https://go.dev/dl/ and run this again." >&2
    exit 1
  fi
  echo "No local Go, building in a ${GO_IMAGE} container."
  exec docker run --rm \
    -v "$PWD":/src -w /src \
    -e VERSION="$VERSION" -e TARGETS="$TARGETS" \
    -e GOFLAGS=-buildvcs=false \
    "$GO_IMAGE" ./build.sh
fi

mkdir -p "$OUT"
for target in $TARGETS; do
  os="${target%/*}"
  arch="${target#*/}"
  flags="-s -w -X main.version=${VERSION}"
  case "$os" in
    windows)
      # A GUI program: a double-click shows the tray icon and no console window.
      flags="$flags -H=windowsgui"
      name="audiostack-link.exe"
      [ "$arch" = "amd64" ] || name="audiostack-link-${arch}.exe"
      ;;
    *)
      name="audiostack-link-${os}-${arch}"
      ;;
  esac
  echo "Building $OUT/$name ($os/$arch, version $VERSION)"
  CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -trimpath -ldflags "$flags" -o "$OUT/$name" .
done

# What a studio PC needs, side by side.
cp scripts/fetch-ffmpeg.ps1 "$OUT/"
cp README.md "$OUT/README.md"

echo
echo "Done. Copy the dist folder to the studio PC, run fetch-ffmpeg.ps1 there once,"
echo "then start audiostack-link.exe."
