# Headless Enclavis Connect: the team server and the relay, from the verified Linux tarball.
# Build after package-headless.mjs, with artifacts/headless as the context:
#   docker build -f packaging/docker/Dockerfile --build-arg VERSION=<version> -t enclavis-connect:<version> artifacts/headless
# The tarball is refused unless its SHA-256 matches SHA256SUMS. The base is the debian:bookworm-slim
# image index, pinned by digest (read from registry-1.docker.io on 2026-12-05). It covers amd64 and arm64.
ARG BASE=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

FROM ${BASE} AS unpack
ARG VERSION
ARG TARGETARCH
WORKDIR /unpack
COPY SHA256SUMS enclavis-connect-*-linux-*.tar.gz ./
RUN set -eu; \
    case "$TARGETARCH" in amd64) platform=linux-x64 ;; arm64) platform=linux-arm64 ;; *) echo "no Connect build for $TARGETARCH" >&2; exit 1 ;; esac; \
    file="enclavis-connect-${VERSION}-${platform}.tar.gz"; \
    grep "  ${file}\$" SHA256SUMS > want; \
    sha256sum -c want; \
    tar -xzf "$file"; \
    mv "enclavis-connect-${VERSION}-${platform}" /opt-enclavis-connect

FROM ${BASE}
# curl is only for the relay health check.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 10001 --user-group --home-dir /data --no-create-home --shell /usr/sbin/nologin connect \
    && install -d -o connect -g connect -m 0700 /data
COPY --from=unpack /opt-enclavis-connect /opt/enclavis-connect
# Connect refuses to own the home folder itself, so its data lives one folder down in the volume.
ENV PATH=/opt/enclavis-connect/bin:$PATH \
    HOME=/data \
    ENCLAVIS_CONNECT_HEADLESS=on \
    ENCLAVIS_CONNECT_DATA_DIR=/data/connect
USER connect
WORKDIR /data
VOLUME ["/data"]
STOPSIGNAL SIGTERM
# The team server: it reaches members through a relay, so it opens no port.
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["enclavis-connect", "status"]
ENTRYPOINT ["/opt/enclavis-connect/connectd"]
