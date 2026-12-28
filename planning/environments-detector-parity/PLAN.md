# Plan: environments-detector-parity

## Pass 1 — 2026-12-22 — specs 1

### Design

**Approach.** `scanRepo` in `plugins/shipwright/scripts/environments-scan.ts` already delegates
`lockfile` and `tool-versions` to the scorer (`detectDependenciesPinned`,
`detectToolVersionsPinned`). Extend that to the other five checks, calling
`detectPreviewEnvironment`, `detectStructuredLogging`, `detectErrorTrackingConfigured`,
`detectTracingMetricsInstrumented` and `detectStagedCanaryDeploy` from
`readiness-detectors.ts`, and delete the scan's duplicate regexes (`LOGGING_RE`, `ERROR_RE`,
`TRACE_RE`, `CANARY_RE`, `BRINGUP_*`, `RUNNER_FILE_RE`, `TEST_CMD_RE`). The scan keeps its own
finding titles, routes, priorities and `paths`.

**Verdict rule.** For the five shared checks, a finding is filed when the scorer's result is
not `pass` (`fail` or `n/a`); `n/a` (no recognised toolchain) still files a finding so gaps in
unrecognised repos are not hidden. Existing behaviour is kept for the other two: `lockfile`
files only on `=== "fail"` (`n/a` files nothing), and `tool-versions` files only on
`fail && manifests.length > 0`.

**Behaviour changes that follow (accepted, scorer wins):** `dev:up`/`bootstrap`-style entry
points and generic `test` CI steps stop satisfying preview-environment; a bare `canary` word and
bare `otel` substring stop satisfying staged-canary and tracing-metrics; Java `io.sentry`, Sentry
config files, New Relic/Honeycomb/Datadog and collector config files start satisfying their checks.

**Guidance in findings.** Each environments finding and its task states: Why, To pass, Fit to this
repo, and Not applicable (waiver). The "To pass" text lives in one table beside the detectors so it
cannot drift from what is checked. The Shipwright-specific preview reference is removed.

**Test layers.** Unit for the scan and guidance rendering; integration for scan/scorer agreement
over fixture repos on disk (existing `readiness-patrol-agreement.integration.test.ts`).

### Tasks

| Task | Title | Depends on | Branch |
|---|---|---|---|
| environments-detector-parity-1.1 | fix: scan reuses scorer detectors for the five shared checks | — | fix/environments-detector-parity-shared-detectors |
| environments-detector-parity-1.2 | test: agreement test covers all seven environments checks | 1.1 | fix/environments-detector-parity-shared-detectors |
| environments-detector-parity-2.1 | feat: environments tasks explain why and how to pass | 1.1 | feat/environments-detector-parity-finding-guidance |

### Dependency Map

```
[START]
  └─ environments-detector-parity-1.1 (no deps)
        ├─ environments-detector-parity-1.2 (same branch/PR as 1.1)
        └─ environments-detector-parity-2.1 (own PR)
```

### Breaking Change Safety

No exported API is removed that other modules consume beyond `scanRepo` (signature unchanged).
Task 1.1 must grep for importers of any scan constant it deletes. Safe to deploy standalone: yes.
Tasks 1.1 and 1.2 are bundled so the agreement test never lands red against the old scan.
