#!/usr/bin/env bash
# Smoke test of a deployed AudioStack, from the outside, through the reverse proxy.
#
# It needs a fresh installation (no account yet): it creates a temporary admin
# account and a temporary station, plays the emergency file to itself over
# Icecast and HLS, fills the station up to a listener limit, optionally sends
# SRT, and removes the station again.
# The temporary account stays; reset the database afterwards (see the end of
# the output) or keep the account and change its password.
#
#   scripts/smoke-test.sh --stream https://stream.example.com \
#       --dashboard https://stream.example.com:8443 --setup-code ABCD-EFGH-JKLM
#
# Options:
#   --resolve-ip IP    connect to this address instead of resolving the host names
#   --insecure         accept self-signed certificates (TLS_MODE=internal)
#   --ipv6             connect over IPv6 only (checks that IPv6 listeners are
#                      seen with their own address)
#   --srt-sender CMD   command that sends a test tone; it gets the srt:// URL as
#                      its only argument and must keep running (for example a
#                      script around ffmpeg). Without it the SRT part is skipped.
set -uo pipefail

STREAM=""; DASHBOARD=""; CODE=""; RESOLVE_IP=""; INSECURE=0; IPV6=0; SRT_SENDER=""
while [ $# -gt 0 ]; do
  case "$1" in
    --stream) STREAM=${2%/}; shift 2 ;;
    --dashboard) DASHBOARD=${2%/}; shift 2 ;;
    --setup-code) CODE=$2; shift 2 ;;
    --resolve-ip) RESOLVE_IP=$2; shift 2 ;;
    --insecure) INSECURE=1; shift ;;
    --ipv6) IPV6=1; shift ;;
    --srt-sender) SRT_SENDER=$2; shift 2 ;;
    -h|--help) sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
[ -n "$STREAM" ] && [ -n "$DASHBOARD" ] || { echo "--stream and --dashboard are required" >&2; exit 2; }

