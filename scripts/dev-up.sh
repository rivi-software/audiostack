#!/bin/sh
# Development helper for macOS with Apple `container`: starts Icecast, the
# engine and the controller with state under .dev/. Production uses
# docker-compose.yml instead.
#   scripts/dev-up.sh          start (keeps state)
#   scripts/dev-up.sh --fresh  wipe state first
cd "$(dirname "$0")/.." || exit 1
ROOT=$PWD
container rm -f as-icecast as-engine as-server >/dev/null 2>&1
if [ "$1" = "--fresh" ]; then
  rm -rf .dev/iceconfig .dev/icefallback .dev/engine-data .dev/hls .dev/media .dev/server-data
fi
mkdir -p .dev/iceconfig .dev/icefallback .dev/engine-data .dev/hls .dev/media .dev/server-data
chmod -R a+rwX .dev/iceconfig .dev/icefallback .dev/engine-data .dev/hls .dev/media .dev/server-data

container run -d --name as-icecast \
  -e ICECAST_SOURCE_PASSWORD=devsource -e ICECAST_ADMIN_PASSWORD=devadmin \
  -v "$ROOT/.dev/iceconfig:/config" -v "$ROOT/.dev/icefallback:/usr/local/share/icecast-kh/web/fallback" \
  as-icecast:dev >/dev/null
container run -d --name as-engine \
  -e ENGINE_TOKEN=devtoken \
  -v "$ROOT/.dev/engine-data:/data" -v "$ROOT/.dev/hls:/hls" -v "$ROOT/.dev/media:/media" -v "$ROOT/.dev/icefallback:/icecast-fallback" \
  as-engine:dev >/dev/null
sleep 3
ICE=$(scripts/cip.sh as-icecast)
ENG=$(scripts/cip.sh as-engine)
container run -d --name as-server -w /src \
  -e ENGINE_URL="http://$ENG:9100" -e ENGINE_TOKEN=devtoken \
  -e ICECAST_URL="http://$ICE:8000" -e ICECAST_HOST="$ICE" \
  -e ICECAST_SOURCE_PASSWORD=devsource -e ICECAST_ADMIN_PASSWORD=devadmin \
  -e DATA_DIR=/src/.dev/server-data -e MEDIA_DIR=/src/.dev/media -e ICECAST_CONFIG_DIR=/src/.dev/iceconfig \
  -e WEB_DIR=/src/packages/web/dist -e SRT_HOST="$ENG" -e PUBLIC_STREAM_URL="http://$ICE:8000" \
  -e ICECAST_TRUSTED_PROXIES="" ${POSTHOG_TEST_ENV:-} \
  -v "$ROOT:/src" as-serverdev:dev bun packages/server/src/index.ts >/dev/null
sleep 3
echo "icecast=$ICE engine=$ENG server=$(scripts/cip.sh as-server)"
