# Image mirror

Third-party images used by CI, Dockerfiles and the Helm chart can be pulled from a GHCR copy of the Docker Hub original, with the same digest. [`mirror/images.json`](../mirror/images.json) lists what is copied, [`mirror/sync.ts`](../mirror/sync.ts) (helpers in [`mirror/images.ts`](../mirror/images.ts)) does the copying with `crane`, and [`.github/workflows/mirror-images.yml`](../.github/workflows/mirror-images.yml) runs it.

## What is mirrored

The manifest is the source of truth. It covers language runtimes (Bun, Node, Python), PostgreSQL (official, pgvector and Bitnami, plus the Bitnami Helm chart as an OCI artifact), Traefik and a few utility and service images. Some entries have no consumer in this repository.

Each entry has a `source`, a `tag` and a `digest`, and lands at the same upstream path under `ghcr.io/app-vitals/mirror`:

```
docker.io/library/node  ->  ghcr.io/app-vitals/mirror/library/node
```

A mirror tag follows the manifest, not upstream: if the tag moves on Docker Hub, the mirror changes only once the manifest digest changes.

The workflow reads Docker Hub anonymously and pushes to GHCR with `GITHUB_TOKEN`. It needs no other secret.

## When it runs

| Trigger | What it copies |
|---|---|
| Push to `main` that changes `mirror/images.json` | Every entry, to its tag. A change to the scripts alone does not trigger it. |
| Nightly, 03:17 UTC | Every entry, to its tag |
| Manual dispatch (`workflow_dispatch`) | Every entry in the manifest of the chosen ref, to its tag |
| Called by `ci.yml` for dependency-bot PRs (`workflow_call`) | Only new or changed entries, by digest ([PR mode](#pr-mode)) |

## How digests are preserved and verified

For each entry the script runs `crane copy <source>@<digest> <destination>`, which keeps the manifest-list digest, so a reference pinned to a Docker Hub digest stays valid against the mirror. It then runs `crane digest <destination>` and fails the entry if the result differs from the manifest.

- **Retries:** the copy and the digest lookup are each tried up to 6 times on `429`, `5xx` or `toomanyrequests` errors, waiting 2, 4, 8, 16 and 32 seconds. Other errors (such as `404`, an auth failure or a network error with no status code) and digest mismatches fail at once.
- **Failures:** one failed entry does not stop the others. The run lists each failure and exits non-zero.
- **Validation:** the whole manifest is checked before anything is copied, and one bad entry fails the run. `images` must be a non-empty array, and each entry needs:
  - `source`: `docker.io/` followed by a lowercase path of at least two segments. Official images need `library/`.
  - `tag`: a valid image tag (up to 128 characters).
  - `digest`: `sha256:` plus 64 lowercase hex characters.
  - A unique source path and tag combination.
- **Removed entries:** nothing is ever deleted. Removing an entry, or changing its tag, leaves the old tag in GHCR; it is just no longer synced.

## PR mode

A dependency-bot PR that bumps a digest needs that image in GHCR before CI can pull it. The `mirror-sync` job in `ci.yml` runs only when all of these hold:

- the event is `pull_request`;
- the head branch is in this repository (not a fork);
- the PR author is `renovate[bot]`.

It compares the PR head's manifest with the base commit's, matching entries by source path and tag, and copies those that are new or have a different digest. A tag bump therefore counts as a new entry. They are copied **by digest only** (`<repository>@<digest>`): no tag is created or moved until the change reaches `main`. A consumer pinned `tag@digest` can still pull, because the digest decides what is pulled.

`sync.ts` runs from the PR's base commit; only the manifest is read from the PR head.

`ci.yml`'s change-detection job, and so the jobs that depend on it, waits for `mirror-sync`, and a failed sync fails the `CI` check. Other PR workflows that pull mirrored images do not wait, so their first run can start before the copy finishes.

## Adding an image

Only Docker Hub sources are supported.

A normal (non-bot) PR mirrors nothing by itself: the copy happens once it merges to `main`. So add the image first and switch consumers to it in a second PR.

1. Get the digest of the tag itself (the manifest list, for a multi-platform image), not of a single platform:

   ```bash
   crane digest docker.io/library/<name>:<tag>
   # or read the top-level "Digest:" line of
   docker buildx imagetools inspect docker.io/library/<name>:<tag>
   ```

2. Add the entry to `mirror/images.json`:

   ```json
   { "source": "docker.io/library/<name>", "tag": "<tag>", "digest": "sha256:<64 hex>" }
   ```

3. Check it with `bun test mirror/ mirror-refs.content.test.ts`, then open and merge the PR.
4. Confirm the `mirror-images` run on `main` succeeded. The first sync of a new image can fail with `DENIED`; re-run the workflow.
5. **First sync of a new repository path only:** GHCR creates the package as private. Make it public once, by hand, in the package settings; until then anonymous pulls fail.
6. In a follow-up PR, point consumers at the mirror, pinned by tag and digest: `ghcr.io/app-vitals/mirror/<path>:<tag>@sha256:...`. For a new Dockerfile, also add it to the list in `mirror-refs.content.test.ts`.

## Changing an image that is already used

Where a test compares a consumer with the manifest (below), both must change in the same PR.

- **Dependency-bot PRs:** Renovate bumps manifest tags and digests from Docker Hub. PR mode mirrors the new digest, but consumer pins covered by a test have to be updated by a further commit on the same PR.
- **Other PRs:** CI cannot pull the new digest until it is mirrored. You can dispatch the workflow on your branch, then re-run the failed jobs:

  ```bash
  gh workflow run mirror-images.yml --ref <branch>
  ```

  This is not limited to your change: it runs that branch's scripts and writes **every** entry in its manifest to the live tags. Merge `main` into the branch first, or tags that `main` has since bumped move back until the next run from `main`. Without `--ref` it runs on the default branch.
- **`bitnami/postgresql`:** Renovate is disabled for this entry. Change the manifest and `postgresql.image.digest` in `charts/shipwright/values.yaml` together.

## What the tests cover

| Test | Enforces |
|---|---|
| `mirror-refs.content.test.ts` | `FROM` lines in the `admin`, `agent`, `local`, `mcp-server`, `metrics` and `task-store` Dockerfiles, and `image:` lines in `ci.yml`, use the mirror at the manifest's digest (platform agent images and build-arg references excepted). Those Dockerfiles share one Bun pin. |
| `scripts/bun-pin.unit.test.ts` | The Bun image in Dockerfiles, the manifest entry and every workflow's `bun-version` agree. |
| `mirror/images.unit.test.ts` | A fixed set of sources stays in the manifest, including the `bitnami/postgresql` digest the chart deploys. |
| `mirror-pr-sync.content.test.ts` | The guards, permissions and checkout layout of PR mode. |

**Not checked against the manifest:** `whisper/Dockerfile`, `whisper/verify-image.sh`, the chart's references (values, templates, `Chart.yaml` and `Chart.lock`; the Bitnami PostgreSQL digest above is the exception), other workflows and the docs. After changing one of those images, search for the old tag and digest and update them by hand. `charts/shipwright/tests/image_defaults_test.yaml` repeats the Whisper and BusyBox references, so it changes with them.
