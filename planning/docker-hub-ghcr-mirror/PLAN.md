# Plan: docker-hub-ghcr-mirror

## Pass 1 — 2026-12-16 — specs 1

### Status against main (rebased 2026-12-17)

Task IDs are kept stable (they already exist in the task store), so done tasks are marked rather than renumbered or deleted.

- **1.1 done** — `mirror/images.json`, `mirror/sync.ts` and `.github/workflows/mirror-images.yml` landed in #6494.
- **3.1 done** — the `postgresql` subchart now comes from `oci://ghcr.io/app-vitals/mirror/bitnamicharts` (charts/shipwright/Chart.yaml:50-53), the image default is `ghcr.io/app-vitals/mirror/bitnami/postgresql` (values.yaml:883-885), and the docs/migration.md entry and image_defaults_test.yaml cases landed in #6499.
- **3.2 partly done** — the whisper default (values.yaml:723) and the `wait-for-postgres` busybox init container (templates/metrics-deployment.yaml:30, templates/task-store-deployment.yaml:41) already point at `ghcr.io/app-vitals/mirror/...` with digests, with helm-unittest cases (image_defaults_test.yaml:122-182). **Still open:** the busybox image is a literal in both templates, not a chart value rendered through `shipwright.imageRef`, so `global.imageRegistry` still cannot reach it; and docs/migration.md has no whisper or busybox entry.
- **1.2, 2.x, 4.x** — remaining consumer-repo work; track status in the task store, not this doc.

### Design

**Mirror.** `mirror/images.json` lists `{source, tag, digest}` entries. `.github/workflows/mirror-images.yml` copies each entry with `crane copy <source>@<digest> ghcr.io/app-vitals/mirror/<upstream path>:<tag>`, which keeps the manifest-list digest, then verifies the destination digest equals the manifest digest. It runs on pushes that touch the manifest, on `workflow_dispatch` and nightly (self-heal). Retries use exponential backoff for 429/5xx. It authenticates to GHCR with `GITHUB_TOKEN` (`packages: write`); no Docker Hub secret. Old tags are never deleted, so consumers pinned to an earlier tag keep working.

**Visibility.** New GHCR packages are private. There is no REST endpoint for package visibility, so task 1.2 is a human step: flip each `mirror/*` package to public. Until then consumers cannot pull anonymously.

**Consumers.** Dockerfile `FROM` and workflow `image:` lines change from `docker.io/<path>` to `ghcr.io/app-vitals/mirror/<path>` with the same tag and digest (floating tags are pinned to the manifest digest). Service containers pull the public package anonymously, no `credentials:` block needed.

**Bumps.** A Renovate custom manager in the Shipwright repo bumps manifest tag+digest from the upstream registry. After the sync publishes the new tag to the mirror, consumer Renovate resolves new tags from the mirror registry directly (no alias needed). A bump can never reference a tag the mirror lacks, because the mirror only gains tags through the manifest.

**Chart.** The `postgresql` subchart dependency moves from `oci://registry-1.docker.io/bitnamicharts` to the mirrored OCI chart under `oci://ghcr.io/app-vitals/mirror/...`; its default image repository moves to the mirror. The hardcoded `busybox` init container becomes a chart image value rendered through `shipwright.imageRef`, and its default and the whisper default move to the mirror.

### Tasks

| Task | Repo role | Depends on | HITL |
|---|---|---|---|
| docker-hub-ghcr-mirror-1.1 | Shipwright | — | done (#6494) |
| docker-hub-ghcr-mirror-1.2 | Shipwright (org settings) | 1.1 | ⚠ HITL |
| docker-hub-ghcr-mirror-2.1 | Shipwright | 1.2 | |
| docker-hub-ghcr-mirror-2.2 | agent platform | 1.2 | |
| docker-hub-ghcr-mirror-2.3 | platform application | 1.2 | |
| docker-hub-ghcr-mirror-2.4 | specialists | 1.2 | |
| docker-hub-ghcr-mirror-3.1 | Shipwright (chart) | 1.2 | done (#6499) |
| docker-hub-ghcr-mirror-3.2 | Shipwright (chart), remaining: busybox via `shipwright.imageRef` + migration docs | 1.2 | |
| docker-hub-ghcr-mirror-4.1 | platform application | 1.2 | |
| docker-hub-ghcr-mirror-4.2 | cluster config | 1.2 | |

```
[START]
  └─ 1.1 manifest + sync workflow (done, #6494)
        └─ 1.2 (HITL) mirror packages public
              ├─ 2.1 / 2.2 / 2.3 / 2.4  consumer CI + Dockerfile switches
              ├─ 3.1 chart postgresql subchart + image (done, #6499)
              ├─ 3.2 chart busybox via imageRef + migration docs (whisper default done)
              ├─ 4.1 platform cluster images
              └─ 4.2 cluster-config images
```

### Breaking Change Safety

Additive: the mirror is new and consumers switch only the registry path with the same digest. Tasks 3.1 (shipped) and 3.2 change chart defaults: an existing release that pins its own image values is unaffected; one on defaults gets a new pull path with the same digest. Third case: installs on default repositories that set `global.imageRegistry` (values.yaml:14-27). A fully-qualified `ghcr.io/app-vitals/mirror/...` default is skipped by the fully-qualified detection and bypasses their mirror (values.yaml:21-29; tests/image_defaults_test.yaml:158-170 assert the whisper default is not re-prefixed).

- **busybox (3.2, open).** The init container is already a literal mirror reference, `image: ghcr.io/app-vitals/mirror/library/busybox:1.36@sha256:73aa...1662`, in templates/metrics-deployment.yaml:30 and templates/task-store-deployment.yaml:41, with unit tests at image_defaults_test.yaml:134-156. It still has no chart value and does not go through `shipwright.imageRef`, so `global.imageRegistry` cannot repoint it. Remaining 3.2 work: add a busybox image value (repository, tag, digest) defaulting to the current mirror reference, render it through `shipwright.imageRef` in both templates, and keep the rendered default byte-identical.
- **whisper (3.2, default done).** The default is already the fully-qualified mirror path (values.yaml:723), so `global.imageRegistry` no longer prefixes it; only a bare override still gets the prefix. Remaining: document this in docs/migration.md.
- **Bitnami PostgreSQL (3.1, shipped in #6499).** The subchart image comes from static values (`postgresql.image.registry`/`repository`, values.yaml:883-885) rendered by the subchart's own helper, which replaces the registry with `global.imageRegistry`. A values default cannot switch on whether `global.imageRegistry` is set, so installs that set it now render `my-mirror/app-vitals/mirror/bitnami/postgresql` instead of `my-mirror/bitnami/postgresql` (image_defaults_test.yaml:58-66). This shipped as a documented breaking change in docs/migration.md:7-37.

3.1 includes the helm-unittest case for `global.imageRegistry` set with default repositories (image_defaults_test.yaml:58-66). The remaining 3.2 work needs the equivalent case for busybox: with `global.imageRegistry` set, the init container renders through `shipwright.imageRef` per its fully-qualified rule.

Safe to deploy standalone: yes for every remaining task.

### Decision Log

- Mirror host: defaulted to GHCR under the org, not Docker Hub login — removes the shared-IP quota and needs no secret.
- Copy tool: defaulted to `crane copy` by digest — preserves digests so existing pins stay valid.
- Not carried: "No CI job pulls from docker.io" is enforced by each switch task's grep acceptance criterion, not by a separate lint task.
