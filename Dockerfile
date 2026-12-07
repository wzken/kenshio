# syntax=docker/dockerfile:1.7
#
# Kenshio production image (Node 22 LTS; engines require >=22.18.0).
#
# Targets:
#   slim (default)  runtime only; bge-m3 weights download to data/models on first use
#   full            slim + baked Xenova/bge-m3 q8 snapshot at /app/models/bge-m3-q8
#
# Build:
#   docker build --target slim -t kenshio/bot:slim .
#   docker build --target full -t kenshio/bot:full .
#
# The image is designed for docker-compose's read-only root FS + mounted
# ./data and ./plugins (see docker-compose.yml).

ARG NODE_IMAGE=node:22-bookworm-slim
ARG APT_MIRROR=""
ARG NPM_REGISTRY=https://registry.npmjs.org

FROM ${NODE_IMAGE} AS debian-base
ARG APT_MIRROR
RUN set -eu; \
    if [ -n "${APT_MIRROR}" ]; then \
      mirror="${APT_MIRROR#https://}"; \
      mirror="${mirror#http://}"; \
      mirror="${mirror%/}"; \
      for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
        [ -f "$f" ] && sed -i -E "s|https?://deb\.debian\.org|https://${mirror}|g; s|https?://security\.debian\.org|https://${mirror}|g" "$f"; \
      done; \
    fi

# ---------------------------------------------------------------------------
# Production dependencies (native modules built once, copied into runtime)
# ---------------------------------------------------------------------------
FROM debian-base AS prod-deps
ARG TRANSFORMERS_VERSION=3.7.6
ARG NPM_REGISTRY
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# Keep install scripts enabled: better-sqlite3 may need to compile for the
# image ABI (Node 22 has prebuilds, but arm64/other images may not).
RUN --mount=type=cache,target=/root/.npm \
    NPM_CONFIG_REGISTRY="${NPM_REGISTRY}" \
    npm ci --omit=dev --legacy-peer-deps \
 && NPM_CONFIG_REGISTRY="${NPM_REGISTRY}" \
    npm install --omit=dev --no-save --no-package-lock --legacy-peer-deps \
      "@huggingface/transformers@${TRANSFORMERS_VERSION}"

# ---------------------------------------------------------------------------
# WebUI build (React/Vite/Tailwind; dev deps only, no native modules needed)
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS web
ARG NPM_REGISTRY
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    NPM_CONFIG_REGISTRY="${NPM_REGISTRY}" \
    npm ci --ignore-scripts --legacy-peer-deps
COPY web ./web
COPY src/shared ./src/shared
COPY src/engine/wake-prefix.ts ./src/engine/wake-prefix.ts
COPY src/ledger/scope-key.ts ./src/ledger/scope-key.ts
COPY src/plugin-config-number.ts ./src/plugin-config-number.ts
RUN npm run build:ui

# ---------------------------------------------------------------------------
# Runtime base
# ---------------------------------------------------------------------------
FROM debian-base AS runtime
ARG KENSHIO_VERSION=""
ARG INSTALL_SANDBOX_PY=true
ARG PIP_INDEX_URL=""
WORKDIR /app
ENV NODE_ENV=production \
    KENSHIO_WEBUI_HOST=0.0.0.0 \
    KENSHIO_WEBUI_PORT=5340 \
    KENSHIO_LOCAL_SANDBOX=1 \
    HOME=/tmp \
    TMPDIR=/tmp \
    XDG_CACHE_HOME=/tmp/.cache

RUN mkdir -p /app/data/workspaces /app/plugins /app/core /app/models /app/scripts

# Use Debian's system import path, which the isolated runner may read.
RUN --mount=type=cache,target=/root/.cache/pip \
    --mount=type=bind,source=docker/sandbox/matplotlibrc,target=/tmp/kenshio-matplotlibrc \
    --mount=type=bind,source=docker/sandbox/requirements-builtin.txt,target=/tmp/kenshio-requirements.txt \
    set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends python3 libseccomp2; \
    if [ "$INSTALL_SANDBOX_PY" = "true" ]; then \
      apt-get install -y --no-install-recommends python3-pip fontconfig fonts-noto-cjk; \
      fc-cache -f; \
      PIP_INDEX_URL="${PIP_INDEX_URL:-https://pypi.org/simple}" \
        /usr/bin/python3 -m pip install --only-binary=:all: --target /usr/lib/python3/dist-packages \
        -r /tmp/kenshio-requirements.txt; \
      install -D -m 0644 /tmp/kenshio-matplotlibrc /usr/share/kenshio/matplotlibrc; \
    fi; \
    rm -rf /var/lib/apt/lists/*

COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json package-lock.json tsconfig.json ./
COPY boot.mjs boot-state-machine.mjs ./
COPY scripts/lock-hash.mjs scripts/fetch-bge-m3.mjs ./scripts/
COPY docker/entrypoint.sh /usr/local/bin/kenshio-entrypoint
COPY docker/sandbox/runner.py /opt/sandbox/runner.py
COPY plugins ./plugins-seed
COPY src ./src
COPY specs ./specs
COPY --from=web /app/public ./public

# 镜像即代码：不再做 core/current A/B 槽位与 core-seed，升级通过替换镜像完成。
RUN set -eu; \
    node scripts/lock-hash.mjs > /app/node_modules/.kenshio-lock-hash; \
    chmod 755 /usr/local/bin/kenshio-entrypoint; \
    chmod 755 /app/data /app/plugins; \
    chown -R node:node /app/data /app/plugins /app/core /app/plugins-seed /app/src /app/specs /app/public

USER node
EXPOSE 5340
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.KENSHIO_WEBUI_PORT || 5340) + '/api/auth/status').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
ENTRYPOINT ["/usr/local/bin/kenshio-entrypoint"]

# ---------------------------------------------------------------------------
# full: bake the quantized bge-m3 snapshot (~570 MB)
# ---------------------------------------------------------------------------
FROM runtime AS full
USER root
ARG KENSHIO_MODEL_MIRROR=https://huggingface.co
COPY models/bge-m3-q8/ /app/models/bge-m3-q8/
RUN set -eu; \
    if [ -f /app/models/bge-m3-q8/onnx/model_quantized.onnx ]; then \
      echo "[build] using preloaded models/bge-m3-q8"; \
    else \
      echo "[build] downloading Xenova/bge-m3 q8 from ${KENSHIO_MODEL_MIRROR}"; \
      rm -rf /app/models/bge-m3-q8/*; \
      node /app/scripts/fetch-bge-m3.mjs --dest /app/models/bge-m3-q8 --mirror "${KENSHIO_MODEL_MIRROR}"; \
    fi; \
    node /app/scripts/fetch-bge-m3.mjs --dest /app/models/bge-m3-q8 --check; \
    chown -R node:node /app/models
ENV KENSHIO_BGE_M3_DIR=/app/models/bge-m3-q8
USER node

# ---------------------------------------------------------------------------
# slim (default target): no model weights; runtime downloads into data/models
# ---------------------------------------------------------------------------
FROM runtime AS slim
