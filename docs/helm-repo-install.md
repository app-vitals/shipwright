# Helm Repo — Installing and Consuming

Split out of [`helm-repo.md`](./helm-repo.md) to stay under the docs line-count threshold.

## Add the repo and install

```bash
# Add the published Shipwright chart repository.
helm repo add shipwright https://app-vitals.github.io/shipwright
helm repo update

# See the available chart versions.
helm search repo shipwright --versions

# Install into a dedicated namespace.
helm install my-release shipwright/shipwright \
  --namespace shipwright --create-namespace
```

To pin a specific chart version, pass `--version`:

```bash
helm install my-release shipwright/shipwright --version 0.2.0 \
  --namespace shipwright --create-namespace
```

For values, the Bitnami PostgreSQL subchart caveat, and the image-override /
mirror fallback, see the chart's own
[README](../charts/shipwright/README.md).

## How downstream consumers pick up new versions

Consumption is **pull-based**, not push. `chart-release.yml` does not notify
anyone when it publishes — it only packages the chart and updates
`gh-pages/index.yaml`. A downstream consumer is expected to run its own
node-cron poller that watches this published `index.yaml` for new chart
versions and, when it finds one, triggers a `workflow_dispatch`-only
chart-bump workflow on its own side. There is no Renovate integration and no
repository-to-repository dispatch from this repo — the consumer is solely
responsible for noticing and acting on new versions, on its own poll
schedule.

## Verifying compatibility before a chart change lands

A **wrapper** is a downstream consumer repo that depends on this repo's
`shipwright` chart (`charts/shipwright`) as a chart dependency inside its own
umbrella chart — i.e. anyone consuming the published chart via
[`helm repo add`](#add-the-repo-and-install) above. Before a chart change
merges to `main`, `scripts/check-downstream-compat.sh <wrapper-dir>` renders a
given wrapper chart three ways and diffs the output, to catch a compatibility
break before it reaches a real consumer:

- **Render A** — the wrapper as-is, using whatever `shipwright` version/source
  it currently has pinned in its own `Chart.lock` / vendored `charts/`.
- **Render B** — the same wrapper, with its `shipwright` dependency swapped to
  a specific **published** baseline version pulled from this `gh-pages` Helm
  repository (defaults to the wrapper's own currently-pinned version).
- **Render C** — the same wrapper, with its `shipwright` dependency swapped to
  a chart packaged from **this repo's current working tree**.

A vs B (allowing only image-tag-only differences) and B vs C (must be
completely empty) together isolate "did swapping a pinned source for the
same-version published artifact change anything" from "does the working tree
change what a real wrapper renders" — the latter is the actual compatibility
break this script exists to catch.

Key flags: `--baseline <version>` (published version to diff against),
`--values <file>` (wrapper values file), `--repo-url <url>` (published Helm
repo, only needed to override the derivation described above), `--dep-name
<name>` (the wrapper's dependency name for the shipwright chart, default
`shipwright`). Run `./scripts/check-downstream-compat.sh --help` for the full
reference.

This script is **not wired into any CI workflow in this repo** — by design.
It takes a wrapper chart path as a required argument, and no real downstream
wrapper lives inside this repo to check automatically, so there's nothing for
this repo's own CI to run it against. It's intended to be run **manually by a
downstream consumer**, from their own wrapper chart repo (or its CI), before
picking up a new published chart version. See
[`CONTRIBUTING.md`](../CONTRIBUTING.md#downstream-compatibility-checking-helm-chart)
for full usage, flag reference, and a copy-pasteable self-test smoke run.
