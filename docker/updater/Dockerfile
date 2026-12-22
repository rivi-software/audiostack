# AudioStack updater: checks for new versions and installs them, for the
# dashboard. It needs the Docker socket. Build context: repository root.
ARG BUN_VERSION=1
ARG DEBIAN_VERSION=trixie
ARG DOCKER_VERSION=28

FROM docker:${DOCKER_VERSION}-cli AS docker

FROM oven/bun:${BUN_VERSION} AS build
WORKDIR /src
COPY package.json bun.lock ./
COPY packages/shared/package.json packages/shared/
COPY packages/engine/package.json packages/engine/
COPY packages/server/package.json packages/server/
COPY packages/updater/package.json packages/updater/
COPY packages/web/package.json packages/web/
RUN bun install --frozen-lockfile --filter @audiostack/updater --filter @audiostack/shared
COPY packages/shared packages/shared
COPY packages/updater packages/updater
RUN bun build packages/updater/src/index.ts --compile --outfile /out/audiostack-updater

FROM debian:${DEBIAN_VERSION}-slim
LABEL org.opencontainers.image.source=https://github.com/rivi-software/audiostack
# git: a server that builds its own images updates its checkout.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
# The Docker client with Compose and Buildx, as static binaries.
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=build /out/audiostack-updater /usr/local/bin/audiostack-updater
# Root, because the Docker socket belongs to root. Whoever can use the socket
# controls the host, which is why only the controller can reach this service.
ENV UPDATER_PORT=9200
EXPOSE 9200
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/usr/local/bin/audiostack-updater", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/audiostack-updater"]
CMD ["serve"]
