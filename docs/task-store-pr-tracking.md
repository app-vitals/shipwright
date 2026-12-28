# Task Store — PR Records & Checks

Companion to [`task-store.md`](./task-store.md). The HTTP service is covered in [`task-store-http-service.md`](./task-store-http-service.md), and task lifecycle and dependency rules in [`task-store-lifecycle.md`](./task-store-lifecycle.md); this one covers PR origin metrics, verification checks, expanding `GET /prs/:id`, and CI workflow results. Quality recording and review passes are in [`task-store-quality-recording.md`](./task-store-quality-recording.md); skip tracking, the other dispatch guards and block episodes are in [`task-store-dispatch-guards.md`](./task-store-dispatch-guards.md). Endpoint shapes live in [`task-store/openapi.json`](../task-store/openapi.json).

---

## PR origin metrics

`PullRequest` carries four nullable, purely additive origin-tracking columns: `origin` (a
`PrOrigin` enum — `shipwright` | `ci` | `dependency_bot` | `human` | `unknown`), `authorLogin`,
`headRef`, and `title`. `origin` is **first-write-wins**: once set, no later write ever overwrites
it — see `PullRequestService.stampOrigin()`. `authorLogin`/`headRef`/`title` are written
unconditionally by whichever call site supplies them — the latest known value always wins for
those three. Three call sites write these fields:

1. `TaskService.update()` — when a PATCH sends `status: "pr_open"` and the resulting `pr` is
   non-null (either supplied in the same PATCH or already on the row), the task-store stamps
   `origin: "shipwright"` on the linked `(repo, pr)` PullRequest row **in the same transaction** as
   the task write — no extra API call from `dev-task/SKILL.md`/`unblock.md`. A PATCH that would leave
   `status: "pr_open"` with `pr` null (neither supplied nor already on the row) is rejected with
   `400` — this invariant is enforced server-side, not just by convention.
