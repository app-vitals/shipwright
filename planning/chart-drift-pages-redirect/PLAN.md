# Plan: chart-drift-pages-redirect

## Pass 1 — 2026-11-28 — specs none (planned from a diagnosis, no spec)

### Problem
`Chart Drift Check` has failed on every scheduled run since 2026-11-20. The GitHub Pages
site for this repo now has a custom domain (`shipwrightharness.com`), so
`https://app-vitals.github.io/shipwright/index.yaml` returns `301` to
`https://shipwrightharness.com/index.yaml`. The workflow's `curl -fsS` does not follow
redirects, saves the HTML redirect page as `index.yaml`, and `latest_chart_version`
returns empty: `no shipwright chart versions in .../index.yaml`.

### Design
- Add `-L` to the three `${PAGES_URL}` curls in `.github/workflows/check-chart-drift.yml`
  (index fetch and tgz fetch in the pins step; index fetch in the chart-tag step).
- Leave `chart-release.yml` `PAGES_URL` alone: published index `urls` still resolve via
  the redirect (verified for a `.tgz`), so `helm repo add` keeps working.
- Leave the `agent` library index fetch alone (different Pages site, not redirected).
- Docs/README keep the `app-vitals.github.io` URLs; they still resolve.

### Local verification (done during planning)
With `curl -fsS` the lib reports `latest_chart_version=[]`; with `curl -fsSL` it reports
`1.32.391` and no chart versions missing a tag. `test-check-chart-drift.sh`: 66 passed.

### Tasks
| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| chart-drift-pages-redirect-1.1 | — | — | |

### Breaking Change Safety
Safe to deploy standalone: yes (workflow-only, additive flag).

### Decision Log
- Fix via `-L`, not by switching `PAGES_URL` to the custom domain — changing it would also change URLs stamped into the published index.
- Docs URL migration to the new domain deferred (not queued).
