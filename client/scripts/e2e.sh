#!/usr/bin/env bash
# End-to-end test of AudioStack Link against a real SRT listener.
#
# Run it inside a Linux container that has ffmpeg (with libsrt), curl and jq:
#
#   TARGETS=linux/arm64 ./build.sh          # or linux/amd64
#   docker run --rm -v "$PWD/dist":/dist -v "$PWD/scripts":/scripts debian:trixie-slim sh -c \
#     'apt-get update -qq && apt-get install -y -qq ffmpeg curl jq procps >/dev/null && /scripts/e2e.sh'
#
# The listener is ffmpeg with the same small probe window the AudioStack
# server uses, and with encryption enforced, like the server.
set -u

BIN="${BIN:-$(ls /dist/audiostack-link-linux-* 2>/dev/null | head -1)}"
PORT=9000
PASS='correct horse & battery+staple=100%' # awkward characters on purpose
API=http://127.0.0.1:8765
WORK="$(mktemp -d)"
FAILS=0
CLIENT=""
LISTENER=""

ok()   { printf '  ok    %s\n' "$1"; }
fail() { printf '  FAIL  %s\n' "$1"; FAILS=$((FAILS + 1)); }
step() { printf '\n== %s\n' "$1"; }

cleanup() {
  [ -n "$CLIENT" ] && kill "$CLIENT" 2>/dev/null
  [ -n "$LISTENER" ] && kill "$LISTENER" 2>/dev/null
  pkill -x ffmpeg 2>/dev/null
  # E2E_KEEP=<dir> keeps the logs and recordings, to look into a failure.
  [ -n "${E2E_KEEP:-}" ] && cp -R "$WORK/." "$E2E_KEEP/"
  rm -rf "$WORK"
}
trap cleanup EXIT

api()   { curl -sS -m 5 -X "$1" -H 'Content-Type: application/json' ${3:+-d "$3"} "$API$2"; }
state() { api GET /api/state | jq -r "$1"; }

# wait_for <description> <timeout seconds> <jq filter that must print "true">
wait_for() {
  local what="$1" timeout="$2" filter="$3" i=0
  while [ "$i" -lt $((timeout * 5)) ]; do
    if [ "$(state "$filter" 2>/dev/null)" = "true" ]; then ok "$what"; return 0; fi
    sleep 0.2; i=$((i + 1))
  done
  fail "$what (timed out after ${timeout}s; state: $(state '.status | "\(.state), reconnects \(.reconnects), error: \(.lastError)"'))"
  return 1
}

# listen <seconds> <output.ts> [passphrase]: record what arrives, as it is.
listen() {
  timeout -k 2 $(($1 + 45)) ffmpeg -hide_banner -loglevel error -y \
    -probesize 50000 -analyzeduration 200000 -f mpegts \
    -passphrase "${3:-$PASS}" -enforced_encryption 1 -mode listener \
    -i "srt://0.0.0.0:$PORT" -t "$1" -c copy -f mpegts "$2" 2>"$WORK/listener.log" &
  LISTENER=$!
}

# peak_of <file>: the peak level of a recording, in dBFS.
peak_of() {
  ffmpeg -hide_banner -nostats -i "$1" -af astats=measure_perchannel=none:measure_overall=Peak_level -f null - 2>&1 \
    | sed -n 's/.*Peak level dB: *\(-\{0,1\}[0-9.]*\).*/\1/p' | tail -1
}

# near <value> <low> <high>: low < value < high
near() { [ -n "$1" ] && awk -v v="$1" -v lo="$2" -v hi="$3" 'BEGIN { exit !(v > lo && v < hi) }'; }

# check_recording <file.ts> <expected codec> [expected peak, default -18]
check_recording() {
  local file="$1" want="$2" expect="${3:--18}" info codec rate ch peak
  info="$(ffprobe -v error -select_streams a:0 -show_entries stream=codec_name,sample_rate,channels -of csv=p=0 "$file" 2>/dev/null | head -1)"
  codec="${info%%,*}"; rate="$(echo "$info" | cut -d, -f2)"; ch="$(echo "$info" | cut -d, -f3)"
  if [ "$codec" = "$want" ] && [ "$rate" = "48000" ] && [ "$ch" = "2" ]; then
    ok "listener received $codec, $rate Hz, $ch channels"
  else
    fail "listener received '$info', wanted $want,48000,2"
  fi
  # Decode it and measure: the test tone is 1 kHz at -18 dBFS, plus the gain.
  peak="$(peak_of "$file")"
  if near "$peak" "$((expect - 2))" "$((expect + 2))"; then
    ok "decodes to audio, peak $peak dBFS"
  else
    fail "decoded peak is '$peak' dBFS, wanted about $expect"
  fi
}

[ -x "$BIN" ] || { echo "No client binary found. Build it first: TARGETS=linux/arm64 ./build.sh"; exit 2; }
echo "Client:  $BIN ($("$BIN" version))"
echo "ffmpeg:  $(ffmpeg -hide_banner -version | head -1)"