2. `PullRequestService.claim()` (`POST /prs/claim`) — accepts optional `authorLogin`, `headRef`,
   and `title` fields, which are stored unconditionally (latest value always wins), plus the
   origin-only signals `authorIsBot`, `hasAutomatedLabel`, and `hasShipwrightLabel` (consumed by
   `deriveOrigin()` and not persisted). After every
   successful claim (update or create branch), looks up whether a Task row links `(repo, prNumber)`
   and derives a `PrOrigin` via the pure `deriveOrigin()` helper (`task-store/src/pr-origin-derivation.ts`),
   then calls `stampOrigin()` atomically with the claim write. A task-row match or `hasShipwrightLabel` wins over any
   author/branch-based signal — see [metrics-api.md](./metrics-api.md#origin-classification-rules) for
   the exact precedence table `deriveOrigin()` implements.
3. `POST /prs/census` — a batch upsert (`{repo, prNumber, origin?, authorLogin?, headRef?, title?,
   state?, mergedAt?, prCreatedAt?, commitCount?, commitsDocsRefresh?, commitsReviewPatch?,
   commitsCiFix?, commitsImplementation?}[]`, capped at 200 entries per call) used by POM-4.1's
   repo-wide census sweep (see [agent-ops.md](./agent-ops.md#pr-origin-census-sweep)) to backfill
   origin/author/branch/title/commit-count metrics for PRs the pipeline never claimed directly. It
   never touches claim/phase/review/patch/blocked fields, so it's safe to run alongside
   review/patch/merge's separate `POST /prs/claim` lock. New rows get `phase=null`,
   `reviewState="pending"`, `staged=false`. The five commit-count fields (CPP-1.1: `commitCount`,
   `commitsDocsRefresh`, `commitsReviewPatch`, `commitsCiFix`, `commitsImplementation`) are written
   unconditionally when supplied.

`GET /prs/census/cursor?repo=org/name` returns `{ cursor }` — the max `mergedAt` among rows scoped
to `repo` with a non-null `origin`, or `null` when none exist — the incremental search window the
census sweep uses to avoid re-scanning the same PRs every run.

**PR repo scoping.** Agent-token access to `/prs` is limited to the token's `repos`; admin tokens are unrestricted. An empty array (`repos: []`, including the resolver-outage fail-safe in the PR origin metrics section) means *zero access*, never "all repos". Out-of-scope behavior by route:

| Route | Out-of-scope / `repos: []` result |
|-------|------------------------------------|
| `GET /prs` | Filtered to scoped repos (ANDed with `?repo`/`?org`); `[]` returns an empty list |
| `POST /prs/claim` | `400` |
| `POST /prs/claim-next` | Only in-scope PRs are eligible (`204` when none) |
| `POST /prs/census`, `GET /prs/census/cursor` | `403` |
| `/prs/:id` and `/prs/:id/*` | `404` — identical to a missing PR, so out-of-scope ids can't be probed |

`GET /prs` accepts `?origin=shipwright,ci` (comma-separated) to filter by any of the given values.

`GET /prs` also accepts `?updatedSince=` (`updatedAt >= value`, inclusive) and `?updatedBefore=` (`updatedAt < value`, exclusive), a half-open pre-filter on the row's last update, and `?anchorFrom=` / `?anchorTo=`, which bound the PR's window anchor `mergedAt ?? createdAt` (matching the metrics client's `prAnchor`/`inWindow`) inclusively on both ends, `[anchorFrom, anchorTo]`. All take ISO timestamps; an unparseable value is a `400`. They are ANDed with every other filter, and absent they change nothing. `mergedAt` is stored as an ISO string, so its comparison is lexical against the normalized `toISOString()` form of the bound.

`GET /prs` also accepts `?verdict=perfect|missed` (PRs whose `verdictOutcome` is that value; any other value is a `400`), `?session=<slug>` (PRs whose linked task belongs to the session: the stored `taskId` is a task of the session, or a task of the session points at the PR by repo and PR number) and `?blocked=false` (exactly the PRs `?blocked=true` leaves out: neither the PR nor a linked task is blocked). All three are applied by the store, so `total` counts the filtered set and `nextCursor` pages it; `blocked` filtering wraps an offset in the cursor as before. Omitting them changes nothing.

`GET /prs` also accepts `?verdictFrom=` / `?verdictTo=`, which bound the PR's quality anchor inclusively on both ends, `[verdictFrom, verdictTo]`, exactly as the metrics `qualityPrAnchor` + `inWindow` place a PR: `verdictEvaluatedAt` for a PR whose verdict is `closed_without_merge`, `mergedAt` for any other verdict (`perfect`, `missed`, `blank`), and no anchor, so excluded, for a PR with no verdict or no usable anchor time. They take ISO timestamps (an unparseable value is a `400`), are ANDed with every other filter, and absent they change nothing.

**Known gap:** a PR that never goes through the `pr_open` transition, `POST /prs/claim`, or the
census sweep has no PullRequest row at all, and therefore no `origin`. As of POF-3.1, this gap
was closed for the (since removed) deploy command's canary-revert PR: immediately after `gh pr create` succeeded,
the command called `POST /prs/census` directly with `origin: "shipwright"` and `state: "open"` to
stamp the revert PR at creation time, avoiding any reliance on the census sweep to classify it.
Older canary-revert PRs that merged before POF-3.1 shipped may have `origin=null` (`unknown`),
though the census sweep will eventually backfill them as `human` (via author login) once it runs.
Historical backfill via a one-time script remains out of scope.

## Verification checks

`VerificationCheck` is an append-only per-check outcome record (mirrors `PrFinding`/`TaskEvent` — a race-safe `INSERT`, not a JSON blob) belonging to exactly one parent: a `Task` (recorded while still in progress, before a PR exists) or a `PullRequest` (recorded once a PR is open). Prisma has no schema-level XOR constraint across the two nullable FK columns, so "exactly one of `taskId`/`prId`" is enforced by `VerificationCheckService.record()` — supplying neither or both is `400`.

`status` is `ran_passed | ran_failed | skipped | timed_out`. `reasonCategory` is a closed set of ENVIRONMENTAL causes (`check_timeout | install_timeout | resource_limit | missing_tool | missing_secret | missing_dependency | not_configured | learned_skip`) and is only valid alongside `status: skipped | timed_out` — a `ran_failed` row (the check ran and produced a genuine failure) must never carry one; that combination is rejected server-side, not just by convention. `learnedFromCategory` is only valid alongside `reasonCategory: learned_skip`, and must not itself be `learned_skip` — both rules are enforced in the same `record()` call.

`POST /verification-checks` records one outcome. `GET /verification-checks` supports four mutually-exclusive query modes: `?taskId=` and `?prId=` (ordered by `at` ascending, default `limit=50`, `404` if the referenced task/PR doesn't exist), `?repo=`+`?checkName=` together (LVB-4.4's skip-locally learning trigger — spans every task/PR that ever recorded that repo+check pair, so an unmatched pair returns `200` with an empty list rather than `404`, and is ordered by `at` **descending** so a caller can walk backward from the most recent outcome to detect a consecutive skipped/timed_out streak), and `?since=` (every check whose `at` is at or after that ISO timestamp across all tasks and PRs in the caller's account and repos, ordered by `at` ascending — the admin adherence report's bulk enrichment reads a window's checks this way instead of once per task; a malformed value is `400`).

Any mode also takes `?latest=true`, which reduces the result to the most recent check per `checkName` (max `at`; on a tie the earlier row in `at, id` order wins; sorted by `checkName` with `localeCompare`) — which the admin verification card renders as served. All names come back in one response, so `limit` and `cursor` are ignored and `nextCursor` is `null`; `total` is the number of rows returned. `latest=false` or omitting it leaves the list unchanged, and any other value is `400`.

`GET /verification-checks/summary?from=&to=` counts checks by `checkName` and `status` in one grouped query, for the half-open window `[from, to)` on `at`. Both bounds are required ISO timestamps; a malformed value or `from` not earlier than `to` is `400`. The response is `{ from, to, checks: [{ checkName, status, count }] }`, sorted by check name then status, with empty pairs omitted. Agent tokens count only rows in their own account and token repos; admin tokens see everything and may narrow with `?accountId=`. The route is off the MCP surface (`verification-checks_summary` is in the exclusion list).

### Environment-integration outcomes

The dev-task Step 8 check named `environment-integration` (see [`agent-environments.md`](./agent-environments.md)) records one row per run, using only the existing statuses and the existing closed `reasonCategory` set (no new category). Every outcome is fail-soft and never blocks the PR.

| Outcome | `status` | `reasonCategory` |
|---------|----------|------------------|
| Integration layer passed | `ran_passed` | none |
| Integration layer failed | `ran_failed` | none (the server rejects a reason on `ran_failed`) |
| Agent has no services (`no_services`) | `skipped` | `not_configured` |
| Repo has no integration layer (`no_integration_layer`) | `skipped` | `not_configured` |
| Service not ready within 60 s (`not_ready`) | `skipped` | `missing_dependency` |
| Task database could not be created (`create_failed`) | `skipped` | `missing_dependency` |
| Run exceeded its 540 s budget (`over_budget`) | `timed_out` | `check_timeout` |
| Required credential absent (`missing_credential`) | `skipped` | `missing_secret` |

**Scoping (SSP-6.10).** Agent tokens are restricted to their repos and account. `POST` requires `repo` in the token's repos (`403` otherwise) and a parent task/PR inside the token's repos and account (`404`, indistinguishable from missing); the row is stamped with the parent's `accountId`. `?taskId=`/`?prId=` reads `404` for out-of-scope parents; `?repo=`+`?checkName=` returns only the caller's account rows, and an out-of-scope `repo` returns an empty list. Admin tokens are unrestricted and may narrow the repo+check history with `?accountId=`.

Full request/response shapes live in the OpenAPI spec, per this doc's existing pointer convention.

## Expanding `GET /prs/:id`

`GET /prs/:id?expand=task,ci,passes,events` returns the PR together with the joined data under an `expanded` object, so a detail view needs one read instead of five. Values are comma-separated and any subset may be asked for; only the requested keys appear. An unknown value is a `400`.

| Value | `expanded` key | Content |
|---|---|---|
| `task` | `task` | The task that opened the PR (by its task id, else by repo and PR number within the PR's account); `null` when none |
| `ci` | `ci` | The PR's CI results, as `GET /prs/:id/ci-results` |
| `passes` | `passes` | The review passes, oldest first, as `GET /prs/:id/review-passes`; each finding also carries its derived `outcome` (`fixed`, `rejected`, `open at merge`, `not posted`, `unknown`), the value `GET /review-findings` reports |
| `events` | `events`, `eventsTruncated` | The first 100 events, oldest first; `eventsTruncated` is `true` when the trail is longer (page the rest with `GET /prs/:id/events`) |

Without `expand` (or with an empty one) the response is unchanged and has no `expanded` key. The PR is loaded through the same scoped read as before, so an out-of-scope or other-account PR is the same masked `404` whether or not `expand` is set; the joins are keyed by that PR and its own account.

## CI workflow results

### Stored results and base-red

`CiCheckResult` stores one row per account, repo, commit and workflow name (a multi-job or matrix
workflow is one result). The agent's PR-state pass sends them with `PATCH /prs/:id` `ciResults`
(at most 200 per call); a resend upserts the same row, so it never duplicates. Each result carries
`phase` (`pre_merge` = final head commit, `post_merge` = merge commit), `firstConclusion`,
`finalConclusion` (null = the run is still pending), `attemptCount`, optional `classification`
(`infra-flake` | `real-failure`, stored as sent), and `failedJobNames` (kept only when the final
conclusion is a failure; null when not read). Optional `attemptConclusions` gives every attempt
for the verdict. Every field is optional on the request: a caller sending none of them is
unaffected. `GET /prs/:id/ci-results` lists a PR's rows.

The verdict is derived server-side by `workflowVerdict` (`task-store/src/ci-verdict.ts`): none
when attempt 1 did not fail; `flake` when a later attempt passed; `real` when a later attempt
failed; `unknown` when never rerun (cancelled/skipped/pending reruns do not count).

The same write sets two PR columns from the PR's stored results via `baseRedAfterMerge`:
`ciBaseRed` is `true` when a `post_merge` result failed with a verdict other than `flake`, `false`
when green, flaky only, or no runs (`ciResults: []` records no CI), and `null` (provisional) while
a `post_merge` run is pending. `ciCheckedAt` is stamped once no result is pending, or when the
caller sends `ciFinalize: true` (the time cap passed: pending runs stay stored as pending and do
not count toward red). `GET /prs?state=merged&ciChecked=false` lists merged PRs still needing a
check; a complete PR drops out of it.

### Reading results

Two reads cover the stored results across PRs. Both are scoped to the caller's account (an agent token also sees only its own repos; an admin token is unrestricted and may narrow with `?accountId=`) and both are kept off the public MCP tool surface.

`GET /ci-results` lists results newest first by `createdAt` (when the result was first stored) and returns `{ results, total, limit, nextCursor }`. Filters, all optional: `repo`, `workflowName`, `phase` (`pre_merge` | `post_merge`), `verdict` (`flake` | `real` | `unknown`), and a time window `since` (inclusive) / `until` (exclusive) as ISO timestamps. `limit` defaults to 50 (at most 200); pass `nextCursor` back as `?cursor=` for the next page. A bad `phase`, `verdict`, timestamp or cursor is a `400`.

`GET /ci-results/summary` returns `{ groups }`, one per workflow name and phase (ordered by name, then phase), for the same filters except `verdict`. Each group has:

- `failedFirstAttempt`: results whose first attempt failed (those with a verdict), equal to `flake + real + unknown`. Results whose first attempt passed are not counted.
- `flake`, `real`, `unknown`: how many of those had each verdict.
- `denominator`: `flake + real`, the reruns the rate rests on.
- `flakeRate`: `flake / (flake + real)`, `null` when the denominator is 0 (no flakes and no real failures).
- `unknownShare`: `unknown / failedFirstAttempt`, `null` when no first attempt failed.

`denominator` and `unknownShare` sit beside the rate so a rate built on few reruns, or on mostly unreadable ones, is visible as such: a `flakeRate` of `1` with a `denominator` of 1 and an `unknownShare` of 0.9 is weak evidence.
