# Task Store — PR Tracking & Dispatch Guards

Companion to [`task-store.md`](./task-store.md). That page covers the HTTP service, task lifecycle, and dependency rules; this one covers PR origin metrics, verification checks, review passes (per-reviewer review outcomes and findings), a pointer to the CI workflow results docs, and the dispatch guards that keep the queue honest (skip tracking, the same-branch exclusivity guard, and the session archive sweep). Endpoint shapes live in [`task-store/openapi.json`](../task-store/openapi.json).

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
   the task write — no extra API call from `dev-task.md`/`unblock.md`. A PATCH that would leave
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

**Known gap:** a PR that never goes through the `pr_open` transition, `POST /prs/claim`, or the
census sweep has no PullRequest row at all, and therefore no `origin`. As of POF-3.1, this gap
was closed for the (since removed) deploy command's canary-revert PR: immediately after `gh pr create` succeeded,
the command called `POST /prs/census` directly with `origin: "shipwright"` and `state: "open"` to
stamp the revert PR at creation time, avoiding any reliance on the census sweep to classify it.
Older canary-revert PRs that merged before POF-3.1 shipped may have `origin=null` (`unknown`),
though the census sweep will eventually backfill them as `human` (via author login) once it runs.
Historical backfill via a one-time script remains out of scope.

## Commits after open

`PullRequest` stores two nullable `Int` columns (quality recording): `commitsAtOpen`, the PR's total commit count right after it was opened, and `commitsAtMerge`, its total when observed merged or closed. Use the commit total GitHub reports, not the length of a listed `commits` array (that list is capped). Every commit counts, including a base-branch merge and commits pushed by a person. Both columns are added by an additive migration; existing rows read back `null` and there is no backfill.

- **Write:** `PATCH /prs/:id` accepts `commitsAtOpen` and `commitsAtMerge` as non-negative integers (anything else is `400`). A count is written only when actually supplied: a `null` or omitted value changes nothing and a stored count is never overwritten with `null`. A missing count is never stored as `0`. The census sweep does not write these fields.
- **Read:** `GET /prs` and `GET /prs/:id` (and the PATCH response) return both raw counts plus the derived, unstored `commitsAfterOpen`. It is `null` when either count is unknown (not `0`), otherwise `max(0, commitsAtMerge - commitsAtOpen)`, so a lower count at merge returns `0` and both raw counts are kept. With `?fields=`, `commitsAfterOpen` is returned only when both raw counts are requested.
- **Separate from the commit split:** `commitCount` and the four `commits*` split columns written by the census sweep are unchanged. The pure calculation is `commitsAfterOpen()` in `task-store/src/commits-after-open.ts`.

## Human friction

`PullRequest` stores four nullable columns (quality recording): `humanReviewComments`, `humanChangeRequests` and `approvalsDismissed` (integers), and `humanFrictionRecordedAt` (ISO 8601 time the counts were recorded). They are added by an additive migration; existing rows read back `null` and there is no backfill.

- **Write:** `PATCH /prs/:id` accepts all four together or none. A PATCH carrying some but not all of them (a count without the time, or the time without every count) returns `400` naming the missing fields, and nothing is written. Counts must be non-negative integers and the time an ISO 8601 string. A `null` value counts as not supplied and never overwrites a stored value.
- **Read:** `GET /prs`, `GET /prs/:id` and the PATCH response return all four. A PR that never had them recorded reads all four as `null`, never `0`, so a record with a time but null counts cannot exist through the API.

## Linked defects

`Task.causedByPr` (quality recording) is a nullable string in `org/repo#number` form (for example `org/repo#12`): the PR a defect traces back to. It is **not** `Task.pr`, which is the PR the task itself produces; a defect-fix task has its own `pr` and a `causedByPr` naming the earlier PR. The column is added by an additive migration, so existing rows read back `null`. Nothing infers it and no command is required to set it; a task without it simply never counts.

