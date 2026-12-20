# AudioStack controller: API, listener analytics and the dashboard.
# Build context: repository root.
ARG BUN_VERSION=1
ARG DEBIAN_VERSION=trixie

FROM oven/bun:${BUN_VERSION} AS build
WORKDIR /src
COPY package.json bun.lock tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/engine/package.json packages/engine/
COPY packages/server/package.json packages/server/
COPY packages/updater/package.json packages/updater/
COPY packages/web/package.json packages/web/
RUN bun install --frozen-lockfile
COPY packages/shared packages/shared
COPY packages/server packages/server
COPY packages/web packages/web
RUN cd packages/web && bun run build
RUN bun build packages/server/src/index.ts --compile --outfile /out/audiostack-server

FROM debian:${DEBIAN_VERSION}-slim
LABEL org.opencontainers.image.source=https://github.com/rivi-software/audiostack
# ffmpeg checks and converts uploaded emergency files.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# uid 10001 is shared with the Icecast image, which reads the config written here.
RUN groupadd --system --gid 10001 audiostack \
 && useradd --system --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin audiostack \
 && mkdir -p /data /media /icecast-config /app/web \
 && chown -R audiostack:audiostack /data /media /icecast-config
COPY --from=build /out/audiostack-server /usr/local/bin/audiostack-server
COPY --from=build /src/packages/web/dist /app/web
USER audiostack
ENV PORT=3000 \
    DATA_DIR=/data \
    MEDIA_DIR=/media \
    ICECAST_CONFIG_DIR=/icecast-config \
    WEB_DIR=/app/web
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/usr/local/bin/audiostack-server", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/audiostack-server"]
