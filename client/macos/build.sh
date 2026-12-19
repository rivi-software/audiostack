#!/usr/bin/env bash
# Builds the macOS app of AudioStack Link: a universal "AudioStack Link.app"
# for Apple silicon and Intel, with ffmpeg inside, in a disk image.
#
#   VERSION=1.2.0 macos/build.sh      dist/release-macos/AudioStack-Link-1.2.0-macOS.dmg
#
# It must run on a Mac with Go and the Xcode command line tools: the menu
# bar icon needs cgo. It needs curl and unzip too, which macOS has.
#
# The app is signed ad hoc, which is all an Apple silicon Mac requires. With
# SIGN_IDENTITY set to a "Developer ID Application" certificate in the
# keychain it is signed with that instead, ready for notarization.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="${VERSION:-0.1.0}"
VERSION="${VERSION#v}"
SIGN_IDENTITY="${SIGN_IDENTITY:-}"
APP_NAME="AudioStack Link"
BUNDLE_ID=software.rivi.audiostack-link
MIN_MACOS=13.0
OUT=dist/release-macos
WORK=dist/macos
CACHE=.cache/ffmpeg-macos

[ "$(uname -s)" = Darwin ] || { echo "macos/build.sh must run on macOS." >&2; exit 1; }
command -v go >/dev/null || { echo "Go was not found. Install it from https://go.dev/dl/." >&2; exit 1; }
xcrun --find clang >/dev/null 2>&1 || { echo "The Xcode command line tools are missing: xcode-select --install" >&2; exit 1; }

# shellcheck source=ffmpeg.env
. macos/ffmpeg.env

rm -rf "$WORK" "$OUT"
mkdir -p "$WORK/bin" "$OUT" "$CACHE"

# ---------- the program, for both kinds of Mac ----------

export MACOSX_DEPLOYMENT_TARGET="$MIN_MACOS"
export CGO_CFLAGS="-mmacosx-version-min=$MIN_MACOS"
export CGO_LDFLAGS="-mmacosx-version-min=$MIN_MACOS"
for arch in arm64 amd64; do
  echo "Building the program for $arch (version $VERSION)"
  CGO_ENABLED=1 GOOS=darwin GOARCH="$arch" go build -trimpath \
    -ldflags "-s -w -X main.version=$VERSION" -o "$WORK/bin/audiostack-link-$arch" .
done
lipo -create -output "$WORK/bin/audiostack-link" "$WORK/bin/audiostack-link-arm64" "$WORK/bin/audiostack-link-amd64"

# ---------- ffmpeg ----------

fetch() { # fetch <arch> <url> <sha256>
  local zip="$CACHE/ffmpeg-$FFMPEG_VERSION-$1.zip"
  if [ ! -f "$zip" ] || [ "$(shasum -a 256 "$zip" | cut -d' ' -f1)" != "$3" ]; then
    echo "Downloading ffmpeg $FFMPEG_VERSION for $1"
    curl -fsSL --retry 3 -o "$zip.part" "$2"
    mv "$zip.part" "$zip"
  fi
  local got
  got="$(shasum -a 256 "$zip" | cut -d' ' -f1)"
  if [ "$got" != "$3" ]; then
    echo "The ffmpeg download for $1 has checksum $got, macos/ffmpeg.env says $3. Refusing it." >&2
    exit 1
  fi
  mkdir -p "$WORK/ffmpeg-$1"
  unzip -q -o "$zip" -d "$WORK/ffmpeg-$1"
}
fetch arm64 "$FFMPEG_ARM64_URL" "$FFMPEG_ARM64_SHA256"
fetch amd64 "$FFMPEG_AMD64_URL" "$FFMPEG_AMD64_SHA256"
lipo -create -output "$WORK/bin/ffmpeg" "$WORK/ffmpeg-arm64/ffmpeg" "$WORK/ffmpeg-amd64/ffmpeg"

# Check what the program needs, with the half that runs on this Mac.
"$WORK/bin/ffmpeg" -hide_banner -protocols 2>/dev/null | sed -n '/^Output:/,$p' | grep -qx '  srt' \
  || { echo "This ffmpeg has no SRT output." >&2; exit 1; }
for enc in libopus aac mp2 s302m flac; do
  "$WORK/bin/ffmpeg" -hide_banner -encoders 2>/dev/null | grep -q " $enc " \
    || { echo "This ffmpeg has no $enc encoder." >&2; exit 1; }
done
"$WORK/bin/ffmpeg" -hide_banner -devices 2>/dev/null | grep -q avfoundation \
  || { echo "This ffmpeg cannot capture audio (no avfoundation)." >&2; exit 1; }

