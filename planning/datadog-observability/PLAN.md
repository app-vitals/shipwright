# Plan: datadog-observability

## Pass 1

### Approach
Detector work builds on `environments-detector-parity` (scan delegates to the scorer's detectors
in `readiness-detectors.ts`), so provider support lands once. Error patrol gets a provider
interface with Sentry behind it, then a Datadog backend.

### Design
- **Detectors:** add providers to `readiness-detectors.ts` with two evidence levels.
  Dependency-only evidence counts for single-purpose tools (Sentry, Rollbar, Bugsnag). Multi-purpose
  vendors (Datadog, PostHog, New Relic) need a usage marker: `dd-trace` counts for tracing/metrics
  only; Datadog logging needs `DD_LOGS_INJECTION`, a logs transport or `logs_enabled`; PostHog
  counts only for error tracking and only with exception-capture config or calls. Negative
  fixtures (analytics-only PostHog, APM-only Datadog) must still fail.
- **Patrol:** `scripts/error-patrol/` gains a provider interface (list issues, issue detail,
  map to repo, resolve); Sentry moves behind it with `SENTRY_BASE_URL`. Datadog uses
  `POST /api/v2/error-tracking/issues/search` and `PUT /api/v2/error-tracking/issues/{id}/state`
  with `DD_API_KEY`, `DD_APP_KEY`, `DD_SITE`; service-to-repo mapping via the `service` tag.

### Tasks
| Task | Depends on | Blocks |
|---|---|---|
| datadog-observability-1.1 | environments-detector-parity-1.1, environments-detector-parity-2.1 | |
| datadog-observability-2.1 | — | 2.2, 3.1 |
| datadog-observability-2.2 | 2.1 | 3.2 |
| datadog-observability-3.1 | 2.1 | 3.2 |
| datadog-observability-3.2 | 3.1, 2.2 | |

### Breaking Change Safety
All tasks are additive or behavior-preserving refactors; Sentry stays the default provider.
Safe to deploy standalone: yes.

### Decision Log
- Dropped a separate shared-table refactor: defaulted to building on environments-detector-parity.
- Rollbar/Bugsnag/others deferred: no evidence of demand.
- Datadog scopes (`error_tracking_read`/`error_tracking_write`) come from public docs; 3.1 re-verifies.
