# gh-auth-error — treat a gh 401 as an operational condition, not a captured exception

## Problem
When an agent's `GH_TOKEN` is rejected (`gh: Bad credentials (HTTP 401)`), `ghGraphql` throws a
plain `Error`. It propagates unguarded through `getCurrentUser` -> `getReviewCandidates()` ->
`runLoopTick` -> `extension.dispatchLoop` to the node-cron catch in the platform `boot.ts`, which
calls `reportCronFailure` -> `Sentry.captureException` once per tick. A bad credential is a
configuration condition, not a code defect: it floods Sentry (Sentry issue VITALS-OS-4N) and
buries real exceptions. It also aborts the whole tick (dev-task/patch/merge too).

## Goals
- A 401 is distinguishable from other gh failures (typed error).
- A 401 at the loop tick produces a rate-limited `console.warn` and skips the tick; no `captureException`.
- A dead agent is not silent: an alert fires on the warn.

## Non-goals
- TLS handshake timeouts and other transient gh errors keep throwing and keep reaching Sentry,
  unchanged. They may be a deliberate health signal; tracked in a separate session.
- No change to retry behavior, `ghJson`/`ghRun` retry, or the transient regex.
- Sentry issue VITALS-OS-4N is resolved (not archived) after deploy.

## Success Criteria
- `ghGraphql`, `ghJson`, `ghRun` throw `GhAuthError` on a 401 / Bad credentials stderr.
- A tick hitting `GhAuthError` emits at most one warn per window, no Sentry exception, and does not crash the cron callback.
- An alert exists for the warn.

## Priorities & Sequence
Producer (`app-vitals/agent`) first; consumer here only after the released package is pinned.

## Repos
app-vitals/agent (producer), app-vitals/shipwright (consumer)
