#!/bin/sh
# Works out the dashboard address and the Caddyfile's tls line, then starts Caddy.
set -eu

: "${STREAM_DOMAIN:?STREAM_DOMAIN is not set}"

# The dashboard gets its own origin, so that nothing served from the public
# stream host can ever act on a logged-in operator's behalf: either its own
# host name, or the stream host name on another port.
if [ -z "${ADMIN_DOMAIN:-}" ] || [ "$ADMIN_DOMAIN" = "$STREAM_DOMAIN" ]; then
  ADMIN_SITE="https://$STREAM_DOMAIN:${ADMIN_PORT:-8443}"
  # Nothing to redirect: this name never occurs in a request.
  ADMIN_REDIRECT_HOST="dashboard-redirect.invalid"
else
  ADMIN_SITE="https://$ADMIN_DOMAIN"
  ADMIN_REDIRECT_HOST="$ADMIN_DOMAIN"
fi
export ADMIN_SITE ADMIN_REDIRECT_HOST

case "${TLS_MODE:-letsencrypt}" in
  internal)
    # Self-signed, from Caddy's own local certificate authority.
    TLS_DIRECTIVE="tls internal"
    ;;
  letsencrypt)
    # Automatic HTTPS is Caddy's default; the address is optional.
    case "${ACME_EMAIL:-}" in
      "") TLS_DIRECTIVE="" ;;
      *[!A-Za-z0-9@._+-]*) echo "ACME_EMAIL does not look like an e-mail address" >&2; exit 1 ;;
      *@*) TLS_DIRECTIVE="tls $ACME_EMAIL" ;;
      *) echo "ACME_EMAIL does not look like an e-mail address" >&2; exit 1 ;;
    esac
    ;;
  *)
    echo "TLS_MODE must be \"letsencrypt\" or \"internal\", not \"$TLS_MODE\"" >&2
    exit 1
    ;;
esac
export TLS_DIRECTIVE

if [ "${1:-}" = "validate" ]; then
  exec caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
fi
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
