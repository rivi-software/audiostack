#!/usr/bin/env bash
# Builds AudioStack Link for Windows into client/dist.
#
#   ./build.sh                  Windows x64 exe
#   VERSION=1.2.0 ./build.sh    with a version number
#   TARGETS="windows/amd64 windows/arm64 linux/amd64" ./build.sh
#
# Uses a local Go when there is one, and a golang container otherwise.
# No C compiler is needed: the program is pure Go.
#
# This gives the bare program. installer/build.sh turns it into the Windows
# installer, and release.sh builds everything a release holds.
set -euo pipefail
cd "$(dirname "$0")"

VERSION="${VERSION:-0.1.0}"
VERSION="${VERSION#v}"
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
    -v "$PWD/..":/src -w /src/client \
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

# The licences of the Go packages inside the program. They ask to be passed on
# with it.
go mod download
{
  printf 'AudioStack Link\n'
  printf '================================================================\n\n'
  cat ../LICENSE
  printf '\n\nAudioStack Link includes the following open source software.\n'
  go list -m -f '{{if not .Main}}{{.Path}} {{.Version}} {{.Dir}}{{end}}' all | while read -r module version dir; do
    [ -n "$dir" ] || continue
    for file in "$dir"/LICENSE*; do
      [ -f "$file" ] || continue
      printf '\n\n================================================================\n'
      printf '%s %s\n' "$module" "$version"
      printf '================================================================\n\n'
      cat "$file"
    done
  done
} > "$OUT/LICENSES.txt"

# For a Windows PC without the installer: the script that fetches ffmpeg.
cp scripts/fetch-ffmpeg.ps1 "$OUT/"
cp README.md "$OUT/README.md"

echo
echo "Done. For Windows, make the installer next: installer/build.sh"
