# Plan: docker-hub-ghcr-mirror

## Pass 1 — 2026-12-16 — specs 1

### Design

**Mirror.** `mirror/images.json` lists `{source, tag, digest}` entries. `.github/workflows/mirror-images.yml` copies each entry with `crane copy <source>@<digest> ghcr.io/app-vitals/mirror/<upstream path>:<tag>`, which keeps the manifest-list digest, then verifies the destination digest equals the manifest digest. It runs on pushes that touch the manifest, on `workflow_dispatch` and nightly (self-heal). Retries use exponential backoff for 429/5xx. It authenticates to GHCR with `GITHUB_TOKEN` (`packages: write`); no Docker Hub secret. Old tags are never deleted, so consumers pinned to an earlier tag keep working.

**Visibility.** New GHCR packages are private. There is no REST endpoint for package visibility, so task 1.2 is a human step: flip each `mirror/*` package to public. Until then consumers cannot pull anonymously.

**Consumers.** Dockerfile `FROM` and workflow `image:` lines change from `docker.io/<path>` to `ghcr.io/app-vitals/mirror/<path>` with the same tag and digest (floating tags are pinned to the manifest digest). Service containers pull the public package anonymously, no `credentials:` block needed.

**Bumps.** A Renovate custom manager in the Shipwright repo bumps manifest tag+digest from the upstream registry. After the sync publishes the new tag to the mirror, consumer Renovate resolves new tags from the mirror registry directly (no alias needed). A bump can never reference a tag the mirror lacks, because the mirror only gains tags through the manifest.

**Chart.** The `postgresql` subchart dependency moves from `oci://registry-1.docker.io/bitnamicharts` to the mirrored OCI chart under `oci://ghcr.io/app-vitals/mirror/...`; its default image repository moves to the mirror. The hardcoded `busybox` init container becomes a chart image value rendered through `shipwright.imageRef`, and its default and the whisper default move to the mirror.

### Tasks

| Task | Repo role | Depends on | HITL |
|---|---|---|---|
| docker-hub-ghcr-mirror-1.1 | Shipwright | — | |
| docker-hub-ghcr-mirror-1.2 | Shipwright (org settings) | 1.1 | ⚠ HITL |
| docker-hub-ghcr-mirror-2.1 | Shipwright | 1.2 | |
| docker-hub-ghcr-mirror-2.2 | agent platform | 1.2 | |
| docker-hub-ghcr-mirror-2.3 | platform application | 1.2 | |
| docker-hub-ghcr-mirror-2.4 | specialists | 1.2 | |
| docker-hub-ghcr-mirror-3.1 | Shipwright (chart) | 1.2 | |
| docker-hub-ghcr-mirror-3.2 | Shipwright (chart) | 1.2 | |
| docker-hub-ghcr-mirror-4.1 | platform application | 1.2 | |
| docker-hub-ghcr-mirror-4.2 | cluster config | 1.2 | |

```
[START]
  └─ 1.1 manifest + sync workflow
        └─ 1.2 (HITL) mirror packages public
              ├─ 2.1 / 2.2 / 2.3 / 2.4  consumer CI + Dockerfile switches
              ├─ 3.1 chart postgresql subchart + image
              ├─ 3.2 chart busybox / whisper defaults
              ├─ 4.1 platform cluster images
              └─ 4.2 cluster-config images
```

### Breaking Change Safety

Additive: the mirror is new and consumers switch only the registry path with the same digest. Tasks 3.1 and 3.2 change chart defaults: an existing release that pins its own image values is unaffected; one on defaults gets a new pull path with the same digest. Third case: installs on default repositories that set `global.imageRegistry` (values.yaml:14-27). Bare defaults such as whisper receive the prefix today (tests/image_defaults_test.yaml:117-126), but a fully-qualified `ghcr.io/app-vitals/mirror/...` default is skipped by the fully-qualified detection and bypasses their mirror.

- **busybox (3.2).** The init container is a literal `image: busybox:1.36` in templates/metrics-deployment.yaml:30 and templates/task-store-deployment.yaml:41. It has no value, no digest, and does not go through `shipwright.imageRef`, so `global.imageRegistry` has never prefixed it. Task 3.2 first adds a busybox image value (repository, tag, digest) rendered through `shipwright.imageRef` in both templates, then moves that value's default to the mirror.
- **whisper (3.2).** Bare today, so the prefix applies as today only while the default stays bare. Moving it to a fully-qualified mirror path drops the prefix; 3.2 documents this in docs/migration.md.
- **Bitnami PostgreSQL (3.1).** The subchart image comes from static values (`postgresql.image.registry`/`repository`, values.yaml:875-878) rendered by the subchart's own helper, which replaces the registry with `global.imageRegistry`. A values default cannot switch on whether `global.imageRegistry` is set, so keeping the bare `bitnami/postgresql` path for those installs is not buildable. With the mirror default they render `my-mirror/app-vitals/mirror/bitnami/postgresql` instead of `my-mirror/bitnami/postgresql` (image_defaults_test.yaml:48-56). Task 3.1 is a documented breaking change for these installs: add a docs/migration.md entry (re-mirror the new path, or override `postgresql.image.repository: bitnami/postgresql`) and update image_defaults_test.yaml:48-56 to the new rendered path.

Acceptance criteria for 3.1/3.2 include a helm-unittest case for `global.imageRegistry` set with default repositories.

Safe to deploy standalone: yes for every task once 1.2 is done.

### Decision Log

- Mirror host: defaulted to GHCR under the org, not Docker Hub login — removes the shared-IP quota and needs no secret.
- Copy tool: defaulted to `crane copy` by digest — preserves digests so existing pins stay valid.
- Not carried: "No CI job pulls from docker.io" is enforced by each switch task's grep acceptance criterion, not by a separate lint task.
