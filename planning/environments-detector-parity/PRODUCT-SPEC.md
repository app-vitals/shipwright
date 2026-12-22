# Environments scan and readiness scorer parity

## Problem

`plugins/shipwright/scripts/environments-scan.ts` (the environments patrol) and
`plugins/shipwright/scripts/readiness-detectors.ts` (the agent-readiness scorer) each implement
the same environments checks separately. A check can pass in one and fail in the other, and
`readiness-patrol-agreement.integration.test.ts` covers only `lockfile` and `tool-versions`.

Reproduced on small fixtures (scan finding vs scorer result):

- **staged-canary:** a Go repo whose CI runs `go vet -tags integration,canary` passes the scan
  (`CANARY_RE` matches the bare word `canary`) but fails the scorer, which wants a Rollout,
  Flagger or traffic-split definition, or staging and production named as deploy targets. The
  repo can never reach readiness level 4 and the patrol never files a task. A staging-then-
  production pipeline fails the scan and passes the scorer.
- **preview-environment:** a compose file plus a CI job that runs a generic `test` step passes
  the scan and fails the scorer (needs e2e, smoke, playwright or cypress in the same workflow).
  The scan also accepts extra entry-point names (`dev:up`, `dev-up`, `start:all`, `bootstrap`,
  prefix matches); the scorer does not.
- **tracing-metrics:** the scan's `otel` has no word boundary, so `hotel-sdk` passes; the scorer
  rejects it. The scorer accepts New Relic, Honeycomb, Datadog and collector config files; the
  scan does not.
- **error-tracking:** the scan misses Java's `io.sentry` and reads manifests only; the scorer
  accepts it and also accepts Sentry config files.
- **structured-logging:** the scan searches source files; the scorer searches manifests plus Go
  `log/slog` imports. No disagreement reproduced on `slog`, but the logic differs.

## Requirements

1. A check cannot pass in one place and fail in the other. The scan reuses the scorer's
   detectors for the five shared checks (preview-environment, structured-logging,
   error-tracking, tracing-metrics, staged-canary).
2. For the five shared checks, where the scorer returns `n/a` (no recognised toolchain) the
   scan still files a finding, so gaps in unrecognised repos are not hidden. Agreement means:
   for those five checks the scan files a finding exactly when the scorer's result is not
   `pass`. The two checks the scan keeps its own gating for are unchanged: `lockfile` files only
   when the scorer returns `fail` (`=== "fail"`, so `n/a` files nothing, e.g. Maven-only repos),
   and `tool-versions` files only when the scorer returns `fail` and the repo has at least one
   manifest (`fail && manifests.length > 0`).
3. The agreement test covers all seven environments checks with fixtures for each case above,
   including a Go `canary` build tag as a regression fixture.
4. Findings and the tasks created from them state why the check matters, exactly what passes it
   (taken from one source beside the detector), how to choose what fits the repo rather than
   forcing a fixed setup, and how to waive the check when it does not apply. No finding points
   at this project's own setup as the reference.

## Non-goals

Changing what the scorer accepts, other than where the scan's wider rules proved right in review.
