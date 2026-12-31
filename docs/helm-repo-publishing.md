# Helm Repo — Publishing

Split out of [`helm-repo.md`](./helm-repo.md) to stay under the docs line-count threshold.

The `shipwright` chart (`charts/shipwright`) vendors four optional subcharts
(PostgreSQL, ingress-nginx, Traefik, cert-manager — see the chart
[README](../charts/shipwright/README.md#dependencies) for versions and
conditions) and is published to a
[GitHub Pages](https://pages.github.com/) Helm repository on every service
release. The [`chart-release.yml`](../.github/workflows/chart-release.yml)
workflow derives the chart version, packages the chart and commits the artifact
**directly to the `gh-pages` branch**; it creates **no GitHub Releases** and
opens **no bump PR** (ADR
[0001](adr/0001-derive-chart-version-at-publish-time.md)).

> **Note:** The marketing site (`site/`) also deploys to the same `gh-pages`
> branch via the [`deploy-site.yml`](../.github/workflows/deploy-site.yml)
> workflow. Both the Helm repository and the site coexist on `gh-pages` — the
> site deploy uses `clean-exclude` to preserve Helm artifacts (`index.yaml` and
> `*.tgz` files) when clearing stale content.

## When the chart is published

The publish job runs on:

- a release tag `admin-v*`, `metrics-v*`, `agent-v*`, `task-store-v*` or `mcp-server-v*` (created
  by the service build workflows on successful image push), after a 90-second
  debounce that collapses a burst of tags into one publish (a newer tag cancels
  the older debounce);
- a change to `PLATFORM_VERSION` in `agent/Dockerfile` on `main` (the
  platform bump, which the release conductor
  dispatches as `bump-agent.yml` with the agent release version and run id);
  the publish builds the
  `ghcr.io/app-vitals/agent-chat` image; the pin is credited as
  `agent-chat-vX.Y.Z` and `chat.image.tag` holds the bare `X.Y.Z`);
- a push to `main` touching `charts/shipwright/**`;
- a manual `workflow_dispatch` on `main` (a dispatch from any other branch
  skips the publish job, so an unmerged branch can never publish or be tagged).

A run whose stamped chart equals the latest published chart publishes nothing,
so there are no empty versions.

## What a publish does

1. Checks out `main` (for tag triggers) and the `gh-pages` branch side by side,
   with full history and tags.
2. Builds chart dependencies.
3. **Derives the version**: `MAJOR.MINOR` from the `Chart.yaml` floor, patch =
   highest published patch of that line in `gh-pages/index.yaml` and the
   `chart-*` tags, plus one (`MAJOR.MINOR.0` when the line is unpublished). An
   unreadable index fails the run; it never falls back to the floor.
4. **Stamps the image pins** into a scratch copy of the chart (never committed):
   the latest release tag of each service (`admin`, `metrics`, `agent`,
   `task-store`, `chat`) goes into its `values.yaml` image path(s), and the
   `artifacthub.io/changes` annotation lists them. A service without a release
   tag keeps its default pin and a warning is logged.
5. Runs `helm package <scratch> --version <derived>`.
6. **Prunes** old versions (before the index step) so `gh-pages` stays under
   GitHub Pages' 1 GB limit: the newest 200 versions (`sort -V`) plus every
   *pinned* version are kept; older `shipwright-<version>.tgz` files are
   deleted and their `index.yaml` entries removed. Pinned = the version being
   published plus the versions listed in
   `.github/workflows/chart-retention-pins.txt` (one `X.Y.Z` per line). Legacy
   entries whose urls point at old GitHub Release assets (no `.tgz` on
   `gh-pages`) follow the same rule: kept inside the window or pinned, dropped
   once older, never dropped merely for lacking a local file.
7. Regenerates the repo index with
   `helm repo index gh-pages/ --merge gh-pages/index.yaml --url https://app-vitals.github.io/shipwright`.
   `--merge` preserves every existing `index.yaml` entry; only the new version
   gains a `https://app-vitals.github.io/shipwright/<name>-<version>.tgz` URL.
   The index format is unchanged.
8. Commits the `.tgz` and `index.yaml` to `gh-pages`; the commit body is the
   release record (version, source SHA, stamped pins, library pin, run URL).
9. Waits up to ~10 minutes (20 x 30s) for the **live** index
   (`https://app-vitals.github.io/shipwright/index.yaml`) to list the new
   version and fails the run otherwise: a push whose Pages deploy timed out is
   not a published chart.
10. **Last**, creates and pushes the annotated tag `chart-<version>` on the
   source commit with that release record as its message. A tag implies a
   published version. A re-run is idempotent: an existing tag at the same SHA
   exits 0, at a different SHA the run fails, and a tag is never moved. Every
   run tags **every** published version above the tag floor that is still
   missing its `chart-<version>` tag and has a release record, not only its own
   version. So if the push to `gh-pages` succeeded but tagging failed, the next
   run (a re-run, or a later run that publishes a newer version) creates the
   missing tag from the record in the gh-pages commit. Finally, only if the
   `gh-pages` objects (what `HEAD` reaches; other branches and tags in the
   checkout are not counted) exceed 300 MB (`GH_PAGES_HISTORY_MAX_MB`), its history is
   squashed to one commit and force-pushed with `--force-with-lease` (the
   publish concurrency group serializes writers). Trade-off: release records
   live in the discarded commit bodies, so every recorded version above the tag
   floor is tagged first and the squash is aborted if any tag fails; a version
   that has neither a tag nor a record was already unrecoverable.

The publish job declares a `concurrency: { group: chart-release }` guard with
`cancel-in-progress: false`. Two chart releases can therefore never run at once,
which serializes the `--merge` + push against the shared `index.yaml`, while an
in-flight release is allowed to finish. If the `gh-pages` push is still
rejected (another writer landed first) the run fails and a re-run re-derives.

On pull requests, a dry-run job exercises derive + stamp + package + the index
merge and checks the merged index differs from the published one only by added
lines.

## How chart versions are derived

There is no bump commit and no bump PR. `Chart.yaml` `version` is a **floor**
(`MAJOR.MINOR.0`), edited by hand only for a deliberate minor or major bump.
The `values.yaml` and `Chart.yaml` in git therefore do not show what was
published; the source of truth for "what shipped" is the `chart-<version>` tag
message and the published package. For example `admin-v0.156.2` is stamped into
`admin.image.tag`, and `agent-v1.5.0` into both `agent.image.tag` and
`agent.provisioning.image.tag`.

The `mcpServer` block has the same shape, but `service_for_tag` and
`values_paths_for_service` (`.github/workflows/lib/chart-tag-utils.sh`) have no `mcp-server-v*`
entry, so its tag is not stamped. This is not a live-cluster risk, since
`mcpServer` is disabled by default (`mcpServer.enabled=false`).

[`check-chart-drift.yml`](../.github/workflows/check-chart-drift.yml) runs daily
and fails when the newest **published** chart's pins trail the latest release
tags, when the library pin trails the library index, or when a published
version (newer than the last pre-tag version, 1.32.313) has no `chart-*` tag.

## First-time setup (one-time)

Before the **first** chart release, the `gh-pages` branch must exist and GitHub
Pages must be serving from it. The `chart-release.yml` workflow checks out and
commits to an existing `gh-pages` branch — if it doesn't exist, the publish
job's `gh-pages` checkout fails and the [`helm repo add` URL](./helm-repo-install.md#add-the-repo-and-install) 404s. Do this
once:

1. Create an orphan `gh-pages` branch:

   ```bash
   git checkout --orphan gh-pages
   git rm -rf .
   git commit --allow-empty -m "init gh-pages"
   git push origin gh-pages
   git checkout main
   ```

2. Enable GitHub Pages: **Settings → Pages → Source: "Deploy from a branch"**,
   branch `gh-pages`, folder `/ (root)`.

This is a one-time setup. After the first chart release, the
`chart-release.yml` workflow maintains `index.yaml` on `gh-pages`
automatically — no further manual steps.
