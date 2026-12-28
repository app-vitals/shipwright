# Installing from the published Helm repo

The `shipwright` Helm chart (`charts/shipwright`) is published to a GitHub Pages
Helm repository at `https://app-vitals.github.io/shipwright`.

---

## Topics

These docs are split by topic:

- [`helm-repo-install.md`](./helm-repo-install.md) — adding the repo and installing, how downstream consumers pick up new versions, and verifying compatibility before a chart change lands
- [`helm-repo-publishing.md`](./helm-repo-publishing.md) — how the chart is published, when a publish runs and what it does, how chart versions are derived, and the one-time `gh-pages` setup
- [`helm-repo-library-chart.md`](./helm-repo-library-chart.md) — the `agent-platform` library chart, automated library releases and the render-parity check

---

## Moved sections

Links to these headings still work; each section now lives on a topic page.

### When the chart is published

Moved to [Publishing](./helm-repo-publishing.md#when-the-chart-is-published).

### What a publish does

Moved to [Publishing](./helm-repo-publishing.md#what-a-publish-does).

### How chart versions are derived

Moved to [Publishing](./helm-repo-publishing.md#how-chart-versions-are-derived).

### Automating library chart releases

Moved to [Library Chart](./helm-repo-library-chart.md#automating-library-chart-releases).

### Library-backed chart

Moved to [Library Chart](./helm-repo-library-chart.md#library-backed-chart).

### How a library release reaches a chart publish

Moved to [Library Chart](./helm-repo-library-chart.md#how-a-library-release-reaches-a-chart-publish).

### Render-parity check

Moved to [Library Chart](./helm-repo-library-chart.md#render-parity-check).

### How downstream consumers pick up new versions

Moved to [Installing and Consuming](./helm-repo-install.md#how-downstream-consumers-pick-up-new-versions).

### Verifying compatibility before a chart change lands

Moved to [Installing and Consuming](./helm-repo-install.md#verifying-compatibility-before-a-chart-change-lands).

### First-time setup (one-time)

Moved to [Publishing](./helm-repo-publishing.md#first-time-setup-one-time).

### Add the repo and install

Moved to [Installing and Consuming](./helm-repo-install.md#add-the-repo-and-install).
