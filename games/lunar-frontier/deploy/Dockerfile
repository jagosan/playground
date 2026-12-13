# syntax=docker/dockerfile:1
# ============================================================================
# Lunar Frontier — authoritative shard + static web bundle (Spec 47 §3.3,
# TASK-PLAY-094d).
#
# Build context is the `games/lunar-frontier` package directory:
#
#   docker build -f deploy/Dockerfile -t lunar-frontier-shard:latest .
#
# Optional build args:
#   VITE_WS_URL  Bake an explicit wss:// endpoint into the static bundle.
#                Leave empty for same-origin `/ws` (recommended: the Ingress
#                routes /ws to the shard pod, so one origin serves everything).
#
# The runtime image serves nothing itself — `dist/` is copied out by the
# `lunar-web` pod (see deploy/k8s/README.md) or pushed to a CDN. This container
# runs only the authoritative Node shard on :3030 as the non-root `lunar` user.
# ============================================================================

ARG NODE_IMAGE=node:22-alpine

# ---------------------------------------------------------------------------
# Stage 1: client-build — Vite static bundle (pure static site, CDN-droppable)
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS client-build
WORKDIR /app
ARG VITE_WS_URL=""
ENV VITE_WS_URL=${VITE_WS_URL}
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.client.json vite.config.ts ./
COPY src ./src
COPY public ./public
# `vite build` → /app/dist (index.html + hashed assets + PWA manifest).
RUN npm run build

# ---------------------------------------------------------------------------
# Stage 2: server-deps — production node_modules incl. tsx + sqlite3 native
# The Alpine toolchain (python3/make/g++) is present only so `npm ci` can
# fall back to a source build of sqlite3 when no musl prebuild matches.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS server-deps
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm install --no-save --omit=dev --no-audit --no-fund tsx@^4.19.0

# ---------------------------------------------------------------------------
# Stage 3: runtime — minimal, non-root, non-writable code paths
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3030 \
    HOST=0.0.0.0 \
    DB_PATH=/data/lunarfrontier.db

RUN addgroup -g 1001 lunar \
 && adduser -u 1001 -G lunar -D lunar \
 && mkdir -p /data && chown lunar:lunar /data

COPY --from=server-deps /app/node_modules ./node_modules
COPY --from=server-deps /app/package.json ./package.json
# Server sources (LunarServer imports ../database, ../economy, ../cosmetics —
# ship the whole TS tree; tsx transpiles on boot).
COPY src ./src
# Static bundle kept in-image so the web pod can `docker cp` / init-copy it,
# and for single-container single-node deployments behind a TLS terminator.
COPY --from=client-build /app/dist ./dist

USER lunar
EXPOSE 3030
VOLUME /data

# /ready verifies DB + 20 Hz tick-loop health (Phase 3); /health is liveness.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3030)+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node_modules/.bin/tsx", "src/server/index.ts"]
