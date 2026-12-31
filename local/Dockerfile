# Shipwright local all-in-one image.
#
# One container with PostgreSQL, the admin, metrics and task-store services,
# the chat service and the agent runtime, for trying Shipwright on a laptop
# with nothing but Docker. See docs/local-image.md.
#
# - admin, metrics and task-store are built ONCE from the repo source with
#   production dependencies only. They share one checkout and one node_modules.
# - chat and the agent runtime are copied from their published images.
# - The final stage flattens the filesystem into one layer so files deleted
#   from the agent base (the npm cache) actually leave the image.
#
# LOCAL TRIAL ONLY: authentication is off (ADMIN_DEV_AUTH). Publish its ports on
# 127.0.0.1 only.
#
# Build from the repo root:
#   docker build -f local/Dockerfile \
#     --build-arg AGENT_IMAGE=ghcr.io/app-vitals/shipwright-agent:<tag> \
#     --build-arg CHAT_IMAGE=ghcr.io/app-vitals/agent-chat:<tag> \
#     -t shipwright-local .
#
# SOURCE_DIR is the directory, relative to the build context, holding the repo
# source the services are built from. It defaults to the context itself; the
# release workflow points it at an export of the chart's release tag so the
# services match the published chart while this file and the entrypoint come
# from the default branch.
ARG CHAT_IMAGE
ARG AGENT_IMAGE

# ─── services: one source build for admin, metrics and task-store ─────────────
FROM ghcr.io/app-vitals/mirror/oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d AS services
ARG SOURCE_DIR=.
WORKDIR /srv/shipwright
COPY ${SOURCE_DIR}/ ./
RUN bun install --frozen-lockfile --production \
    && rm -rf /root/.bun/install/cache

# The services run `prisma migrate deploy` at boot, so the CLI has to survive a
# production-only install. Source older than the change that made `prisma` a
# runtime dependency fails here instead of crash-looping at boot.
# The root is checked too: the admin's migration step runs from inside the
# installed @app-vitals/agent-admin package and resolves `prisma` from the root
# node_modules. A miss there makes `bunx` download whatever is newest instead.
RUN for dir in . task-store admin; do \
      test -e "$dir/node_modules/.bin/prisma" \
        || { echo "ERROR: $dir has no prisma CLI after a production install; this source predates local-image support" >&2; exit 1; }; \
    done

RUN cd task-store && bunx prisma generate --schema=prisma/schema.prisma

# Same guards the per-service Dockerfiles run (see admin/Dockerfile).
RUN bun agent/scripts/check-lib-resolution.ts --require @app-vitals/agent-lib admin/src \
    && bun agent/scripts/check-lib-resolution.ts --require @app-vitals/agent-lib task-store/src \
    && bun agent/scripts/check-lib-resolution.ts --require @app-vitals/agent-lib metrics/src \
    && cd admin \
    && bun -e 'import.meta.resolve("@app-vitals/agent-admin/boot")' \
    && bun -e 'import.meta.resolve("@app-vitals/agent-admin/prisma/client/client.ts")' \
    && ADMIN_PKG_DIR="$(bun -e 'const { dirname } = require("node:path"); const { realpathSync } = require("node:fs"); console.log(dirname(realpathSync(require.resolve("@app-vitals/agent-admin/package.json"))))')" \
    && cp ../version.txt "$ADMIN_PKG_DIR/../version.txt"

FROM ${CHAT_IMAGE} AS chat

# ─── assembled: agent base + PostgreSQL + services ────────────────────────────
FROM ${AGENT_IMAGE} AS assembled
ARG LOCAL_IMAGE_VERSION=dev
# nosemgrep: dockerfile.security.last-user-is-root.last-user-is-root -- build stage that installs packages; the final image's entrypoint needs root to chown the data volume and runs services and agents under other users with setpriv
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends postgresql curl util-linux procps \
    && rm -rf /var/lib/apt/lists/* /root/.npm
# The flattened final stage loses the agent image's ENV (PATH, browser path,
# ...), so record it here for the entrypoint to load.
RUN mkdir -p /srv /data \
    && export -p | grep -vE '^export (PWD|OLDPWD|SHLVL|HOSTNAME|_|LOCAL_IMAGE_VERSION)=' > /srv/agent-base.env \
    && echo "${LOCAL_IMAGE_VERSION}" > /srv/VERSION
# The runtime looks for a specialty's workspace templates under
# /app/agent-types/<specialty>/templates. Older published agent images ship the
# coding set only at /app/agent/workspace, so a Coding Agent would silently fall
# back to the generic specialist workspace, without the Shipwright
# plan/build/review instructions. For those, link the coding set where the
# runtime looks; newer images ship a real directory there, which is left alone.
# Fail the build if the base image stops shipping the set.
RUN for f in CLAUDE SOUL IDENTITY SPECIALTY; do \
      test -s "/app/agent/workspace/$f.md.template" \
        || { echo "ERROR: agent image has no coding template $f.md.template" >&2; exit 1; }; \
    done \
    && mkdir -p /app/agent-types/coding \
    && if [ ! -d /app/agent-types/coding/templates ]; then \
         ln -sfn /app/agent/workspace /app/agent-types/coding/templates; \
       fi
COPY --from=services /srv/shipwright /srv/shipwright
COPY --from=chat /app /srv/chat
COPY local/entrypoint.sh /usr/local/bin/shipwright-local
RUN chmod 0755 /usr/local/bin/shipwright-local

# ─── final: single flattened layer ────────────────────────────────────────────
FROM scratch
COPY --from=assembled / /
ARG LOCAL_IMAGE_VERSION=dev
LABEL org.opencontainers.image.title="shipwright-local" \
      org.opencontainers.image.description="Shipwright Harness all-in-one local trial image (authentication off; localhost only)" \
      org.opencontainers.image.source="https://github.com/app-vitals/shipwright" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${LOCAL_IMAGE_VERSION}"
WORKDIR /srv
VOLUME /data
EXPOSE 3001 3460 3002 3003
ENTRYPOINT ["/usr/local/bin/shipwright-local"]
