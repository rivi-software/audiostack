#!/bin/sh
# Creates .env for docker compose: asks for the host names and generates the
# secrets. Safe to run again: existing values are kept.
#
#   scripts/setup.sh
#   scripts/setup.sh --stream-domain stream.example.com [--admin-domain admin.example.com] [--email you@example.com] [--tls internal]
#
# --registry NAME --version TAG: use prebuilt images instead of building them.
# Empty values go back to building.
#
# Without an admin domain the dashboard is served on the stream domain at port 8443.
set -eu
cd "$(dirname "$0")/.."

STREAM_DOMAIN_ARG=""
ADMIN_DOMAIN_ARG=""
EMAIL_ARG=""
TLS_ARG=""
REGISTRY_ARG="" REGISTRY_GIVEN=0
VERSION_ARG="" VERSION_GIVEN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --stream-domain) STREAM_DOMAIN_ARG=$2; shift 2 ;;
    --admin-domain) ADMIN_DOMAIN_ARG=$2; shift 2 ;;
    --email) EMAIL_ARG=$2; shift 2 ;;
    --tls) TLS_ARG=$2; shift 2 ;;
    --registry) REGISTRY_ARG=$2 REGISTRY_GIVEN=1; shift 2 ;;
    --version) VERSION_ARG=$2 VERSION_GIVEN=1; shift 2 ;;
    -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

# .env holds secrets: create it readable by its owner only, and close an
# existing one before any secret goes in.
umask 077
[ -f .env ] || cp .env.example .env
chmod 600 .env

# Value of KEY in .env ("" when missing or empty).
get() {
  sed -n "s/^$1=//p" .env | tail -n 1
}

# Set KEY=value in .env, replacing an existing (possibly commented) line.
put() {
  key=$1
  value=$2
  tmp=$(mktemp)
  if grep -q "^#\{0,1\}$key=" .env; then
    awk -v key="$key" -v value="$value" '
      !done && ($0 ~ "^#?" key "=") { print key "=" value; done = 1; next }
      { print }
    ' .env > "$tmp"
  else
    cat .env > "$tmp"
    printf '%s=%s\n' "$key" "$value" >> "$tmp"
  fi
  cat "$tmp" > .env
  rm -f "$tmp"
}

secret() {
  LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 40
}

# ask KEY "question" given-on-command-line
ask() {
  key=$1
  question=$2
  given=$3
  current=$(get "$key")
  case "$current" in *example.com) current="" ;; esac
  if [ -n "$given" ]; then
    put "$key" "$given"
  elif [ -t 0 ]; then
    printf '%s [%s]: ' "$question" "${current:-none}"
    read -r answer
    [ -n "$answer" ] && put "$key" "$answer"
    [ -z "$answer" ] && [ -n "$current" ] && put "$key" "$current"
  fi
  return 0
}

# Short enough to type, without characters that look alike.
setup_code() {
  raw=$(LC_ALL=C tr -dc 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' < /dev/urandom | head -c 12)
  printf '%s-%s-%s' "$(printf '%s' "$raw" | cut -c1-4)" "$(printf '%s' "$raw" | cut -c5-8)" "$(printf '%s' "$raw" | cut -c9-12)"
}

ask STREAM_DOMAIN "Host name for streams (e.g. stream.example.com)" "$STREAM_DOMAIN_ARG"
ask ADMIN_DOMAIN "Host name for the dashboard (empty: use the stream host name at port 8443)" "$ADMIN_DOMAIN_ARG"
ask ACME_EMAIL "E-mail address for the certificate authority (optional)" "$EMAIL_ARG"
[ -n "$TLS_ARG" ] && put TLS_MODE "$TLS_ARG"
[ "$REGISTRY_GIVEN" -eq 0 ] || put AUDIOSTACK_REGISTRY "$REGISTRY_ARG"
[ "$VERSION_GIVEN" -eq 0 ] || put AUDIOSTACK_VERSION "$VERSION_ARG"

for key in ENGINE_TOKEN UPDATER_TOKEN ICECAST_SOURCE_PASSWORD ICECAST_ADMIN_PASSWORD ICECAST_RELAY_PASSWORD; do
  [ -n "$(get "$key")" ] || put "$key" "$(secret)"
done
[ -n "$(get SETUP_CODE)" ] || put SETUP_CODE "$(setup_code)"
chmod 600 .env

stream=$(get STREAM_DOMAIN)
admin=$(get ADMIN_DOMAIN)
case "$stream" in
  ""|*example.com) echo "STREAM_DOMAIN is not set yet. Edit .env or run this script again." >&2; exit 1 ;;
esac
case "$admin" in
  *example.com) echo "ADMIN_DOMAIN still holds the example value. Empty it or set a real host name." >&2; exit 1 ;;
esac

port=$(get ADMIN_PORT)
if [ -z "$admin" ] || [ "$admin" = "$stream" ]; then
  dashboard="https://$stream:${port:-8443}"
else
  dashboard="https://$admin"
fi

echo ".env is ready."
echo "  Streams:    https://$stream  (and http://$stream for players without TLS)"
echo "  Dashboard:  $dashboard"
echo "  First run:  $dashboard/?setup=$(get SETUP_CODE)"
echo "  HTTPS:      $(get TLS_MODE)"
if [ -n "$(get AUDIOSTACK_REGISTRY)" ]; then
  echo "Next: docker compose pull && docker compose up -d"
else
  echo "Next: docker compose up -d --build"
fi
