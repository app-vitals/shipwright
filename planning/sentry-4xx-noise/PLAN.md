# Plan: sentry-4xx-noise

Expected 4xx client errors (409 claim races, 404, 403, 400) were reaching Sentry as unhandled errors from the shipwright task-store and metrics services. Error-patrol theme 1; closes the 4xx-related blocked `error-*` tasks once deployed.

## Pass 1

### Root cause

`@sentry/hono`'s `sentry()` middleware calls `captureException` in its response handler (`shared/middlewareHandlers.js`, `responseHandler`) unless `defaultShouldHandleError` says to skip. That default skips only when `error.status` is a number in 300-499. Shipwright's `ApiError` (task-store/src/errors.ts, metrics/src/lib/errors.ts) exposes `statusCode`, not `status`, so the middleware treats every ApiError as an unhandled error and captures it with `handled: false`, before `app.onError` (which does skip ApiError) runs.

`app-vitals/agent` admin already fixed this with a `get status()` alias on its ApiError (admin/src/errors.ts). `app-vitals/vitals-os` does not use the hono middleware: `makeOnError` captures an ApiError only when `statusCode >= 500`. Only shipwright needs the fix.

### Design

- **Skip (1.1):** add `get status(): number { return this.statusCode; }` to both ApiError classes, matching the agent precedent. No `shouldHandleError` override, no `beforeSend`, no agent-lib release.
- **Keep visible (1.2):** in task-store `onError`'s ApiError branch emit `Sentry.metrics.count("api_client_error", 1, { attributes: { route, status, error_class } })` via the existing optional `deps.sentryClient` (no-op when Sentry is unset). SDK is 10.73 (>=10.25 for metrics). 403 is counted, never alerted.
- **Alert (2.1):** human step in the Sentry UI on sustained 409 rate.
- Not standardized: a shared beforeSend or shared ApiError package (separate refactor, not needed).

### Tasks

| Task | Repo | Depends on | HITL |
|---|---|---|---|
| sentry-4xx-noise-1.1 | app-vitals/shipwright | — | |
| sentry-4xx-noise-1.2 | app-vitals/shipwright | 1.1 | |
| sentry-4xx-noise-2.1 | app-vitals/shipwright | 1.2 | HITL |

```
[START]
  └─ 1.1 status alias + tests
        └─ 1.2 4xx counters (same branch)
              └─ 2.1 Sentry 409 alert (HITL)
```

Safe to deploy standalone: yes (additive; no consumer reads `status` on ApiError today).

### Decision Log

Interactive session; decisions agreed with Dan in thread:
- `status` alias instead of `shouldHandleError` or `beforeSend` (precedent in agent admin).
- No shared agent-lib hook.
- Closing the blocked 4xx error-* tasks and resolving their Sentry issues is bookkeeping after 1.1 deploys, not a task.
