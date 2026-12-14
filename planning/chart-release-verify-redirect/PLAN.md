# Plan: chart-release-verify-redirect

## Design
- **CI/shell only.** In `.github/workflows/lib/chart-release.sh` (`wait_for_live_index`), change `curl -fsS` to `curl -fsSL`. `file://` inputs used by existing tests are unaffected.
- **Do not change `PAGES_URL`**: it feeds `helm repo index --url` (chart-release.yml:241), so changing it would rewrite chart tarball URLs in the index.
- **Test** in `.github/workflows/test-chart-release.sh` (run by ci.yml): start a throwaway python3 `http.server` handler that 301s `/old/index.yaml` to `/new/index.yaml`; assert `wait_for_live_index` returns 0 via the old URL and that a version absent from the index still fails. Kill the server on exit.
- Breaking change scan: none. Safe to deploy standalone: yes.
- Verified locally 2026-12-14: current function fails against `app-vitals.github.io/shipwright/index.yaml` (301), passes with `-L`.
- Open question: Chart Release run at 04:20 UTC passed against the same URL; when the redirect began is unconfirmed.

## Tasks
| ID | Title | Deps | HITL |
|---|---|---|---|
| chart-release-verify-redirect-1.1 | fix: follow redirects when verifying the live chart index | — | |

## Dependency Map
[START] └─ chart-release-verify-redirect-1.1 (no deps)

## Decision Log
- Test server: python3 http.server handler (Dan: "whatever is easiest").
