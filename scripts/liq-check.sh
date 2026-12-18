#!/bin/sh
# Development helper: type-check .dev/liq/station.liq with the Liquidsoap container image.
cd "$(dirname "$0")/.." || exit 1
container run --rm -v "$PWD/packages/engine/liq:/app/liq" -v "$PWD/.dev:/work" \
  ghcr.io/savonet/liquidsoap:v2.4.7 --check /work/liq/station.liq 2>&1 | grep -v '^\[[0-9]/6\]'
