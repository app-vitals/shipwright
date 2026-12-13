# Plan: ci-flakes-2026-12

Recent CI flakes in `app-vitals/agent` (runs since 2026-12-08) and `app-vitals/shipwright` (since 2026-12-12). Task id stem: `ci-flakes-2026-12-N.M`. No product spec.

## Pass 1 — 2026-12-13 — specs none

### Design

- **Playwright install (both repos).** The runner's `packages.microsoft.com` apt source returns 403, so `apt-get update` and `playwright install --with-deps` fail. Neither repo needs that source. Remove any apt source pointing at it before installing. Shipwright has this step in `.github/actions/install-playwright`, whose retry cannot get past a persistent 403; agent runs the install inline in two places in `ci.yml` with no retry.
- **gh-routing test (agent).** `runtime/gh-routing.integration.test.ts`, "model session: gh works with a placeholder, no -R and no owner hint", hit the 5000 ms default test timeout with a dangling process. Find where the time goes before changing the limit.

Left out: an npm publish 500, a Docker Hub login failure, a test job that hung to its 8 minute limit and a preview deploy that was not ready in time (each seen once). The consumer-smoke `bun add` failure is already fixed.

### Tasks

| Id | Repo | Title | Depends on | HITL | Complexity | Model |
|----|------|-------|-----------|------|-----------|-------|
| 1.1 | shipwright | ci: drop the Microsoft apt source before installing Playwright | — | | 1 | haiku |
| 1.2 | agent | ci: drop the Microsoft apt source before installing Playwright | — | | 2 | haiku |
| 1.3 | agent | test: fix the gh-routing placeholder test timing out | — | | 3 | sonnet |

### Dependency map

```
[START]
  ├─ 1.1
  ├─ 1.2
  └─ 1.3
```

### Breaking change safety

CI and test changes only. All tasks are safe to deploy standalone.

### Decision log

- Scope is the flakes only; passing each repo's own database variable names to the environment integration check was offered and left out by the requester.
