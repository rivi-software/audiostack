# AudioStack engine: Liquidsoap plus the agent that supervises one Liquidsoap
# process per station and serves HLS. Build context: repository root.
ARG LIQUIDSOAP_VERSION=2.4.7
ARG BUN_VERSION=1

FROM oven/bun:${BUN_VERSION} AS build
WORKDIR /src
COPY package.json bun.lock ./
COPY packages/shared/package.json packages/shared/
COPY packages/engine/package.json packages/engine/
COPY packages/server/package.json packages/server/
COPY packages/updater/package.json packages/updater/
COPY packages/web/package.json packages/web/
RUN bun install --frozen-lockfile --filter @audiostack/engine --filter @audiostack/shared
COPY packages/shared packages/shared
COPY packages/engine packages/engine
RUN bun build packages/engine/src/index.ts --compile --outfile /out/audiostack-engine

FROM ghcr.io/savonet/liquidsoap:v${LIQUIDSOAP_VERSION}
LABEL org.opencontainers.image.source=https://github.com/rivi-software/audiostack
USER root
COPY --from=build /out/audiostack-engine /usr/local/bin/audiostack-engine
COPY packages/engine/liq /app/liq
RUN mkdir -p /data /hls /media /icecast-fallback \
 && chown -R liquidsoap:liquidsoap /data /hls /icecast-fallback
USER liquidsoap
ENV DATA_DIR=/data \
    HLS_DIR=/hls \
    MEDIA_DIR=/media \
    ICECAST_FALLBACK_DIR=/icecast-fallback \
    LIQ_LIB=/app/liq/lib.liq
# 8080: public HLS (behind the reverse proxy). 9100: internal API for the controller.
EXPOSE 8080 9100
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/usr/local/bin/audiostack-engine", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/audiostack-engine"]