step "Start with no settings"
"$BIN" run -config "$WORK/config.json" >"$WORK/client.log" 2>&1 &
CLIENT=$!
for _ in $(seq 1 50); do curl -s -m 1 -o /dev/null "$API/api/state" && break; sleep 0.1; done
wait_for "settings page answers, state is stopped" 5 '.status.state == "stopped" and .ready == false and .running == false'
[ "$(state '.ffmpeg.srt')" = "true" ] && ok "ffmpeg with SRT detected: $(state '.ffmpeg.version')" || fail "ffmpeg SRT check: $(state '.ffmpeg')"
[ "$(api GET /api/devices | jq -r '.devices[0].id')" = "test-tone" ] && ok "device list offers the test tone" || fail "device list: $(api GET /api/devices)"

step "Import a connection, choose the test tone"
URL="srt://127.0.0.1:$PORT?passphrase=$(jq -rn --arg p "$PASS" '$p|@uri')&latency=200&streamid=e2e"
api POST /api/import "$(jq -n --arg t "$URL" '{text:$t}')" >/dev/null
api PUT /api/config "$(jq -n --arg d "$WORK/rec" '{device:"test-tone",codec:"opus",bitrateKbps:192,silenceSeconds:2,recordEnabled:true,recordDir:$d,recordFormat:"flac"}')" >/dev/null
wait_for "connection imported, ready to start" 5 '.ready == true and .config.host == "127.0.0.1" and .config.port == 9000 and .config.latencyMs == 200 and .config.passphraseSet == true'
if api GET /api/state | grep -q 'battery'; then fail "the passphrase is visible in /api/state"; else ok "the passphrase is not in /api/state"; fi

step "Server not there yet"
STARTED=$SECONDS
api POST /api/start >/dev/null
wait_for "keeps retrying and says why" 20 '.status.state == "reconnecting" and (.status.lastError | test("Could not connect to 127.0.0.1:9000")) and .running == true'
wait_for "the meters show the input before the connection" 5 '.status.levels.peakL > -18.5 and .status.levels.peakL < -17.5'
wait_for "records although the server is not there" 10 '.status.recording.active == true and .status.recording.error == ""'

step "Server appears"
listen 8 "$WORK/first.ts"
wait_for "state reaches streaming" 20 '.status.state == "streaming" and .status.connectedSince != null'
sleep 1
LV="$(state '.status.levels | "\(.peakL) \(.peakR) \(.rmsL)"')"
if echo "$LV" | awk '{ exit !($1 > -18.5 && $1 < -17.5 && $2 > -18.5 && $2 < -17.5 && $3 > -21.6 && $3 < -20.5) }'; then
  ok "levels reported: peak L/R and RMS L = $LV dBFS"
else
  fail "levels are '$LV', wanted peaks near -18 and RMS near -21"
fi
N="$(curl -sN -m 2 "$API/api/events" 2>/dev/null | grep -c '^event: levels')"
[ "$N" -ge 20 ] && ok "live level events arrive ($N in 2 s)" || fail "only $N level events in 2 s"
wait_for "connection health: sending, quality good, the connection in the history" 5 \
  '.status.health.sendKbps > 150 and .status.health.quality == "good" and .status.health.events[0].kind == "connected" and .status.health.droppedMs == 0'

step "Server goes away, then comes back"
wait "$LISTENER" 2>/dev/null; LISTENER=""
wait_for "notices the lost connection" 20 '.status.state == "reconnecting" and (.status.lastError | test("was lost"))'
check_recording "$WORK/first.ts" opus
sleep 2
wait_for "the recording goes on while the server is gone" 2 '.status.state == "reconnecting" and .status.recording.active == true'
wait_for "the history shows the lost connection, quality is no longer good" 5 \
  '.status.health.quality != "good" and ([.status.health.events[] | select(.kind == "lost")] | length) >= 1'

BEFORE="$(state '.status.reconnects')"
listen 6 "$WORK/second.ts"
wait_for "reconnects by itself" 25 '.status.state == "streaming"'
AFTER="$(state '.status.reconnects')"
if [ "${AFTER:-0}" -ge 1 ] && [ "${AFTER:-0}" -ge "${BEFORE:-0}" ]; then ok "reconnect counter is $AFTER"; else fail "reconnect counter is '$AFTER' (was '$BEFORE')"; fi
wait "$LISTENER" 2>/dev/null; LISTENER=""

for preset in "aac aac 256" "mp2 mp2 384" "pcm s302m 1536" "opus opus 128"; do
  set -- $preset
  step "Codec preset $1"
  listen 6 "$WORK/$1.ts"
  api PUT /api/config "{\"codec\":\"$1\",\"bitrateKbps\":$3}" >/dev/null
  wait_for "streaming with $1" 30 ".status.state == \"streaming\" and .status.codec == \"$1\""
  wait "$LISTENER" 2>/dev/null; LISTENER=""
  check_recording "$WORK/$1.ts" "$2"
done