- **Write:** `POST /tasks`, `POST /tasks/bulk` and `PATCH /tasks/:id` accept `causedByPr`. A value that is not `org/repo#<positive integer>` is a `400` naming the expected format and nothing is written (a whole bulk batch is rejected). `null` is accepted. First write wins: once a task has a `causedByPr`, a later write to it (including `null`) is ignored and the stored value is returned unchanged, while the other fields in that PATCH still apply.
- **Read:** `GET /prs` and `GET /prs/:id` return the derived, unstored `linkedDefects`: the number of non-cancelled tasks in the same account whose `causedByPr` names that PR. A task whose own `repo` and `pr` equal the PR it names is never counted (a PR is not a defect of itself). It is `0` when nothing links to the PR, and is not returned with `?fields=` or on the PATCH response.

## Quality verdict

Each `origin=shipwright` PR gets a quality verdict when it is observed merged or closed (quality recording, Feature 3). `PullRequest` stores it in nullable columns added by an additive migration: `verdictOutcome` (`perfect` | `missed` | `closed_without_merge` | `blank`), three part results `verdictCommits` / `verdictCi` / `verdictReview` (`pass` | `miss` | `unknown`), `verdictMissedParts` (the parts that missed, in commits, ci, review order) and `verdictEvaluatedAt`. They are returned as plain columns on `GET /prs`, `GET /prs/:id` and the PATCH response (and are available to `?fields=`). Existing rows read back `null`; there is no backfill, and a PR that is not `origin=shipwright` never gets one.

- **Parts:** *commits* is `pass` when `commitsAfterOpen` is 0, `miss` above 0, `unknown` when either count is missing. *CI* looks at every task linked to the PR (same account, repo and PR number): `pass` when all have `ciFixAttempts` 0, `miss` when any has 1 or more, `unknown` when none are linked or any is unrecorded. *Review* is `pass` when Shipwright reviewed the PR and `patchCycles` is 0, `miss` when any patch cycle ran, `unknown` when it was not reviewed.
- **Outcome:** a PR closed without merging is `closed_without_merge`. Otherwise any `miss` makes it `missed` (with the parts listed), all three `pass` makes it `perfect`, and anything else (no miss but an `unknown`) is `blank`.
- **When:** `PullRequestService.update()` evaluates on the transition to `merged` or `closed`. That is the single path the merge step and the PR-state check both use, so a PR merged by a person with no merge-step call still gets a verdict. A `blank` verdict is evaluated again when `commitsAtMerge` arrives, so a late count of 0 with the other parts passing becomes `perfect`, and a late count above 0 becomes `missed` with `commits` listed.
- **Final:** `perfect`, `missed` and `closed_without_merge` are never rewritten. Later patch cycles, CI fixes, commit counts or task changes do not alter the outcome, the parts or the missed list.
- **Standalone:** until the commit counts are supplied (1.2) the commits part is `unknown`, so verdicts stay `blank`. The pure rule is `computePrVerdict()` in `task-store/src/pr-verdict.ts`.

## Verification checks

`VerificationCheck` is an append-only per-check outcome record (mirrors `PrFinding`/`TaskEvent` — a race-safe `INSERT`, not a JSON blob) belonging to exactly one parent: a `Task` (recorded while still in progress, before a PR exists) or a `PullRequest` (recorded once a PR is open). Prisma has no schema-level XOR constraint across the two nullable FK columns, so "exactly one of `taskId`/`prId`" is enforced by `VerificationCheckService.record()` — supplying neither or both is `400`.

`status` is `ran_passed | ran_failed | skipped | timed_out`. `reasonCategory` is a closed set of ENVIRONMENTAL causes (`check_timeout | install_timeout | resource_limit | missing_tool | missing_secret | missing_dependency | not_configured | learned_skip`) and is only valid alongside `status: skipped | timed_out` — a `ran_failed` row (the check ran and produced a genuine failure) must never carry one; that combination is rejected server-side, not just by convention. `learnedFromCategory` is only valid alongside `reasonCategory: learned_skip`, and must not itself be `learned_skip` — both rules are enforced in the same `record()` call.

`POST /verification-checks` records one outcome. `GET /verification-checks` supports three mutually-exclusive query modes: `?taskId=` and `?prId=` (ordered by `at` ascending, default `limit=50`, `404` if the referenced task/PR doesn't exist), and `?repo=`+`?checkName=` together (LVB-4.4's skip-locally learning trigger — spans every task/PR that ever recorded that repo+check pair, so an unmatched pair returns `200` with an empty list rather than `404`, and is ordered by `at` **descending** so a caller can walk backward from the most recent outcome to detect a consecutive skipped/timed_out streak).

