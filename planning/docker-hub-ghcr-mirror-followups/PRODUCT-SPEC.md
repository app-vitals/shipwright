# Docker Hub to GHCR mirror: remaining images

## Problem

The first mirror pass moved CI base images, service containers and the main chart defaults to GHCR. A fresh scan of main in the covered repos shows a few Docker Hub pulls left. The chart ones matter for CI because the chart-install (kind) and `helm test` jobs run them, and the aggregate CI check requires every job to pass, so an intermittent 429 there can still turn a PR red.

## Scope

All images below are already in the mirror manifest, so no manifest change is needed.

- Agent platform chart: `busybox:1.36` init containers in the admin and chat templates; the chart test fixture still references the whisper image and `bitnami/postgresql` on Docker Hub.
- Shipwright chart: the `helm test` pod uses `curlimages/curl:8.11.1` from Docker Hub. The mirror has `8.23.0`, so the test pod moves to that version.
- Platform application repo: `docker-compose.yml` uses `postgres:18` from Docker Hub (local development).

Out of scope: `scripts/local-store.sh` (`postgres:16`; moving it to the mirrored 18 would change local data compatibility), the cluster-config repo's whoami image (already in an open PR), and mirror-sync hardening.

## Requirements

- Each ref points at `ghcr.io/app-vitals/mirror/<path>` with the tag and digest recorded in `mirror/images.json`.
- No behaviour change except the curl test image version.

## Success Criteria

- A grep of the covered repos' charts, templates, fixtures and compose files for non-mirror Docker Hub refs returns only the explicitly out-of-scope items.