step "Input processing applies without reconnecting"
# The listener of the step before has just left. Let the program notice
# that first, or its reconnect would be blamed on the gain change.
wait_for "notices that the last listener left" 20 '.status.state != "streaming"'
listen 8 "$WORK/gain.ts"
wait_for "streaming" 25 '.status.state == "streaming"'
BEFORE="$(state '.status.reconnects')"
CHANGE="$(api PUT /api/config '{"inputGainDb":6}' | jq -r '.change')"
[ "$CHANGE" = "live" ] && ok "a gain change is applied live" || fail "a gain change gave '$CHANGE'"
wait_for "the meters show +6 dB" 5 '.status.levels.peakL > -12.5 and .status.levels.peakL < -11.5'
sleep 3
[ "$(state '.status.reconnects')" = "$BEFORE" ] && ok "no reconnect for the gain change" || fail "the gain change reconnected"
wait "$LISTENER" 2>/dev/null; LISTENER=""
# The first seconds are still at 0 dB; the peak is the loudest part.
check_recording "$WORK/gain.ts" opus -12

listen 6 "$WORK/limited.ts"
api PUT /api/config '{"inputGainDb":24,"limiter":true,"channels":"mono"}' >/dev/null
wait_for "streaming" 25 '.status.state == "streaming"'
wait_for "the limiter holds the peaks under -1 dBFS" 5 '.status.levels.peakL > -2 and .status.levels.peakL <= -0.9'
wait "$LISTENER" 2>/dev/null; LISTENER=""
PEAK="$(peak_of "$WORK/limited.ts")"
near "$PEAK" -3 -0.3 && ok "the stream with +24 dB and the limiter peaks at $PEAK dBFS" || fail "limited peak is '$PEAK'"
api PUT /api/config '{"inputGainDb":0,"limiter":false,"channels":"stereo"}' >/dev/null

step "Wrong passphrase on the server"
listen 6 "$WORK/wrong.ts" "a completely different secret"
wait_for "explains that the passphrase was refused" 25 '.status.state == "reconnecting" and (.status.lastError | test("refused the passphrase"))'
kill "$LISTENER" 2>/dev/null; wait "$LISTENER" 2>/dev/null; LISTENER=""

step "Silence warning"
api POST /api/stop >/dev/null
RAN=$((SECONDS - STARTED))
wait_for "stops on request" 5 '.status.state == "stopped" and .running == false'
# Raise the threshold above the test tone, so the -18 dBFS tone counts as silence.
api PUT /api/config '{"silenceSeconds":2,"silenceThresholdDb":-10}' >/dev/null
listen 8 "$WORK/silent.ts"
api POST /api/start >/dev/null
wait_for "streaming" 20 '.status.state == "streaming"'
wait_for "warns that the input is silent, keeps streaming" 10 '.status.silent == true and .status.state == "streaming"'
api PUT /api/config '{"silenceThresholdDb":-50}' >/dev/null
wait "$LISTENER" 2>/dev/null; LISTENER=""

step "The safety recording"
RECORDED="$(ls "$WORK/rec"/*.flac 2>/dev/null | wc -l)"
[ "$RECORDED" -ge 1 ] && ok "$RECORDED recording file(s), named $(ls "$WORK/rec" | head -1)" || fail "no recordings in $WORK/rec"
# The recorder was never restarted for codec, server or gain changes, and it
# went on while the server was gone: the first file covers the whole first
# run, from Start to Stop, without gaps.
DUR="$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$(ls "$WORK/rec"/*.flac | head -1)" 2>/dev/null)"
near "$DUR" "$((RAN - 6))" "$((RAN + 2))" \
  && ok "the first recording holds ${DUR%.*} s of audio; the first run lasted $RAN s" || fail "the first recording holds '$DUR' s, the first run lasted $RAN s"

step "Requests from elsewhere are refused"
CODE="$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: evil.example:8765' "$API/api/state")"
[ "$CODE" = "403" ] && ok "foreign Host header: 403" || fail "foreign Host header: $CODE"
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -H 'Origin: https://evil.example' "$API/api/stop")"
[ "$CODE" = "403" ] && ok "foreign Origin: 403" || fail "foreign Origin: $CODE"
if grep -q 'battery' "$WORK/client.log"; then fail "the passphrase is in the log"; else ok "the passphrase is not in the log"; fi

step "A killed client takes ffmpeg with it"
listen 20 "$WORK/last.ts"
wait_for "streaming" 25 '.status.state == "streaming"'
kill -9 "$CLIENT"; CLIENT=""
sleep 1.5
if pgrep -f 'ffmpeg.*mode caller' >/dev/null; then fail "the ffmpeg sender is still running"; else ok "no ffmpeg sender left behind"; fi
sleep 1
if pgrep -f 'ffmpeg.*pipe:' >/dev/null; then fail "a capture or recorder ffmpeg is still running: $(pgrep -af 'ffmpeg.*pipe:')"; else ok "no capture or recorder ffmpeg left behind"; fi

echo
if [ "$FAILS" -eq 0 ]; then echo "All checks passed."; else echo "$FAILS check(s) failed."; echo "--- client log (tail)"; tail -40 "$WORK/client.log"; fi
exit "$FAILS"