**Scoping (SSP-6.10).** Agent tokens are restricted to their repos and account. `POST` requires `repo` in the token's repos (`403` otherwise) and a parent task/PR inside the token's repos and account (`404`, indistinguishable from missing); the row is stamped with the parent's `accountId`. `?taskId=`/`?prId=` reads `404` for out-of-scope parents; `?repo=`+`?checkName=` returns only the caller's account rows, and an out-of-scope `repo` returns an empty list. Admin tokens are unrestricted and may narrow the repo+check history with `?accountId=`.

Full request/response shapes live in the OpenAPI spec, per this doc's existing pointer convention.

## Review passes

A review pass records what each reviewer returned on one review of a PR, including reviewers that returned nothing. Two tables hold it, both separate from the `PrFinding` findings ledger, which keeps deciding whether a PR needs another review and is never written by this path:

- `ReviewerOutcome`: one row per configured reviewer per pass: `reviewerType`, `model` (null when unknown), and three counts: `returnedCount` (findings the reviewer returned), `survivedCount` (of those, findings that survived verification) and `postedCount` (of those, findings posted after the confidence floor and cap). Zero is stored as `0`. Each row also carries the pass `verdict` (`APPROVE`, `COMMENT` or `REQUEST_CHANGES`) and `totalFindings` (after merge and verification). A single-reviewer review writes one row.
- `ReviewFinding`: one row per merged finding: `reviewers` (every reviewer that raised it, so a finding raised by two reviewers is one row naming both), `verification` (`verified`, `dropped`, or `unverified` when the verifier did not run or failed), `posted`, `file`, `line`, a short `title`, and `commentId` (the posted comment's GitHub id). `position` is its index in the pass.

`POST /prs/:id/review-passes` writes a whole pass in one request and one transaction. The pass key is the PR record plus `commitSha` (the reviewed commit), or `reviewCycle` when no commit is sent. One of the two is required, and the commit wins when both are sent. Re-sending a pass replaces its rows and returns `200`, so a retried write creates no duplicates (concurrent sends are serialised by a lock on the PR row). A new key, such as a review at a new commit, is a new pass and returns `201`. Rows take the PR's `accountId` and `repo` and are deleted with their PR. `400` on a malformed body, no key, no outcomes, a reviewer type listed twice, or a finding with no reviewers.

`GET /prs/:id/review-passes` returns `{ passes }`, oldest first. Each pass has its key, `verdict`, `totalFindings`, `outcomes` and `findings`. `?commitSha=` or `?reviewCycle=` narrow it to one pass.

`PUT /prs/:id/review-passes/:passKey/github-review-id` sets the posted review's GitHub id on an existing pass. The pass is written before the review is posted, so the id arrives in this second write. The pass is identified by the PR record and its key (`commit:<sha>` or `cycle:<n>`, URL-encoded); the body is only `{ "githubReviewId": "<id>" }` (`400` on anything else). The id is stored in the nullable `ReviewerOutcome.githubReviewId` column on every outcome row of the pass, and the pass read returns it as `githubReviewId` (`null` until set). The write is idempotent: re-sending the same id changes nothing, and a different id for a pass that already has one is ignored (the stored id is returned). `404` when the PR or the pass does not exist, with nothing written. Re-sending the whole pass with `POST` replaces its rows, which clears the id until it is set again.

**Scoping.** All three routes use the same PR lookup as the other `/prs/:id/*` routes: an agent token gets `404` for a PR outside its repos or account; admin tokens are unrestricted. None of the routes is on the public MCP tool surface (`prs_review_passes` and `prs_github_review_id` are in `mcp-server/src/tool-allowlist.ts`'s exclusion list).

## CI workflow results

CI workflow results (`CiCheckResult`) are written through `PATCH /prs/:id` `ciResults` and read back with `GET /prs/:id/ci-results`. The list (`GET /ci-results`) and summary (`GET /ci-results/summary`) reads, the verdict and the base-red result are documented in [`task-store-ci-results.md`](./task-store-ci-results.md).

---

## Skip tracking (reason-aware auto-block)

`Task` records track repeated no-op dispatches via three fields: `skipCount` (number of consecutive skips with the same reason), `lastSkippedAt` (ISO timestamp of the most recent skip), and `lastSkipReason` (the text reason of the current skip streak). `PullRequest` records track only `skipCount` and `lastSkippedAt` — there is no `lastSkipReason` column, and `POST /prs/:id/skip` takes no body and increments `skipCount` on every call, so the reason-aware logic below applies to the task path only. When the loop orchestrator dispatches a task/PR and receives a `[silent]` marker (found nothing to do), it records a skip via `POST /tasks/:id/skip` (task, with a reason) or `POST /prs/:id/skip` (PullRequest). For tasks, `TaskService.recordSkip()` computes the next streak state using reason-aware logic (SRB-1.1):

- **Same reason:** if the incoming reason matches `lastSkipReason`, increment `skipCount` by 1.
- **Different reason or first skip:** if the reason differs (or `lastSkipReason` is null), reset `skipCount` to 1 and update `lastSkipReason`.
- **Auto-block threshold:** when `skipCount` reaches 3 (`SKIP_BLOCK_THRESHOLD` in `task-store/src/task-service.ts`), the record is auto-blocked to prevent infinite re-dispatch loops. A task gets `status:"blocked"`, with `hitl` left unchanged (UBL-3.1), and a `blockedReason` naming the count and reason, e.g. "Auto-blocked after 3 consecutive skips for reason: reason-a". A PullRequest gets `blocked: true` and `blockedReason` "Auto-blocked after 3 consecutive skips (dispatched but found nothing to do)" (no reason in the streak). It also records block-time state (PSL-3.1, all nullable): `blockedHeadSha` (the PR's `commitSha`, falling back to `reviewedCommitSha`), `blockedReviewId` (id of the latest review-source `PrFinding`, or null), `blockedAt`, and the preserved auto-block history `lastAutoBlockReason` / `lastAutoBlockedAt`. `resetSkip()` leaves all five untouched (the next block overwrites them; the `lastAutoBlock*` pair is never cleared). `resetSkip()` clears `blocked`/`blockedReason` only for a block whose reason contains `consecutive skips` or starts with `patch dispatch made no progress` (the patch outcome-check escalation, see `agent/src/coding/patch-outcome-check.ts`); the agent's `clearStaleSkipBlock()` calls it when the PR's live head SHA moves off `blockedHeadSha`. For the no-progress block the review-id comparison is skipped (that block never stamps `blockedReviewId`), so a new head alone clears it.
- **Reap-triggered streak:** `StaleClaimReaper.reap()` feeds the same streak counter with the shared reason `dispatch:no-progress` (`NO_PROGRESS_SKIP_REASON`, `task-store/src/task-service.ts`, also recorded by the agent's dev-task no-progress path), so a task whose claim is reaped or whose dispatch makes no progress three times in a row, in any mix (no intervening progress or differently-reasoned skip), auto-blocks with `hitl: true` instead of cycling back to pending forever.

This reason-aware deduplication prevents legitimate but repeated deferrals (e.g., "waiting for dependency") from triggering auto-block, while catching genuine stuck loops where the same reason hits threshold 3 times in a row. No skip-reason category is exempt from counting: every `[skip-reason:...]` marker — including `deferred`-category markers like `dev-task:deferred:same-branch-sibling-busy:*` and `review:deferred:unresolved-human-feedback:*` — is forwarded to `recordSkip()` as-is; the loop orchestrator's prior category-based exemption was removed (SRB-1.1) in favor of this reason-aware streak logic alone.

The `POST /tasks/:id/skip` endpoint accepts an optional `reason` field (string); if omitted, the reason defaults to `"unspecified"`. The `lastSkipReason` value is sent by the loop orchestrator from the dispatched command's own `[skip-reason:text]` marker (see `docs/agent-ops.md` for marker format and examples). Callers can find auto-blocked tasks with `GET /tasks?status=blocked` or inspect `skipCount`/`lastSkipReason` directly via `GET /tasks/:id`.

For PRs, a human-driven unblock is available via `POST /prs/:id/unblock` (UBL-1.2) — distinct from `POST /prs/:id/skip/reset`, which only clears skip-mechanism blocks and leaves the CI-failure streak untouched. `unblock()` atomically clears `blocked`, `blockedReason`, `blockedHeadSha`, `skipCount`, `lastSkippedAt`, `consecutiveCiFailureCount`, and `lastCiFailureSignature`, regardless of which mechanism set the block (skip-auto-block, CI failure streak, or another reason). Resetting the CI-failure streak counter and signature means the next `POST /prs/:id/patch` starts a fresh streak instead of re-blocking — a critical unblock recovery path when genuine CI flakes have been resolved. Returns `409` if the PR is not currently blocked (never a silent no-op). Records field-level transitions as `PullRequestEvent` rows for full auditability.

### Automatic block clearing on terminal PR states _(BKH-2.1)_

Blocks are also automatically cleared by `PullRequestService.update()` when a PR transitions to a terminal state, avoiding stale blocks from flooding the unblock triage queue:

- **Closed PRs (any state → `closed`)**: All block fields are cleared unconditionally — `blocked`, `blockedReason`, `blockedHeadSha`, `skipCount`, `lastSkippedAt`, `consecutiveCiFailureCount`, and `lastCiFailureSignature`. A closed PR cannot be retried or patched, so any block is now moot.
- **Merged PRs (any state → `merged`)**: Only **patch-phase** blocks are cleared. Patch-phase reasons — e.g. `patch dispatch made no progress`, `merge-conflict`, `CI-fix blocked`, `main_red:`, `external_ci:`, `ci_flaky:` — are stale once a PR is merged (the patch phase is over). **Merge-phase blocks stay**: reasons like `Post-merge CI failed` or `Deploy stage failed` are real, actionable post-merge signals and must remain visible for triage. The logic distinguishes patch- from merge-phase reasons via substring match against a marker list (see `isPatchPhaseBlockReason()` in `task-store/src/pull-request-service.ts` for the exact markers). A caller that supplies a new block reason in the same `PATCH` wins — the automatic clearing only applies when the caller did not explicitly request a block change.

This automatic clearing is independent of and complements the manual `POST /prs/:id/unblock` path — `unblock()` requires a human decision (returns `409` if the PR is not currently blocked), while the automatic clearing is a silent gate-keeping pass.

## Same-branch exclusivity guard

A pending task is excluded from the ready set if another task in the same repo shares its non-null/non-empty `branch` field and is `in_progress` with a fresh claim. Both the branch and the repo must match; the same branch name in a different repo is not a conflict. This "same-branch exclusivity guard" prevents multiple agents from simultaneously executing tasks bound to the same feature branch — a real dev-task session is likely mid-flight on that shared git branch.

**Freshness definition:** A claim is considered fresh if its `heartbeatAt` (or `claimedAt` if heartbeat is absent) is within `DEFAULT_CLAIM_TTL_MS` (default: 65 minutes — `DEFAULT_CLAUDE_TIMEOUT_MS` + `CLAIM_TTL_BUFFER_MS`, overridable via `SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS`) of now. This mirrors the stale-claim-reaper's exact freshness formula, ensuring a genuinely crashed or abandoned sibling task (one whose agent failed to heartbeat) does not permanently starve pending bundled tasks on the same branch.

**Example:** If two tasks in the same repo share `branch=feat/foo` and the first is `in_progress` with a fresh claim, the second remains excluded from `?ready=true` until either:
- The first task completes, fails, or is released (no longer `in_progress`)
- The first task's claim becomes stale (more than 65 minutes without heartbeat) and is reaped

This rule only applies when `branch` is set. Tasks with `branch=null` or `branch=""` are not subject to the exclusivity check. The same repo-scoping applies to the dependency rule in [`task-store.md`](./task-store.md#dependency-satisfaction-rules) that treats a `pr_open` or `approved` dependency on the same branch as satisfied (except on branches listed as unbundled; see [Unbundled branches](#unbundled-branches-shipwrightbranchesjson)).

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
