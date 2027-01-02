# Metrics API response shapes

> Response shapes for the coverage, readiness and merged-PRs routes. The route list is in [metrics-api.md](./metrics-api.md); the service overview is in [metrics.md](./metrics.md).

## `/metrics/coverage` response shape

Authenticated only — there is deliberately no `/public/metrics/coverage` (it returns `404`). Same bearer-token / session auth as the other `/metrics/*` routes. The data comes from the task store's `GET /coverage-snapshots/latest` and `GET /coverage-snapshots`, read with the same bearer token the `/prs` calls use; offline/fixtures mode serves canned snapshots.

```jsonc
{
  "data": {
    "repos": [
      {
        "repo": "org/repo",
        "linesPct": 82.5,
        "branchesPct": 75.5,      // null when the reporter sent no branch counts
        "functionsPct": 90,       // null when the reporter sent no function counts
        "commitSha": "f6e5d4c3b2a1",
        "measuredAt": "2026-06-18T12:00:00.000Z",
        "deltaVsPrevious": 1.5,   // linesPct minus the previous snapshot's; null with a single snapshot
        "stale": false            // true when measuredAt is more than 14 days old
      }
    ],
    "trend": [
      { "repo": "org/repo", "measuredAt": "2026-06-10T12:00:00.000Z", "commitSha": "a1b2c3d4e5f6", "linesPct": 81 }
    ]
  },
  "meta": { /* standard envelope */ }
}
```

`repos` holds the newest snapshot per repo, ordered by repo. `trend` holds every snapshot whose `measuredAt` falls inside the requested date range (`preset` or `from`/`to`, defaulting to `today`), oldest first. Staleness is judged against the service clock.

## `/metrics/readiness` response shape

Authenticated only — there is deliberately no `/public/metrics/readiness` (it returns `404`). The data is the task store's `GET /readiness/summary` (RDY-4.1), read with the service's own bearer token and returned unchanged inside the standard envelope; offline/fixtures mode serves a canned summary. A provider without readiness support answers `501`.

```jsonc
{
  "data": {
    "changeWindowDays": 30,        // echoed from ?changeWindowDays= (default 30); the window every levelChange uses
    "percentAtOrAboveFloor": 50,   // % of non-stale repos at Level 3+; null when none
    "repoCount": 2,                // non-stale repos behind the percentage
    "staleCount": 1,               // repos whose latest snapshot is over 7 days old or was recorded under an older catalogue version
    "levelDistribution": { "0": 0, "1": 0, "2": 1, "3": 0, "4": 1, "5": 0 },
    "repos": [
      {
        "repo": "org/repo",
        "level": 2,
        "levelChange": 1,          // level now minus the level at the window start; null when unknown or stale
        "anyOwnerRunning": false,  // true when at least one owning system cron is enabled and covers the repo
        "failingChecks": [
          { "id": "preview-environment", "title": "Preview environment", "reason": "no preview workflow", "level": 3, "owner": "environments", "ownerRunning": false }
        ],
        "cronLevels": { "environments": 2, "docs-freshness": 4 },   // level per system cron id; null when stale
        "crons": [
          { "cron": "environments", "level": 2, "levelChange": 1, "cronOff": null, "failingAtNextLevel": true, "openTasks": 1, "waitingTasks": 0, "session": "environments-repo" }
        ],                         // one entry per owning cron; empty when stale. cronOff: "disabled" | "out_of_scope" | null
        "scoredAt": "2026-06-18T12:00:00.000Z",
        "stale": false
      }
    ],
    "trend": [
      { "weekStart": "2026-06-13T12:00:00.000Z", "weekEnd": "2026-06-20T12:00:00.000Z", "percentAtOrAboveFloor": 50, "repoCount": 2 }
    ]                              // 12 weekly points, oldest first
  },
  "meta": { /* standard envelope */ }
}
```

`ownerRunning` is computed by the task store: false when the owner system cron is disabled, missing or not scoped to the repo (the `operator` owner is always true).

## `/metrics/merged-prs` and `/public/metrics/merged-prs` response shape

Both routes return the same envelope shape (`data` scoped to all repos on the authenticated route, to the configured public repo on the public route):

```jsonc
{
  "data": {
    "from": "2026-06-01T00:00:00.000Z",
    "to": "2026-06-07T23:59:59.999Z",
    "groupBy": "week",
    "repos": [
      {
        "repo": "org/repo",
        "total": 10,
        "byOrigin": { "shipwright": 4, "ci": 2, "dependency_bot": 3, "human": 1, "unknown": 0 },
        "avgCommitCount": 4,
        "commitBreakdown": { "docsRefresh": 0.5, "reviewPatch": 1.5, "ciFix": 0.5, "implementation": 1.5 }
      }
    ],
    "trend": [
      {
        "period": "2026-06-01",
        "repo": "org/repo",
        "byOrigin": { "shipwright": 2, "ci": 1, "dependency_bot": 0, "human": 0, "unknown": 0 }
      }
    ]
  },
  "meta": { "dateRange": { "from": "…", "to": "…" }, "generatedAt": "…", "queryTimeMs": 3 }
}
```

`repos[]` totals each merged PR in the window by repo × origin; `trend[]` breaks the same counts down by time bucket (`period`, a day `YYYY-MM-DD` or Monday-anchored ISO-week start date depending on `groupBy`) × repo. Origin follows the POM-1.1 taxonomy (`shipwright | ci | dependency_bot | human`); a PR whose origin was never stamped (`null`) is counted under `unknown`. Only `state:"merged"` PRs are counted — open and closed PRs are excluded.

