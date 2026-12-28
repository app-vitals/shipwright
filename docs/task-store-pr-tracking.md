# Task Store — PR Tracking & Dispatch Guards

Companion to [`task-store.md`](./task-store.md). The HTTP service is covered in [`task-store-http-service.md`](./task-store-http-service.md), and task lifecycle and dependency rules in [`task-store-lifecycle.md`](./task-store-lifecycle.md); this one covers PR origin metrics, verification checks, review passes (per-reviewer review outcomes and findings), a pointer to the CI workflow results docs, and the dispatch guards that keep the queue honest (skip tracking, the same-branch exclusivity guard, and the session archive sweep). Endpoint shapes live in [`task-store/openapi.json`](../task-store/openapi.json).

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
   author/branch-based signal — see [metrics.md](./metrics.md#origin-classification-rules) for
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

## Quality recording

The quality-recording fields (commits after open, human friction, linked defects, the quality verdict and the derived outcome fields) live in [`task-store-quality-recording.md`](./task-store-quality-recording.md). Split out of this page to stay under the docs line-count threshold. `GET /prs?fields=` can return the derived `strictPerfect` when it is named (for example `?fields=prNumber,strictPerfect`); the other derived outcome fields are not available under `?fields=`.

## Verification checks

`VerificationCheck` is an append-only per-check outcome record (mirrors `PrFinding`/`TaskEvent` — a race-safe `INSERT`, not a JSON blob) belonging to exactly one parent: a `Task` (recorded while still in progress, before a PR exists) or a `PullRequest` (recorded once a PR is open). Prisma has no schema-level XOR constraint across the two nullable FK columns, so "exactly one of `taskId`/`prId`" is enforced by `VerificationCheckService.record()` — supplying neither or both is `400`.

`status` is `ran_passed | ran_failed | skipped | timed_out`. `reasonCategory` is a closed set of ENVIRONMENTAL causes (`check_timeout | install_timeout | resource_limit | missing_tool | missing_secret | missing_dependency | not_configured | learned_skip`) and is only valid alongside `status: skipped | timed_out` — a `ran_failed` row (the check ran and produced a genuine failure) must never carry one; that combination is rejected server-side, not just by convention. `learnedFromCategory` is only valid alongside `reasonCategory: learned_skip`, and must not itself be `learned_skip` — both rules are enforced in the same `record()` call.

`POST /verification-checks` records one outcome. `GET /verification-checks` supports four mutually-exclusive query modes: `?taskId=` and `?prId=` (ordered by `at` ascending, default `limit=50`, `404` if the referenced task/PR doesn't exist), `?repo=`+`?checkName=` together (LVB-4.4's skip-locally learning trigger — spans every task/PR that ever recorded that repo+check pair, so an unmatched pair returns `200` with an empty list rather than `404`, and is ordered by `at` **descending** so a caller can walk backward from the most recent outcome to detect a consecutive skipped/timed_out streak), and `?since=` (every check whose `at` is at or after that ISO timestamp across all tasks and PRs in the caller's account and repos, ordered by `at` ascending — the admin adherence report's bulk enrichment reads a window's checks this way instead of once per task; a malformed value is `400`).

Any mode also takes `?latest=true`, which reduces the result to the most recent check per `checkName` (max `at`; on a tie the earlier row in `at, id` order wins; sorted by `checkName` with `localeCompare`) — the same reduction as the admin verification card's `mostRecentVerificationChecksByCheckName`. All names come back in one response, so `limit` and `cursor` are ignored and `nextCursor` is `null`; `total` is the number of rows returned. `latest=false` or omitting it leaves the list unchanged, and any other value is `400`.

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

## Review passes

A review pass records what each reviewer returned on one review of a PR (`ReviewerOutcome` per reviewer, `ReviewFinding` per merged finding), written by `POST /prs/:id/review-passes` and read back with `GET /prs/:id/review-passes`, and summarised by reviewer type with `GET /review-passes/summary`. `GET /review-findings` is a paged, account-scoped list of the finding rows over a `createdAt` window, for exports. None of these routes is on the MCP surface. The full description is in [`task-store-quality-recording.md`](./task-store-quality-recording.md#review-passes).

### Expanding `GET /prs/:id`

`GET /prs/:id?expand=task,ci,passes,events` returns the PR together with the joined data under an `expanded` object, so a detail view needs one read instead of five. Values are comma-separated and any subset may be asked for; only the requested keys appear. An unknown value is a `400`.

| Value | `expanded` key | Content |
|---|---|---|
| `task` | `task` | The task that opened the PR (by its task id, else by repo and PR number within the PR's account); `null` when none |
| `ci` | `ci` | The PR's CI results, as `GET /prs/:id/ci-results` |
| `passes` | `passes` | The review passes, oldest first, as `GET /prs/:id/review-passes`; each finding also carries its derived `outcome` (`fixed`, `rejected`, `open at merge`, `not posted`, `unknown`), the value `GET /review-findings` reports |
| `events` | `events`, `eventsTruncated` | The first 100 events, oldest first; `eventsTruncated` is `true` when the trail is longer (page the rest with `GET /prs/:id/events`) |

Without `expand` (or with an empty one) the response is unchanged and has no `expanded` key. The PR is loaded through the same scoped read as before, so an out-of-scope or other-account PR is the same masked `404` whether or not `expand` is set; the joins are keyed by that PR and its own account.

## CI workflow results

CI workflow results (`CiCheckResult`) are written through `PATCH /prs/:id` `ciResults` and read back with `GET /prs/:id/ci-results`. The list (`GET /ci-results`) and summary (`GET /ci-results/summary`) reads, the verdict and the base-red result are documented in [`task-store-ci-results.md`](./task-store-ci-results.md).

---

## Skip tracking (reason-aware auto-block)

`Task` records track repeated no-op dispatches via three fields: `skipCount` (number of consecutive skips with the same reason), `lastSkippedAt` (ISO timestamp of the most recent skip), and `lastSkipReason` (the text reason of the current skip streak). `PullRequest` records track `skipCount`, `lastSkippedAt` and `lastSkipReason`. `POST /prs/:id/skip` takes an optional `{ reason }` body: the reason is stored as `lastSkipReason` (cleared when omitted, and by `skip/reset` and `unblock`) and named in the auto-block text, but it does not affect the streak, which increments `skipCount` on every call. The reason-aware logic below applies to the task path only. When the loop orchestrator dispatches a task/PR and receives a `[silent]` marker (found nothing to do), it records a skip via `POST /tasks/:id/skip` (task, with a reason) or `POST /prs/:id/skip` (PullRequest). For tasks, `TaskService.recordSkip()` computes the next streak state using reason-aware logic (SRB-1.1):

- **Same reason:** if the incoming reason matches `lastSkipReason`, increment `skipCount` by 1.
- **Different reason or first skip:** if the reason differs (or `lastSkipReason` is null), reset `skipCount` to 1 and update `lastSkipReason`.
- **Auto-block threshold:** when `skipCount` reaches 3 (`SKIP_BLOCK_THRESHOLD` in `task-store/src/task-service.ts`), the record is auto-blocked to prevent infinite re-dispatch loops. A task gets `status:"blocked"`, with `hitl` left unchanged (UBL-3.1), and a `blockedReason` naming the count and reason, e.g. "Auto-blocked after 3 consecutive skips for reason: reason-a". A PullRequest gets `blocked: true` and `blockedReason` "Auto-blocked after 3 consecutive skips: {reason}" when a reason was passed to `POST /prs/:id/skip`, else "Auto-blocked after 3 consecutive skips (dispatched but found nothing to do)". It also records block-time state (PSL-3.1, all nullable): `blockedHeadSha` (the PR's `commitSha`, falling back to `reviewedCommitSha`), `blockedReviewId` (id of the latest review-source `PrFinding`, or null), `blockedAt`, and the preserved auto-block history `lastAutoBlockReason` / `lastAutoBlockedAt`. `resetSkip()` leaves all five untouched (the next block overwrites them; the `lastAutoBlock*` pair is never cleared). `resetSkip()` clears `blocked`/`blockedReason` only for a block whose reason contains `consecutive skips` or starts with `patch dispatch made no progress` (the patch outcome-check escalation, see `agent/src/coding/patch-outcome-check.ts`); the agent's `clearStaleSkipBlock()` calls it when the PR's live head SHA moves off `blockedHeadSha`. For the no-progress block the review-id comparison is skipped (that block never stamps `blockedReviewId`), so a new head alone clears it.
- **Reap-triggered streak:** `StaleClaimReaper.reap()` feeds the same streak counter with the shared reason `dispatch:no-progress` (`NO_PROGRESS_SKIP_REASON`, `task-store/src/task-service.ts`, also recorded by the agent's dev-task no-progress path), so a task whose claim is reaped or whose dispatch makes no progress three times in a row, in any mix (no intervening progress or differently-reasoned skip), auto-blocks (`status:"blocked"`, `hitl` left unchanged) instead of cycling back to pending forever.

This reason-aware deduplication prevents legitimate but repeated deferrals (e.g., "waiting for dependency") from triggering auto-block, while catching genuine stuck loops where the same reason hits threshold 3 times in a row. No skip-reason category is exempt from counting: every `[skip-reason:...]` marker — including `deferred`-category markers like `dev-task:deferred:same-branch-sibling-busy:*` and `review:deferred:unresolved-human-feedback:*` — is forwarded to `recordSkip()` as-is; the loop orchestrator's prior category-based exemption was removed (SRB-1.1) in favor of this reason-aware streak logic alone.

The `POST /tasks/:id/skip` endpoint accepts an optional `reason` field (string); if omitted, the reason defaults to `"unspecified"`. The `lastSkipReason` value is sent by the loop orchestrator from the dispatched command's own `[skip-reason:text]` marker (see `docs/agent-ops.md` for marker format and examples). Callers can find auto-blocked tasks with `GET /tasks?status=blocked` or inspect `skipCount`/`lastSkipReason` directly via `GET /tasks/:id`.

For PRs, a human-driven unblock is available via `POST /prs/:id/unblock` (UBL-1.2) — distinct from `POST /prs/:id/skip/reset`, which only clears skip-mechanism blocks and leaves the CI-failure streak untouched. `unblock()` atomically clears `blocked`, `blockedReason`, `blockedHeadSha`, `skipCount`, `lastSkippedAt`, `lastSkipReason`, `consecutiveCiFailureCount`, and `lastCiFailureSignature`, regardless of which mechanism set the block (skip-auto-block, CI failure streak, or another reason). Resetting the CI-failure streak counter and signature means the next `POST /prs/:id/patch` starts a fresh streak instead of re-blocking — a critical unblock recovery path when genuine CI flakes have been resolved. Unblock is symmetric: the same call also unblocks every blocked task linked to the PR (same repo, `pr` and account, so all tasks of a bundle), inferring each destination as `POST /tasks/:id/unblock` does, and `POST /tasks/:id/unblock` also clears a blocked linked PR record. Both sides change in one transaction with `TaskEvent` and `PullRequestEvent` rows, and the `onTransition` callbacks and task webhook fire as usual. Returns `409` only if neither the PR nor any linked task is blocked (never a silent no-op); a linked task of a PR closed without merging fails the whole call with `409` (use `POST /tasks/:id/unblock` with an explicit `to`). Records field-level transitions as `PullRequestEvent` rows for full auditability.

### Automatic block clearing on terminal PR states _(BKH-2.1)_

Blocks are also automatically cleared by `PullRequestService.update()` when a PR transitions to a terminal state, avoiding stale blocks from flooding the unblock triage queue:

- **Closed PRs (any state → `closed`)**: All block fields are cleared unconditionally — `blocked`, `blockedReason`, `blockedHeadSha`, `skipCount`, `lastSkippedAt`, `lastSkipReason`, `consecutiveCiFailureCount`, and `lastCiFailureSignature`. A closed PR cannot be retried or patched, so any block is now moot.
- **Merged PRs (any state → `merged`)**: Only **patch-phase** blocks are cleared. Patch-phase reasons — e.g. `patch dispatch made no progress`, `merge-conflict`, `CI-fix blocked`, `main_red:`, `external_ci:`, `ci_flaky:` — are stale once a PR is merged (the patch phase is over). **Merge-phase blocks stay**: reasons like `Post-merge CI failed` or `Deploy stage failed` are real, actionable post-merge signals and must remain visible for triage. The logic distinguishes patch- from merge-phase reasons via substring match against a marker list (see `isPatchPhaseBlockReason()` in `task-store/src/pull-request-service.ts` for the exact markers). A caller that supplies a new block reason in the same `PATCH` wins — the automatic clearing only applies when the caller did not explicitly request a block change.

This automatic clearing is independent of and complements the manual `POST /prs/:id/unblock` path — `unblock()` requires a human decision (returns `409` if neither the PR nor any linked task is blocked), while the automatic clearing is a silent gate-keeping pass.

## Same-branch exclusivity guard

A pending task is excluded from the ready set if another task in the same repo shares its non-null/non-empty `branch` field and is `in_progress` with a fresh claim. Both the branch and the repo must match; the same branch name in a different repo is not a conflict. This "same-branch exclusivity guard" prevents multiple agents from simultaneously executing tasks bound to the same feature branch — a real dev-task session is likely mid-flight on that shared git branch.

**Freshness definition:** A claim is considered fresh if its `heartbeatAt` (or `claimedAt` if heartbeat is absent) is within `DEFAULT_CLAIM_TTL_MS` (default: 65 minutes — `DEFAULT_CLAUDE_TIMEOUT_MS` + `CLAIM_TTL_BUFFER_MS`, overridable via `SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS`) of now. This mirrors the stale-claim-reaper's exact freshness formula, ensuring a genuinely crashed or abandoned sibling task (one whose agent failed to heartbeat) does not permanently starve pending bundled tasks on the same branch.

**Read shape:** `GET /prs` and `GET /prs/:id` return the derived `claimState` (`fresh`, `aging`, `stale`, `none`) and `claimExpiresAt` (ISO timestamp, `null` when `none`) from the same `heartbeatAt ?? claimedAt` freshness timestamp and TTL. `stale` means age at or beyond the TTL, `aging` means at least half the TTL. With `?fields=` they are returned only when named. See `task-store/src/claim-state.ts`.

**Example:** If two tasks in the same repo share `branch=feat/foo` and the first is `in_progress` with a fresh claim, the second remains excluded from `?ready=true` until either:
- The first task completes, fails, or is released (no longer `in_progress`)
- The first task's claim becomes stale (more than 65 minutes without heartbeat) and is reaped

This rule only applies when `branch` is set. Tasks with `branch=null` or `branch=""` are not subject to the exclusivity check. The same repo-scoping applies to the dependency rule in [`task-store-lifecycle.md`](./task-store-lifecycle.md#dependency-satisfaction-rules) that treats a `pr_open` or `approved` dependency on the same branch as satisfied (except on branches listed as unbundled; see [Unbundled branches](#unbundled-branches-shipwrightbranchesjson)).

## Session archive sweep

A background job, `SessionRetentionReaper` (`task-store/src/session-retention-reaper.ts`), archives sessions that have gone inactive. It runs on a 1-hour interval registered in `task-store/src/main.ts` (`SESH-8.1`) — a housekeeping pass, not a liveness check like the stale-claim reaper in the same-branch guard section.

A session is archived (`archivedAt` set, `archivedBy = "system"`) when **all** of these hold:

1. it is not already archived,
2. every task in the session is terminal (no open/non-terminal tasks remain),
3. the session has at least one task ever (an empty session is never archived), and
4. its last task activity is older than `SHIPWRIGHT_TASK_STORE_SESSION_ARCHIVE_AFTER_DAYS` days (default `30`; see [`docs/configuration-agent.md`](./configuration-agent.md#metrics--admin--chat--task-store-services) — set to `0` to disable the sweep).

Archiving is **non-destructive and reversible**: it only removes the session from the default list view. Nothing is deleted, and writing any new task into an archived session automatically un-archives it (`SessionService.upsert()`, SES-1.2) — the next sweep will not re-archive it while that task remains open.

**Retention is archive-only.** There is no purge/delete endpoint for sessions (or for the tasks
within them) — `SessionRetentionReaper` only ever sets `archivedAt`/`archivedBy`, and no route under
`/sessions` accepts a `DELETE`. A session's rows, and every task that ever belonged to it, persist

## Block reason codes

A PR record that becomes blocked opens a block episode, and one that stops being blocked closes it (see [`task-store-block-episodes.md`](./task-store-block-episodes.md) for the record, the seeded reason codes and the resolvers). `PATCH /prs/:id` accepts an optional `reasonCode` (string or `null`) next to `blocked` and `blockedReason`. It is stored on the record as `blockedReasonCode`, returned wherever the PR is read, and wins over parsing `blockedReason` when the episode opens; a code outside the seeded table is stored as given with resolver `unknown`. Omitting it keeps older plugins working (the code is parsed from the text). The code is cleared when the block lifts: `PATCH` with `blocked: false`, `POST /prs/:id/unblock`, `POST /prs/:id/skip/reset` on a skip block, a closed PR, a merged PR whose patch-phase block is cleared, and a gate pass that clears a gate block.

Episodes are written by `PullRequestService` through an optional `onTransition(before, after, method, actor)` callback, called after the update commits and never inside the transaction. An error it throws is logged as a warning and the update stays committed. With no callback the service is unchanged. The skip-threshold auto-block (`recordSkip`), the CI-failure-streak auto-block (`patch`), unblock, skip reset, gate enforcement and `PATCH` all fire it; a PR that merges or closes while blocked closes its episode as `merged` or `cancelled`.

## Block episode reads

PR blocks are recorded as block episodes (see [Block episodes](./task-store-telemetry.md#block-episodes)). `GET /block-episodes` lists them (filter by `repo`, `reasonCode`, `resolver`, `state=open|closed`, and a `from`/`to` start-time window) and `GET /block-episodes/summary` groups them by reason code and by resolver with episode, group-key and open counts plus total, median and p90 duration; open episodes count elapsed time to now. Both are scoped to the caller's account and are not exposed through MCP. Field and ordering details: [Block episode reads](./task-store-telemetry.md#block-episode-reads).

## Unbundled branches (`.shipwright/branches.json`)

A repo can list branches that do not bundle their tasks: `{"unbundled": ["branch", ...]}`. For a listed branch, a same-branch `pr_open` or `approved` dependency no longer satisfies a task (the dependency must be merged, as for a cross-branch edge) in both the ready set and `blockedBy`, and the PR blocked rollup (`GET /prs?blocked=true`) looks only at the task that owns the PR (the most recently created task linked to it) instead of every linked task. The same-branch exclusivity guard still serializes tasks on the branch.

The task store has no GitHub access, so it reads the file from `$SHIPWRIGHT_TASK_STORE_REPO_CONFIG_DIR/<org>/<repo>/.shipwright/branches.json` (cached 60s per repo). With the variable unset or the file missing or empty, behavior is unchanged; a malformed file is ignored with a logged warning. Loader: `task-store/src/branches-config.ts`.

---

## Count at open from the PR-state check

`commitsAtOpen` does not depend on the agent following the post-create command step. The background PR-state check (`agent/src/coding/pr-state-reconciler.ts`) records it for `origin=shipwright` records whose `commitsAtOpen` is still null:

- **Open records:** the scan fetches the PR's GitHub `created_at` and its commits (up to GitHub's 250-commit cap) and PATCHes `commitsAtOpen` with the number of commits whose committer date is at or before the PR creation time. Commits pushed later (the CI fix loop) are excluded even when the check first sees the PR minutes afterwards.
- **Found merged or closed in the same visit:** the count rides the same PATCH as the state change.
- **Recently merged records:** the bounded merge-count backfill pass fills a null count the same way. The task-store re-evaluates a blank verdict when `commitsAtOpen` (or `commitsAtMerge`) arrives, so the commits part is no longer unknown.
- **First write wins:** a non-null `commitsAtOpen` (including `0`) is never re-fetched or overwritten, and other origins are never touched.
- **Failure:** a failed fetch leaves the count null (never `0`) and does not fail the pass; the next tick retries.
- **Known limit (accepted):** a branch rebased before the PR was opened carries rewritten committer dates, so some commits can be dated after creation and the count reads low.
