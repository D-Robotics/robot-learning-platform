# syntax=docker/dockerfile:1.7
# Multi-stage container image for RDK Robot Learning Platform.
# Pinned to the verified LTS Node runtime matching package.json#engines.

FROM node:24.15.0-bookworm-slim AS builder

WORKDIR /app

# Copy lockfile and local vendored package override first for layer caching.
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY vendor ./vendor

RUN npm ci

# Copy only the source trees required to compile dist-server and runtime assets.
COPY server ./server
COPY shared ./shared
COPY services ./services
COPY scripts ./scripts
COPY plugins/rdk-robot-learning-platform ./plugins/rdk-robot-learning-platform
COPY docs ./docs
COPY data ./data
COPY tasks ./tasks
COPY adapters ./adapters
COPY engines ./engines

RUN npm run build && npm prune --omit=dev

FROM node:24.15.0-bookworm-slim AS runtime

RUN groupadd --system sim2real \
  && useradd --system --gid sim2real --home-dir /var/lib/sim2real --create-home sim2real \
  && mkdir -p /var/lib/sim2real/ledger /var/lib/sim2real/dsh /var/lib/sim2real/mock-worker \
  && chown -R sim2real:sim2real /var/lib/sim2real

WORKDIR /app

COPY --from=builder --chown=sim2real:sim2real /app/package.json ./package.json
COPY --from=builder --chown=sim2real:sim2real /app/vendor ./vendor
COPY --from=builder --chown=sim2real:sim2real /app/node_modules ./node_modules
COPY --from=builder --chown=sim2real:sim2real /app/dist-server ./dist-server

USER sim2real

ENV NODE_ENV=production \
    RDK_SIM2REAL_PORT=18102 \
    RDK_SIM2REAL_BIND_HOST=0.0.0.0 \
    RDK_SIM2REAL_DEPLOYMENT=local \
    RDK_SIM2REAL_REQUIRE_MICRODUCK=0 \
    RDK_SIM2REAL_STORAGE_DIR=/var/lib/sim2real/ledger \
    RDK_SIM2REAL_DSH_HOME=/var/lib/sim2real/dsh \
    RDK_SIM2REAL_STORAGE_LEASE=1 \
    RDK_SIM2REAL_HTTP_KEEP_ALIVE_TIMEOUT_MS=65000 \
    RDK_SIM2REAL_HTTP_HEADERS_TIMEOUT_MS=66000

EXPOSE 18102

HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.RDK_SIM2REAL_PORT||'18102')+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist-server/services/sim2real-web/server.js"]
