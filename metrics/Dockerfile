# Shipwright Metrics Dashboard — container image
#
# Build from repo root:
#   docker build -f metrics/Dockerfile -t shipwright-metrics .
#
# Run (taskstore mode):
#   docker run \
#     -e METRICS_TASK_STORE_URL=http://task-store:3002 \
#     -e METRICS_ADMIN_URL=http://admin:3001 \
#     -e SHIPWRIGHT_SESSION_SECRET=... \
#     -p 3460:3460 \
#     shipwright-metrics
#
# Optional env vars:
#   METRICS_API_PORT           — listen port (default: 3460)
#   METRICS_API_KEYS           — Bearer API keys for /metrics/* endpoints
#   METRICS_REQUIRE_OWNER_ROLE — gate dashboard on OWNER role (default: false)
#   METRICS_ADMIN_URL          — shipwright admin service base URL (default: http://localhost:3000)
#   METRICS_INTERNAL_API_KEY   — platform key for accounts and admin-stats clients; `*` works, platform.read is sufficient from platform 1.207.0
#   SHIPWRIGHT_ENV_FILE        — dotenv file loaded at startup (default: ~/.shipwright/.env)

# ─── Stage 1: dependencies ────────────────────────────────────────────────────
FROM ghcr.io/app-vitals/mirror/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS deps

WORKDIR /app

# Copy workspace manifests for dependency install
COPY package.json bun.lock ./
COPY metrics/package.json ./metrics/
COPY admin/package.json ./admin/
COPY task-store/package.json ./task-store/
COPY task-store/prisma ./task-store/prisma/
COPY agent/package.json ./agent/
COPY plugins/shipwright/package.json ./plugins/shipwright/
COPY mcp-server/package.json ./mcp-server/
COPY benchmark/package.json ./benchmark/
COPY patches/ ./patches/

RUN bun install --frozen-lockfile

# ─── Stage 2: production image ────────────────────────────────────────────────
FROM ghcr.io/app-vitals/mirror/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS production

# Install system dependencies (ca-certificates only — stateless service, no toolchain needed)
RUN apt-get update && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production

# Copy hoisted + workspace-local node_modules from the deps stage. bun workspaces
# install package-specific deps under the workspace dir (/app/metrics/node_modules),
# NOT the hoisted root — both are required at runtime. The root node_modules also
# carries bun's package store (node_modules/.bun), which is where the registry
# package @app-vitals/agent-lib (and its own deps, e.g. @sentry/bun) lives; the
# workspace-local @app-vitals/agent-lib entries are symlinks into it.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/metrics/node_modules ./metrics/node_modules

# Copy entire monorepo source
COPY . .

# Lib resolution guard (AGR-4.1): resolve every @app-vitals/agent-lib/* and
# import of the service from the final filesystem, so an image
# missing the registry package fails here instead of crash-looping at
# boot (the 0.100.0 class).
RUN bun agent/scripts/check-lib-resolution.ts --require @app-vitals/agent-lib metrics/src

EXPOSE 3460

# Run as a non-root user. The GKE deployment sets `runAsNonRoot: true`, and the
# kubelet can only verify that when the image's USER is a numeric UID. uid 1000
# is the `bun` user baked into the oven/bun base image.
USER 1000

ENTRYPOINT ["bun", "run", "metrics/src/server.ts"]
