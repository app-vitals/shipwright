# Docker Hub to GHCR mirror

## Problem

CI for several repos pulls base images and service containers anonymously from Docker Hub. GitHub-hosted runners share source IPs, so the anonymous quota is shared with other tenants and is often exhausted. On 2026-12-16 about 70% of failed CI runs in two repos since 12-14 failed on `429 Too Many Requests` or `401 Unauthorized` from `auth.docker.io`, which also stalled the automated platform-bump PR. Docker Hub itself was healthy; this is rate limiting, not an outage.

## Goal

Take Docker Hub out of the CI critical path with the simplest reliable mechanism: mirror the small set of third-party images we use to GHCR, preserving digests, and point consumers at the mirror. GHCR pulls of public packages are anonymous and GitHub publishes no pull rate limit for them; the platform image is already pulled from GHCR in the same failing jobs without trouble.

## Scope

Repos: the Shipwright repo (hosts the mirror), the agent platform repo, the platform application repo, the specialists repo and the cluster-config repo.

Images to mirror (docker.io upstream): `oven/bun`, `library/node`, `library/postgres`, `library/python`, `library/busybox`, `pgvector/pgvector`, `rhysd/actionlint`, `curlimages/curl`, `traefik/whoami`, `onerahmet/openai-whisper-asr-webservice`, `bitnami/postgresql` (image and the `bitnamicharts/postgresql` OCI chart). The traefik chart default image is covered in the cluster-config task.

Out of scope: images already on GHCR, Artifact Registry, quay.io, registry.k8s.io or gcr.io; archived or inactive repos; adding a Docker Hub login to CI.

## Requirements

- One manifest is the source of truth for what is mirrored (upstream, tag, digest). A workflow copies each entry to `ghcr.io/app-vitals/mirror/<upstream path>` preserving the digest, so existing digest pins stay valid.
- The sync tolerates upstream throttling (retry with backoff) and never depends on a Docker Hub credential.
- Mirror packages are public so consumers in any repo pull anonymously. This needs a one-time human step (no API for package visibility).
- Consumers change only the registry path; floating refs get digest-pinned in the same change. One shared pin policy for the Bun and Postgres bases.
- Renovate keeps proposing bumps: it bumps the manifest, the sync publishes the new tag, and consumer Renovate sees the new tag in the mirror.
- The published Shipwright chart no longer depends on Docker Hub for its Postgres subchart, Postgres image, init container or default images.

## Success Criteria

- No CI job in the covered repos pulls from docker.io (verified by grep of Dockerfiles, `image:` lines and `docker run` in workflows).
- A CI run on a branch no longer fails with `auth.docker.io` 401/429 errors.
- Chart consumers can install without reaching Docker Hub for the defaults.

## Priorities & Sequence

Mirror and visibility first (tasks 1.1, 1.2); consumer switches (2.x) and the cluster and chart follow-ups (3.x, 4.x) all wait on 1.2.
