# Plan: docker-hub-ghcr-mirror-followups

## Pass 1 — 2026-12-16 — specs 1

### Design

Three independent edits, each repointing already-mirrored images. Refs use `ghcr.io/app-vitals/mirror/<upstream path>:<tag>@<digest>` with the digest from `mirror/images.json` (busybox 1.36, curl 8.23.0, postgres 18). Public chart templates keep the same hard-coded style the first pass used for the Shipwright chart's `busybox`, so the agent chart matches it.

### Tasks

| Task | Repo role | Depends on |
|---|---|---|
| docker-hub-ghcr-mirror-followups-1.1 | agent platform chart | — |
| docker-hub-ghcr-mirror-followups-1.2 | Shipwright chart | — |
| docker-hub-ghcr-mirror-followups-1.3 | platform application | — |

```
[START]
  ├─ 1.1 agent chart busybox + fixtures
  ├─ 1.2 shipwright chart test curl
  └─ 1.3 platform application docker-compose postgres
```

### Breaking Change Safety

No renames or removals. 1.2 bumps the helm-test curl image 8.11.1 to 8.23.0 inside the test pod only. Safe to deploy standalone: yes for every task.

### Decision Log

- Curl version: defaulted to the mirrored 8.23.0 rather than adding 8.11.1 to the manifest — avoids a manifest change and a sync-ordering dependency.
- `scripts/local-store.sh` postgres:16: left out — moving to the mirrored 18 changes local data compatibility; Dan's call.
