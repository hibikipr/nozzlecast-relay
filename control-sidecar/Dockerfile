# EXPERIMENTAL, UNOFFICIAL. Optional linux/amd64 control sidecar for nozzlecast-relay.
#
# Wraps danielyaa5/bambu-headless (AGPL v3, not affiliated with Bambu Lab) behind a small
# zero-dependency Node HTTP API. bambu-headless drives Bambu's own networking plugin, which Bambu
# ships only for Linux x86-64 and which this image does NOT contain: you supply Bambu Studio's
# extracted files, the plugin and your own signed-in Studio config as mounts (see README.md).
#
# The package set mirrors bambu-headless's own Dockerfile (Ubuntu 24.04) because the plugin is
# built against that environment.
FROM ubuntu:24.04

# A full 40-character commit of bambu-headless. Never a branch: the build runs next to a
# Bambu login, so it must not follow whatever an outside repository pushes next.
# Default: f2395f6 (2026-11-22), the revision whose docs report P1S pause/resume/cancel on Linux.
ARG BAMBU_HEADLESS_REPO=https://github.com/danielyaa5/bambu-headless.git
ARG BAMBU_HEADLESS_REF=f2395f6a5c889f7b5eaf90fe819aa1dc13c6aec7

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    python3 g++ gcc nlohmann-json3-dev ca-certificates git \
    libssl3t64 libcurl4t64 libgl1 libglib2.0-0t64 binutils \
  && rm -rf /var/lib/apt/lists/*

# Node runtime for the HTTP wrapper (glibc build from the official image; no extra packages).
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node

# `git clone --branch` cannot take a commit id, so fetch the exact commit instead.
RUN set -eu; \
  case "${BAMBU_HEADLESS_REF}" in \
    *[!0-9a-f]*|"") echo "BAMBU_HEADLESS_REF must be a full lowercase commit SHA" >&2; exit 1 ;; \
  esac; \
  [ "${#BAMBU_HEADLESS_REF}" -eq 40 ] || { echo "BAMBU_HEADLESS_REF must be 40 characters" >&2; exit 1; }; \
  git init -q /opt/bambu-headless; \
  cd /opt/bambu-headless; \
  git fetch -q --depth 1 "${BAMBU_HEADLESS_REPO}" "${BAMBU_HEADLESS_REF}"; \
  git checkout -q FETCH_HEAD; \
  [ "$(git rev-parse HEAD)" = "${BAMBU_HEADLESS_REF}" ]; \
  rm -rf .git; \
  g++ -std=c++17 -O2 h2d_network_bridge.cpp -o h2d_network_bridge -ldl -pthread; \
  gcc -shared -fPIC h2d_host_identity_linux.c -o h2d_host_identity.so -ldl

WORKDIR /app
COPY server.js /app/server.js

ENV NODE_ENV=production \
    PORT=3004 \
    LISTEN_HOST=127.0.0.1 \
    HOME=/home/bambu \
    XDG_CACHE_HOME=/cache \
    BAMBU_CONFIG_DIR=/config \
    BAMBU_CERT_DIR=/opt/bambu-studio/resources/cert \
    BAMBU_STUDIO_EXECUTABLE=/opt/bambu-studio/bin/bambu-studio \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    BAMBU_HEADLESS_BIN=python3 \
    BAMBU_HEADLESS_ARGS=/opt/bambu-headless/bambu.py

EXPOSE 3004

# Health is checked by docker-compose.example.yml, which knows the address the server binds to.
CMD ["node", "/app/server.js"]
