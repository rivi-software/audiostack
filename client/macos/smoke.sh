#!/usr/bin/env bash
# Smoke test of the built macOS app: runs the program and the ffmpeg from
# inside "AudioStack Link.app" with the test tone, against an SRT listener
# made with that same ffmpeg, and checks that it streams and records.
#
#   macos/smoke.sh dist/macos/stage/AudioStack\ Link.app
#
# Needs curl and jq. CI runs it after macos/build.sh.
set -u

APP="${1:?Usage: macos/smoke.sh <path to AudioStack Link.app>}"
BIN="$APP/Contents/MacOS/audiostack-link"
FF="$APP/Contents/MacOS/ffmpeg"
PORT=9131
API=http://127.0.0.1:8799
PASS='smoke test passphrase'
WORK="$(mktemp -d)"
FAILS=0
CLIENT=""
LISTENER=""

ok()   { printf '  ok    %s\n' "$1"; }
fail() { printf '  FAIL  %s\n' "$1"; FAILS=$((FAILS + 1)); }
cleanup() {
  [ -n "$CLIENT" ] && kill "$CLIENT" 2>/dev/null
  [ -n "$LISTENER" ] && kill "$LISTENER" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

api()   { curl -sS -m 5 -X "$1" -H 'Content-Type: application/json' ${3:+-d "$3"} "$API$2"; }
state() { api GET /api/state | jq -r "$1"; }
wait_for() {
  local what="$1" timeout="$2" filter="$3" i=0
  while [ "$i" -lt $((timeout * 5)) ]; do
    if [ "$(state "$filter" 2>/dev/null)" = "true" ]; then ok "$what"; return 0; fi
    sleep 0.2; i=$((i + 1))
  done
  fail "$what (state: $(state '.status | "\(.state): \(.lastError)"'))"
  return 1
}

echo "App:    $("$BIN" version)"
echo "ffmpeg: $("$FF" -hide_banner -version | head -1)"
file "$BIN" | grep -q 'arm64' && file "$BIN" | grep -q 'x86_64' && ok "the program is universal" || fail "the program is not universal: $(file "$BIN")"
file "$FF" | grep -q 'arm64' && file "$FF" | grep -q 'x86_64' && ok "ffmpeg is universal" || fail "ffmpeg is not universal: $(file "$FF")"
codesign --verify --strict "$APP" && ok "the app signature is valid" || fail "the app signature is not valid"
plutil -extract NSMicrophoneUsageDescription raw "$APP/Contents/Info.plist" >/dev/null && ok "Info.plist asks for the microphone" || fail "no NSMicrophoneUsageDescription"

"$FF" -hide_banner -loglevel error -y -passphrase "$PASS" -mode listener \
  -i "srt://127.0.0.1:$PORT" -t 6 -c copy -f mpegts "$WORK/got.ts" 2>"$WORK/listener.log" &
LISTENER=$!

# "run" is the console mode: no menu bar icon, which a CI machine may not have.
"$BIN" run -config "$WORK/config.json" -listen 127.0.0.1:8799 >"$WORK/client.log" 2>&1 &
CLIENT=$!
for _ in $(seq 1 50); do curl -s -m 1 -o /dev/null "$API/api/state" && break; sleep 0.1; done

[ "$(state '.ffmpeg.path')" = "$(cd "$(dirname "$FF")" && pwd -P)/ffmpeg" ] && ok "uses the ffmpeg inside the app" || fail "ffmpeg in use: $(state '.ffmpeg.path')"
api POST /api/import "$(jq -n --arg t "srt://127.0.0.1:$PORT?passphrase=$(jq -rn --arg p "$PASS" '$p|@uri')" '{text:$t}')" >/dev/null
api PUT /api/config "$(jq -n --arg d "$WORK/rec" '{device:"test-tone", recordEnabled:true, recordDir:$d}')" >/dev/null
api POST /api/start >/dev/null
wait_for "streams the test tone" 20 '.status.state == "streaming" and .status.health.sendKbps > 0'
wait_for "records it" 10 '.status.recording.active == true'
wait "$LISTENER" 2>/dev/null; LISTENER=""
SIZE="$(stat -f %z "$WORK/got.ts" 2>/dev/null || echo 0)"
[ "$SIZE" -gt 50000 ] && ok "the listener received $SIZE bytes" || fail "the listener received $SIZE bytes"
api POST /api/stop >/dev/null
wait_for "stops" 5 '.status.state == "stopped"'
REC="$(ls "$WORK/rec"/*.flac 2>/dev/null | head -1)"
if [ -n "$REC" ] && "$FF" -v error -i "$REC" -f null - 2>/dev/null; then ok "the recording decodes: $(basename "$REC")"; else fail "no valid recording in $WORK/rec"; fi

echo
if [ "$FAILS" -eq 0 ]; then echo "All checks passed."; else echo "$FAILS check(s) failed."; tail -30 "$WORK/client.log"; fi
exit "$FAILS"