**`avgCommitCount` / `commitBreakdown` (CPP-1.3):** each `repos[]` entry also reports the average real commit count per merged PR, scoped to `origin: "shipwright"` PRs with a non-null `commitCount` in the window (the "qualifying" set). `avgCommitCount` is `commitSum / qualifyingCount`; `commitBreakdown` splits that same average across the four pipeline phases the task-store's census sweep tracks — `docsRefresh`, `reviewPatch`, `ciFix`, `implementation` (each phase's summed commit count / `qualifyingCount`, so all five numbers sit on the same per-PR scale and the four breakdown values sum to `avgCommitCount`). A qualifying PR with a null value on one breakdown field (e.g. `commitsCiFix: null`) contributes `0` to that field's sum — only `commitCount` itself gates qualification. **When a repo/window has zero qualifying PRs, both `avgCommitCount` and `commitBreakdown` are `null`** (the whole breakdown object, not a partially-null one) — never `0`, since `0` would misleadingly read as "PRs merged with zero commits" rather than "no data."

**CI first-pass rate vs. commits-per-PR — do not conflate these.** They measure different things, from different systems, at different points in the pipeline:

- **CI first-pass rate** was a per-*task* metric (`% tasks with ci_fix_attempts == 0`) scoped to `/shipwright:dev-task`'s own pre-PR-open CI retry loop — how many times the CI-fix subagent had to retry before the PR was ever opened. It came from the legacy JSONL per-task metrics stream, which has since been retired (CPP-2.1); this service never had an equivalent endpoint for it, so there is no first-pass-rate figure served alongside commits-per-PR today.
- **commits-per-PR** (`avgCommitCount`/`commitBreakdown`, this endpoint) is a per-*PR* metric: the PR's real total commit count across **every** phase of its life — initial implementation, any review/patch cycles, any CI fixes *after* the PR was opened, and any docs-refresh commits — sourced from the task-store's `PullRequest.commitCount`/`commits*` columns, populated by the census sweep (CPP-1.1).

A task could have `ci_fix_attempts == 0` (a clean pre-open CI run) and still end up with a high `commitCount` from several rounds of post-open review/patch cycles, or vice versa — the two were never interchangeable, so don't read `avgCommitCount` as a proxy for how cleanly CI passed.

## See also

- [metrics-api.md](./metrics-api.md) — routes, params and derivation rules.
- [metrics-dashboard.md](./metrics-dashboard.md#dashboard-panels) — the panels that render these responses.
- [metrics.md](./metrics.md) — overview, auth and environment.

## Blocked work

`GET /metrics/quality/blocks` reads three things from the task store: the block-episode summary (`GET /block-episodes/summary`), every page of the `unnamed` category's episodes (`GET /block-episodes?category=unnamed`) and the waiting split of `GET /blocked-summary`. The usual `{ data, meta }` envelope carries:

```json
{
  "headline": { "blocks": 74, "openNow": 3, "named": { "count": 61, "total": 74, "ratio": 0.82 } },
  "categories": [
    {
      "category": "ci", "episodes": 20, "open": 1,
      "totalDurationMs": 72000000, "medianDurationMs": 1800000, "p90DurationMs": 14400000,
      "codes": [
        { "code": "main_red", "resolver": "either", "episodes": 20, "open": 1,
          "totalDurationMs": 72000000, "medianDurationMs": 1800000, "p90DurationMs": 14400000 }
      ]
    }
  ],
  "trend": [
    { "weekStart": "2026-11-30", "blocks": 12, "unnamed": 2,
      "categories": [{ "category": "ci", "episodes": 10, "totalDurationMs": 36000000 }] }
  ],
  "unnamedTexts": [{ "text": "dispatch stopped at <n>", "count": 4 }],
  "waitingOnDependency": 7,
  "reasonSources": {
    "sent": { "count": 40, "total": 60, "ratio": 0.667 },
    "parsed": { "count": 15, "total": 60, "ratio": 0.25 },
    "missing": { "count": 5, "total": 60, "ratio": 0.083 },
    "notRecorded": 14,
    "missingByMethod": [{ "method": "update", "count": 5, "total": 5, "ratio": 1 }]
  }
}
```

- The range selects episodes by start time. `openNow` (and each `open`) counts those of them that are still open; an open episode's duration is its elapsed time.
- `named` is the blocks outside the `unnamed` category over all blocks; `ratio` is null with no blocks. `trend[].unnamed` is the `unnamed` category's count for that week.
- `trend` weeks start on Monday in America/Los_Angeles, quiet weeks included.
- `unnamedTexts` is the ten most frequent texts among episodes in the `unnamed` category (`unclassified`, `other` and any code outside the table), with digits and commit ids replaced by `<n>`. Blank texts are not listed.
- `reasonSources` says how the reasons of the same blocks arrived: a code the writer `sent`, one `parsed` from the reason text, or `missing` (blank text, or text that matched nothing). Each share is out of the blocks with a recorded source; `notRecorded` counts the rest (block-reason switch off, or opened before the source was stored). In `missingByMethod`, `total` is all `missing` blocks and `method` is `unknown` when none was stored. `ratio` is null when `total` is zero, and `reasonSources` is null when the task store does not report it.
- `resolver` is null when the task store does not send it.
- `waitingOnDependency` is a current count, not bound to the range, and waiting is not blocked. It follows `accountId` and `repo`, and is 0 for `subjectKind=pull_request`.
