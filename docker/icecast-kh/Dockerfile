# Icecast-KH built from source. https://github.com/karlheyes/icecast-kh
ARG DEBIAN_VERSION=trixie

FROM debian:${DEBIAN_VERSION}-slim AS build
ARG ICECAST_KH_VERSION=icecast-2.4.0-kh23
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl pkg-config \
      libxml2-dev libxslt1-dev libogg-dev libvorbis-dev libcurl4-openssl-dev libssl-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSL "https://github.com/karlheyes/icecast-kh/archive/refs/tags/${ICECAST_KH_VERSION}.tar.gz" \
      | tar xz --strip-components=1
# kh23 passes an error callback whose const-ness differs from what this libxml2
# declares. GCC 14 turns that into an error; it is harmless, so keep it a warning.
RUN CFLAGS="-O2 -Wno-error=incompatible-pointer-types" \
    ./configure --prefix=/usr/local --sysconfdir=/etc --localstatedir=/var --with-openssl --with-curl \
 && make -j"$(nproc)" \
 && make install DESTDIR=/out

FROM debian:${DEBIAN_VERSION}-slim
LABEL org.opencontainers.image.source=https://github.com/rivi-software/audiostack
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl tini media-types \
      libxml2 libxslt1.1 libogg0 libvorbis0a libcurl4t64 libssl3t64 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/ /

# uid 10001 is shared by every AudioStack image, so the volumes they exchange
# files through need no permission fixes.
RUN groupadd --system --gid 10001 audiostack \
 && useradd --system --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin audiostack \
 && mkdir -p /config /run/icecast /var/log/icecast /usr/local/share/icecast-kh/web/fallback \
 && chown -R audiostack:audiostack /config /run/icecast /var/log/icecast \
 # The engine (Liquidsoap image, uid 100) writes the emergency copies that
 # Icecast only reads. Whichever container creates the shared volume first,
 # the owner comes out the same.
 && chown 100:101 /usr/local/share/icecast-kh/web/fallback
COPY --chmod=0755 entrypoint.sh /entrypoint.sh

USER audiostack
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS -o /dev/null http://127.0.0.1:8000/status.xsl || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
