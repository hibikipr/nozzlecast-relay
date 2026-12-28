# Optional x86_64 control sidecar for nozzlecast-relay.
# Wraps danielyaa5/bambu-headless behind a small zero-dependency Node HTTP API so a
# Raspberry Pi running nozzlecast-relay can forward pause/resume/stop commands to an
# x86_64 host (e.g. Tower) that has Bambu Studio's Linux x86_64 config & libbambu_networking.so.
FROM --platform=linux/amd64 node:22-bookworm-slim

ARG BAMBU_HEADLESS_REPO=https://github.com/danielyaa5/bambu-headless.git
ARG BAMBU_HEADLESS_REF=main

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    python3 \
    python3-pip \
  && rm -rf /var/lib/apt/lists/*

# Pin BAMBU_HEADLESS_REF in your build args if you want reproducible builds.
RUN git clone --depth 1 --branch "${BAMBU_HEADLESS_REF}" "${BAMBU_HEADLESS_REPO}" /opt/bambu-headless

WORKDIR /app
COPY server.js /app/server.js

ENV NODE_ENV=production \
    PORT=3004 \
    CONTROL_COMMAND_TIMEOUT_MS=45000 \
    BAMBU_HEADLESS_BIN=python3 \
    BAMBU_HEADLESS_ARGS=/opt/bambu-headless/bambu.py

EXPOSE 3004

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:3004/health || exit 1

CMD ["node", "/app/server.js"]
