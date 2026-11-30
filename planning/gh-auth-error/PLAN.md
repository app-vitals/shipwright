# Plan — gh-auth-error

## Pass 1 — 2026-11-30 — specs 1

### Design
**Traced path (today):** `ghGraphql` throws (`agent/runtime/gh-helpers.ts`) -> `getCurrentUser` ->
`getReviewCandidates()` (`agent/src/coding/loop-orchestrator.ts` ~2046, unguarded) ->
`extension.dispatchLoop` (`agent/src/coding/extension.ts:201`) -> node-cron catch in platform
`boot.ts` -> `reportCronFailure` -> `Sentry.captureException`.

**Producer (app-vitals/agent):** add `GhAuthError extends Error` in `runtime/gh-helpers.ts`; `ghGraphql`,
`ghJson`, `ghRun` throw it when stderr matches `/Bad credentials|HTTP 401/`. Additive; message format unchanged.

**Consumer (shipwright):** catch `GhAuthError` in `dispatchLoop` (or `runLoopTick`'s candidate collection),
`console.warn` with a stable prefix, rate-limited (once per 15 min per process), skip the tick, return.
Other errors still rethrow to `reportCronFailure`. The alert is a Sentry log alert on the stable prefix (human step).

### Tasks
| Task | Repo | Depends on | HITL |
|---|---|---|---|
| gh-auth-error-1.1 | app-vitals/agent | — | |
| gh-auth-error-1.2 | app-vitals/shipwright | 1.1 | |
| gh-auth-error-2.1 | app-vitals/shipwright | 1.2 | |
| gh-auth-error-2.2 | app-vitals/shipwright | 2.1 | ⚠ HITL |

```
[START]
  └─ gh-auth-error-1.1 (producer: GhAuthError)
        └─ gh-auth-error-1.2 (release gate)
              └─ gh-auth-error-2.1 (consumer: catch, warn, skip tick)
                    └─ gh-auth-error-2.2 (HITL: Sentry alert + resolve VITALS-OS-4N)
```

### Breaking Change Safety
All additive. `GhAuthError extends Error` keeps `message` identical, so existing consumers are unaffected. Safe to deploy standalone: yes (each task).

### Decision Log
(interactive pass; decisions agreed with Dan in chat: 401 only, TLS untouched, resolve-not-archive.)
