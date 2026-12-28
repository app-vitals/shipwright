# Plan: sentry-4xx-noise

Expected 4xx client errors (409 claim races, 404, 403, 400) were reaching Sentry as unhandled errors from the shipwright task-store and metrics services. Error-patrol theme 1; closes the 4xx-related blocked `error-*` tasks once deployed.

## Pass 1

### Root cause

Not determined from the code. The originally suspected cause (ApiError exposing `statusCode` but not `status`, so `@sentry/hono`'s `defaultShouldHandleError` captures every ApiError before `app.onError` runs) is already fixed on main: both `ApiError` classes (task-store/src/errors.ts, metrics/src/lib/errors.ts) have a `get status()` alias, added in #3239 (2026-09-04). Checked against current main:

- `sentry()` from `@sentry/hono/bun` is mounted first (before `routeContextMiddleware` and `onError`) in task-store (`createTaskStoreApp`) and both metrics apps (api.ts), and only when `SENTRY_DSN` is set.
- task-store `onError` returns ApiError and 4xx HTTPException responses without capturing; metrics `makeOnError` captures an ApiError only when `statusCode >= 500`. Neither captures 4xx explicitly.
- Both services depend on `@sentry/hono` `^10.63.0`.

So no code path visible on main sends an ApiError 4xx to Sentry. Any 4xx issues still open in Sentry may predate #3239 or come from a build that did not include it; this cannot be established from the repo, and per team convention no investigate task is queued. What the code cannot tell us today is how often 4xx responses occur, because the ApiError branch emits no signal. That gap is what this plan addresses.

`app-vitals/agent` admin carries the same alias; `app-vitals/vitals-os` does not use the hono middleware.

### Design

- **No `status` alias work:** already on main (#3239); no `shouldHandleError` override, no `beforeSend`, no agent-lib release.
- **Keep visible (1.1):** in task-store `onError`'s ApiError branch emit `Sentry.metrics.count("api_client_error", 1, { attributes: { route, status, error_class } })` via a new task-store-local optional dep on `TaskStoreDeps` (e.g. `sentryMetrics?: { count(name, value, opts) }`, defined in `app.ts`; no-op when Sentry is unset). `deps.sentryClient` is typed `ErrorCapturingClient` from agent-lib, which has no `metrics` member, so it is not reused or widened there (no agent-lib release). The fakes in `app.sentry.smoke.test.ts` gain a metrics double. SDK is 10.73 (>=10.25 for metrics). 403 is counted, never alerted. This also gives evidence on whether 4xx volume is real after #3239.
- **Alert (2.1):** human step in the Sentry UI on sustained 409 rate.
- Not standardized: a shared beforeSend or shared ApiError package (separate refactor, not needed).

### Tasks

| Task | Repo | Depends on | HITL |
|---|---|---|---|
| sentry-4xx-noise-1.1 | app-vitals/shipwright | — | |
| sentry-4xx-noise-2.1 | app-vitals/shipwright | 1.1 | HITL |

```
[START]
  └─ 1.1 4xx counters + tests
        └─ 2.1 Sentry 409 alert (HITL)
```

Safe to deploy standalone: yes (additive; counters are no-ops without Sentry).

### Decision Log

Interactive session; decisions agreed with Dan in thread:
- No shared agent-lib hook.
- Revised after review of #6823: the `status` alias task (former 1.1) was dropped because the alias already exists on main (#3239). The root cause of any residual 4xx Sentry noise is not determinable from the code, so no cause is asserted; former 1.2 became 1.1 and the plan keeps only the actionable work (counters, alert).
- Closing blocked 4xx error-* tasks and resolving their Sentry issues is bookkeeping, not a task; do it only if the counters show the noise is gone or the issues predate #3239.