WORK=$(mktemp -d)
JAR="$WORK/cookies"
SENDER_PID=""
cleanup() {
  [ -n "$SENDER_PID" ] && kill "$SENDER_PID" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

CURL=(curl -sS --max-time 20)
[ "$INSECURE" -eq 1 ] && CURL+=(-k)
[ "$IPV6" -eq 1 ] && CURL+=(-6)
if [ -n "$RESOLVE_IP" ]; then
  for url in "$STREAM" "$DASHBOARD" "${STREAM/https:/http:}"; do
    host=${url#*://}; host=${host%%/*}; name=${host%%:*}
    case "$url" in https://*) port=443 ;; *) port=80 ;; esac
    case "$host" in *:*) port=${host##*:} ;; esac
    CURL+=(--resolve "$name:$port:$RESOLVE_IP")
  done
fi

PASS=0; FAIL=0
ok() { PASS=$((PASS + 1)); printf '  ok    %s\n' "$1"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL  %s%s\n' "$1" "${2:+ -- $2}"; }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected $3, got $2"; fi; }

# json FILE PYTHON_EXPRESSION   (the parsed document is "d")
json() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(eval(sys.argv[2]))' "$1" "$2" 2>/dev/null; }

# api METHOD PATH [JSON]  -> body in $WORK/body, prints the HTTP status
api() {
  local method=$1 path=$2 data=${3:-}
  local args=(-X "$method" -b "$JAR" -c "$JAR" -o "$WORK/body" -w '%{http_code}')
  # The body goes through a file in the private $WORK folder, not curl's
  # command line, which other users of the machine can read: it can hold the
  # admin password and the setup code.
  # "@file" passes a file that is already there.
  if [ -n "$data" ]; then
    if [ "${data:0:1}" != "@" ]; then
      printf '%s' "$data" > "$WORK/request"
      data="@$WORK/request"
    fi
    args+=(-H 'Content-Type: application/json' --data-binary "$data")
  fi
  "${CURL[@]}" "${args[@]}" "$DASHBOARD/api$path"
}

wait_for() { # LABEL TIMEOUT_SECONDS COMMAND...
  local label=$1 timeout=$2; shift 2
  local deadline=$((SECONDS + timeout))
  while [ $SECONDS -lt $deadline ]; do
    if "$@"; then ok "$label"; return 0; fi
    sleep 1
  done
  bad "$label" "not reached within ${timeout}s"
  return 1
}

echo "Dashboard: $DASHBOARD"
echo "Streams:   $STREAM"

echo; echo "HTTPS and routing"
status=$(api GET /session)
check "dashboard answers over HTTPS" "$status" 200
check "fresh installation asks for setup" "$(json "$WORK/body" 'd["setupRequired"]')" True
check "stream host does not serve the dashboard API" "$("${CURL[@]}" -o /dev/null -w '%{http_code}' "$STREAM/api/session")" 404
check "Icecast answers on the stream host" "$("${CURL[@]}" -o /dev/null -w '%{http_code}' "$STREAM/status.xsl")" 200
check "Icecast admin pages are not served on the stream host" "$("${CURL[@]}" -o /dev/null -w '%{http_code}' "$STREAM/admin/stats")" 403
check "source connections are refused on the stream host" "$("${CURL[@]}" -o /dev/null -w '%{http_code}' -X PUT --data-binary x "$STREAM/smoke-test-source")" 403
check "streams are also reachable over plain HTTP" "$("${CURL[@]}" -o /dev/null -w '%{http_code}' "${STREAM/https:/http:}/status.xsl")" 200
if [ "$INSECURE" -eq 0 ]; then
  issuer=$("${CURL[@]}" -v -o /dev/null "$STREAM/status.xsl" 2>&1 | sed -n 's/^\*  issuer: //p' | head -1)
  [ -n "$issuer" ] && ok "certificate is trusted (issuer: $issuer)" || bad "certificate is trusted"
fi

echo; echo "First-run setup"
PASSWORD="smoke-$(LC_ALL=C tr -dc 'a-z0-9' < /dev/urandom | head -c 20)"
# JSON goes through variables: bash 3.2 (macOS) brace-expands inline JSON
# inside a nested command substitution.
if [ "$(json "$WORK/body" 'd.get("setupCodeRequired")')" = "True" ]; then
  payload=$(printf '{"username":"smoketest","password":"%s"}' "$PASSWORD")
  status=$(api POST /setup "$payload")
  check "setup without the code is refused" "$status" 403
fi
payload=$(printf '{"username":"smoketest","password":"%s","setupCode":"%s"}' "$PASSWORD" "$CODE")
status=$(api POST /setup "$payload")
check "temporary admin account created" "$status" 200
status=$(api GET /system)
check "logged in" "$status" 200
if [ "$status" != "200" ]; then
  echo; echo "Cannot continue without a login. $PASS checks passed, $((FAIL)) failed"
  exit 1
fi
check "engine is healthy" "$(json "$WORK/body" 'd["engine"]["ok"]')" True
check "Icecast is healthy" "$(json "$WORK/body" 'd["icecast"]["ok"]')" True
SRT_HOST=$(json "$WORK/body" 'd["srtHost"]')
echo "        Liquidsoap $(json "$WORK/body" 'd["engine"]["liquidsoapVersion"]'), $(json "$WORK/body" 'd["icecast"]["version"]')"

echo; echo "Station"
payload='{"name":"Smoke Test"}'
status=$(api POST /stations "$payload")
check "station created" "$status" 201
if [ "$status" != "201" ]; then
  echo; echo "Cannot continue without a station. $PASS checks passed, $FAIL failed"
  exit 1
fi
SID=$(json "$WORK/body" 'd["id"]'); SLUG=$(json "$WORK/body" 'd["slug"]')
MOUNT=$(json "$WORK/body" '[s["mount"] for s in d["streams"] if s["output"]=="icecast" and s["codec"]=="mp3"][0]')
INPUT_ID=$(json "$WORK/body" 'd["inputs"][0]["id"]')
SRT_PORT=$(json "$WORK/body" 'd["inputs"][0]["port"]'); SRT_PASS=$(json "$WORK/body" 'd["inputs"][0]["passphrase"]')
state() { api GET /status >/dev/null; json "$WORK/body" "d[\"stations\"].get(\"$SID\",{}).get(\"state\")"; }
live() { api GET /status >/dev/null; json "$WORK/body" "(d[\"stations\"].get(\"$SID\",{}).get(\"live\") or {}).get(\"$1\")"; }
is_running() { [ "$(state)" = "running" ]; }
wait_for "station is running" 60 is_running

# A 15 second test tone as WAV, made with Python: no audio tools needed here.
python3 - "$WORK/emergency.wav" <<'PY'
import math, struct, sys, wave
rate = 44100
with wave.open(sys.argv[1], "wb") as out:
    out.setnchannels(2); out.setsampwidth(2); out.setframerate(rate)
    frames = bytearray()
    for n in range(rate * 15):
        value = int(9000 * math.sin(2 * math.pi * 660 * n / rate))
        frames += struct.pack("<hh", value, value)
    out.writeframes(bytes(frames))
PY
code=$("${CURL[@]}" --max-time 120 -b "$JAR" -o "$WORK/body" -w '%{http_code}' -H "Origin: $DASHBOARD" -F "file=@$WORK/emergency.wav;filename=smoke-tone.wav" "$DASHBOARD/api/stations/$SID/fallback")
check "emergency file uploaded" "$code" 200
on_fallback() { [ "$(live active)" = "fallback" ]; }
wait_for "emergency file is on air (no studio connected)" 30 on_fallback

echo; echo "Listening"
"${CURL[@]}" --max-time 6 -A 'AudioStack-smoke-test/1.0' -D "$WORK/h1" -o "$WORK/a1" "$STREAM$MOUNT" 2>/dev/null
bytes=$(wc -c < "$WORK/a1" | tr -d ' ')
[ "$bytes" -gt 60000 ] && ok "Icecast MP3 over HTTPS plays ($bytes bytes in 6 s)" || bad "Icecast MP3 over HTTPS plays" "$bytes bytes"
grep -qi '^content-type: audio/mpeg' "$WORK/h1" && ok "content type is audio/mpeg" || bad "content type is audio/mpeg"
"${CURL[@]}" --max-time 4 -o "$WORK/a2" "${STREAM/https:/http:}$MOUNT" 2>/dev/null
bytes=$(wc -c < "$WORK/a2" | tr -d ' ')
[ "$bytes" -gt 30000 ] && ok "Icecast MP3 over plain HTTP plays ($bytes bytes in 4 s)" || bad "Icecast MP3 over plain HTTP plays" "$bytes bytes"

has_master() { "${CURL[@]}" -o "$WORK/master" -w '%{http_code}' "$STREAM/hls/$SLUG/master.m3u8" 2>/dev/null | grep -q 200 && grep -q 'sid=' "$WORK/master"; }
wait_for "HLS master playlist is served, with a session id per player" 40 has_master
# Playlists may use CRLF line endings.
variant=$(tr -d '\r' < "$WORK/master" | grep -v '^#' | grep . | tail -1)
"${CURL[@]}" -o "$WORK/variant" "$STREAM/hls/$SLUG/$variant"
segment=$(tr -d '\r' < "$WORK/variant" 2>/dev/null | grep -v '^#' | grep . | tail -1)
"${CURL[@]}" -o "$WORK/segment" "$STREAM/hls/$SLUG/$segment" 2>/dev/null
bytes=$(wc -c < "$WORK/segment" 2>/dev/null | tr -d ' '); bytes=${bytes:-0}
[ "$bytes" -gt 5000 ] && ok "HLS segment downloads ($bytes bytes)" || bad "HLS segment downloads" "$bytes bytes ($segment)"

# Stay connected long enough to be counted, then look at how the listener is seen.
"${CURL[@]}" --max-time 45 -A 'AudioStack-smoke-test/1.0' -o /dev/null "$STREAM$MOUNT" 2>/dev/null &
LISTENER=$!
seen() { api GET /listeners/current >/dev/null; [ "$(json "$WORK/body" 'len([l for l in d if l["protocol"]=="icecast"])')" = "1" ]; }
if wait_for "the listener shows up in the dashboard" 40 seen; then
  ip=$(json "$WORK/body" '[l["ip"] for l in d if l["protocol"]=="icecast"][0]')
  case "$ip" in
    172.31.250.*|"") bad "listener is seen with its own address, not the proxy's" "got ${ip:-nothing}" ;;
    *) ok "listener is seen with its own address ($ip)" ;;
  esac
fi
{ kill "$LISTENER"; wait "$LISTENER"; } 2>/dev/null

echo; echo "Listener limit"
# Give the station room for one listener, take that place, and try to be the second.
api GET "/stations/$SID" >/dev/null
python3 - "$WORK/body" "$WORK/limit1" "$WORK/limit0" <<'PY'
import json, sys
station = json.load(open(sys.argv[1]))
for key in ("fallback", "metadataToken", "createdAt", "updatedAt"):
    station.pop(key, None)
for path, limit in ((sys.argv[2], 1), (sys.argv[3], 0)):
    station["maxListeners"] = limit
    with open(path, "w") as out:
        json.dump(station, out)
PY
status=$(api PUT "/stations/$SID" "@$WORK/limit1")
check "a limit of one listener is saved" "$status" 200
"${CURL[@]}" --max-time 60 -A 'AudioStack-smoke-test/1.0' -o /dev/null "$STREAM$MOUNT" 2>/dev/null &
LISTENER=$!
# Icecast takes a few seconds to load the new configuration. Until then it lets everyone in.
second_refused() { [ "$("${CURL[@]}" --max-time 3 -A 'AudioStack-smoke-test-2/1.0' -o /dev/null -w '%{http_code}' "$STREAM$MOUNT" 2>/dev/null)" = "403" ]; }
wait_for "the full station turns a second Icecast listener away (403)" 40 second_refused
check "and an HLS player (503)" "$("${CURL[@]}" -o /dev/null -w '%{http_code}' "$STREAM/hls/$SLUG/master.m3u8")" 503
{ kill "$LISTENER"; wait "$LISTENER"; } 2>/dev/null
status=$(api PUT "/stations/$SID" "@$WORK/limit0")
check "the limit is removed again" "$status" 200

# With --resolve-ip the host names need not exist in DNS; send SRT to the address itself.
[ -n "$RESOLVE_IP" ] && SRT_HOST=$RESOLVE_IP

if [ -n "$SRT_SENDER" ]; then
  echo; echo "SRT studio input"
  $SRT_SENDER "srt://$SRT_HOST:$SRT_PORT?mode=caller&passphrase=$SRT_PASS&pbkeylen=16&latency=300000" >/dev/null 2>&1 &
  SENDER_PID=$!
  on_studio() { [ "$(live active)" = "$INPUT_ID" ]; }
  wait_for "studio is on air over SRT ($SRT_HOST:$SRT_PORT/udp)" 45 on_studio
  { kill "$SENDER_PID"; wait "$SENDER_PID"; } 2>/dev/null; SENDER_PID=""
  wait_for "losing the studio switches back to the emergency file" 30 on_fallback
else
  echo; echo "SRT studio input: skipped (no --srt-sender)"
fi

echo; echo "Updates from the dashboard"
status=$(api GET /updates)
check "the dashboard reaches the updater" "$(json "$WORK/body" 'd["available"]')" True
check "the updater sees every service" "$(json "$WORK/body" '",".join(sorted(s["service"] for s in d["services"]))')" "engine,icecast,proxy,server,updater"
# A check pulls images but restarts nothing. It shows that a job container can
# run Docker Compose on the installation. Whether the registry has the version
# depends on where this runs, so only "it ran" counts here.
status=$(api POST /updates/check '{}')
check "a check for updates starts" "$status" 200
check_done() { api GET /updates >/dev/null && [ "$(json "$WORK/body" 'd["job"]["state"]')" != running ]; }
if wait_for "the check finishes" 180 check_done; then
  check "the check ran Docker Compose" "$(json "$WORK/body" 'any("Pulling the images" in l or "Fetching the code" in l for l in d["job"]["log"])')" True
  echo "        result: $(json "$WORK/body" 'd["job"]["state"] + ((": " + d["job"]["error"]) if d["job"]["error"] else (", %d service(s) to update" % len(d["job"]["result"]["changes"])))')"
fi

echo; echo "Cleanup"
status=$(api DELETE "/stations/$SID")
check "temporary station deleted" "$status" 200

echo
echo "$PASS checks passed, $FAIL failed"
echo "The temporary account \"smoketest\" still exists. To hand over a fresh installation, reset the database:"
echo "  docker compose stop server && docker volume rm audiostack_server-data && docker compose up -d server"
[ "$FAIL" -eq 0 ]