# ---------- licences ----------

# build.sh writes dist/LICENSES.txt: this program and its Go packages.
TARGETS=darwin/arm64 ./build.sh >/dev/null
{
  cat dist/LICENSES.txt
  printf '\n\n================================================================\n'
  printf 'ffmpeg %s\n' "$FFMPEG_VERSION"
  printf '================================================================\n\n'
  cat <<NOTE
The app includes ffmpeg, in "$APP_NAME.app/Contents/MacOS/ffmpeg". It is a
separate program that AudioStack Link runs; it is not part of AudioStack Link.
It is the static build of FFmpeg $FFMPEG_VERSION by Martin Riedl,
https://ffmpeg.martin-riedl.de, for Apple silicon and for Intel, joined into one
file. It is licensed under the GNU General Public License, version 3, which
follows.

Source code:
  FFmpeg:                         https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz
  The script that built it, and
  the libraries it includes:      https://git.martin-riedl.de/ffmpeg/build-script
  The exact builds:               $FFMPEG_ARM64_URL
                                  $FFMPEG_AMD64_URL

NOTE
  cat macos/gpl-3.0.txt
} > "$WORK/LICENSES.txt"

# ---------- the app ----------

APP="$WORK/stage/$APP_NAME.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$WORK/bin/audiostack-link" "$WORK/bin/ffmpeg" "$APP/Contents/MacOS/"
cp macos/AppIcon.icns "$APP/Contents/Resources/"
cp "$WORK/LICENSES.txt" "$APP/Contents/Resources/"

# Bundle versions must be numbers: 1.2.0-rc.1 becomes 1.2.0.
SHORT="$(printf '%s' "$VERSION" | sed -E 's/^([0-9]+(\.[0-9]+){0,2}).*/\1/')"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>CFBundleDisplayName</key>
	<string>$APP_NAME</string>
	<key>CFBundleExecutable</key>
	<string>audiostack-link</string>
	<key>CFBundleIconFile</key>
	<string>AppIcon</string>
	<key>CFBundleIdentifier</key>
	<string>$BUNDLE_ID</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>$APP_NAME</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>$SHORT</string>
	<key>CFBundleVersion</key>
	<string>$SHORT</string>
	<key>AudioStackLinkVersion</key>
	<string>$VERSION</string>
	<key>LSMinimumSystemVersion</key>
	<string>$MIN_MACOS</string>
	<!-- A menu bar app: no Dock icon, no menu bar of its own. -->
	<key>LSUIElement</key>
	<true/>
	<!-- It streams in the background: App Nap would slow it down. -->
	<key>NSAppSleepDisabled</key>
	<true/>
	<key>NSHighResolutionCapable</key>
	<true/>
	<key>NSMicrophoneUsageDescription</key>
	<string>AudioStack Link sends the sound of the input you choose to your AudioStack server.</string>
	<key>NSHumanReadableCopyright</key>
	<string>AudioStack Link by RIVI Software</string>
</dict>
</plist>
PLIST
plutil -lint "$APP/Contents/Info.plist" >/dev/null

if [ -n "$SIGN_IDENTITY" ]; then
  echo "Signing with $SIGN_IDENTITY"
  # The hardened runtime that notarization asks for blocks the microphone
  # unless the app says it uses it.
  cat > "$WORK/entitlements.plist" <<ENT
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>com.apple.security.device.audio-input</key><true/></dict></plist>
ENT
  codesign --force --timestamp --options runtime --entitlements "$WORK/entitlements.plist" \
    --sign "$SIGN_IDENTITY" "$APP/Contents/MacOS/ffmpeg"
  codesign --force --timestamp --options runtime --entitlements "$WORK/entitlements.plist" \
    --sign "$SIGN_IDENTITY" "$APP"
else
  echo "Signing ad hoc"
  codesign --force --sign - "$APP/Contents/MacOS/ffmpeg"
  codesign --force --sign - "$APP"
fi
codesign --verify --strict "$APP"

# ---------- the disk image ----------

cp README.md "$WORK/stage/README.md"
cp "$WORK/LICENSES.txt" "$WORK/stage/LICENSES.txt"
ln -s /Applications "$WORK/stage/Applications"
DMG="$OUT/AudioStack-Link-$VERSION-macOS.dmg"
hdiutil create -quiet -volname "$APP_NAME $VERSION" -srcfolder "$WORK/stage" -fs HFS+ -format UDZO -ov "$DMG"
( cd "$OUT" && shasum -a 256 -- *.dmg > SHA256SUMS-macos.txt )

echo
echo "Done:"
ls -l "$OUT"
