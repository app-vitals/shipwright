# Task Store — Dispatch Guards

Companion to [`task-store.md`](./task-store.md), covering the dispatch guards that keep the queue honest (skip tracking, the same-branch exclusivity guard, and the session archive sweep), block reason codes, unbundled branches and block episodes. PR records and checks are in [`task-store-pr-tracking.md`](./task-store-pr-tracking.md). Endpoint shapes live in [`task-store/openapi.json`](../task-store/openapi.json).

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

## Unbundled branches (`.shipwright/branches.json`)

A repo can list branches that do not bundle their tasks: `{"unbundled": ["branch", ...]}`. For a listed branch, a same-branch `pr_open` or `approved` dependency no longer satisfies a task (the dependency must be merged, as for a cross-branch edge) in both the ready set and `blockedBy`, and the PR blocked rollup (`GET /prs?blocked=true`) looks only at the task that owns the PR (the most recently created task linked to it) instead of every linked task. The same-branch exclusivity guard still serializes tasks on the branch.

The task store has no GitHub access, so it reads the file from `$SHIPWRIGHT_TASK_STORE_REPO_CONFIG_DIR/<org>/<repo>/.shipwright/branches.json` (cached 60s per repo). With the variable unset or the file missing or empty, behavior is unchanged; a malformed file is ignored with a logged warning. Loader: `task-store/src/branches-config.ts`.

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
through the sweep; "retention" here means "stop showing it by default," never "remove it."

## Block reason codes

A PR record that becomes blocked opens a block episode, and one that stops being blocked closes it (see [Block episodes](#block-episodes) for the record, the seeded reason codes and the resolvers). `PATCH /prs/:id` accepts an optional `reasonCode` (string or `null`) next to `blocked` and `blockedReason`. It is stored on the record as `blockedReasonCode`, returned wherever the PR is read, and wins over parsing `blockedReason` when the episode opens; a code outside the seeded table is stored as given with resolver `unknown`. Omitting it keeps older plugins working (the code is parsed from the text). The code is cleared when the block lifts: `PATCH` with `blocked: false`, `POST /prs/:id/unblock`, `POST /prs/:id/skip/reset` on a skip block, a closed PR, a merged PR whose patch-phase block is cleared, and a gate pass that clears a gate block.

## Block episodes

A block episode is one row recording one stretch of time a task or PR record was blocked: why (a reason code), who is expected to clear it (the resolver), and how long it lasted. This section is the reference for the record, the reason codes and resolvers, the optional `reasonCode` request field, and how episodes are recorded. PR block fields are in [Block reason codes](#block-reason-codes).

### The record

`BlockEpisode` (pipeline-friction 1.2) stores one row each time a task or PR record is blocked, added by the additive migration `20261212030000_add_block_episode`. Fields: `id`, `accountId` (required, no default), `subjectKind` (`task` | `pull_request`), `subjectId` (a plain string, not a foreign key, so the episode outlives its subject), `repo`, `reasonCode`, `reasonText` (raw text at open), `checkName` (when the text names one), `resolver` (`human` | `automation` | `either` | `unknown`, stored at open), `hitl` (the record's flag when it blocked), `groupKey`, `startTime`, `endTime` (`null` while open), `endedBy` (`auto` | `human` | `merged` | `cancelled`, `null` while open), `endedMethod` and `endedActor` (the method and recorded actor of the closing write; nullable, added by the additive migration `20270101000000_add_block_episode_end_method`, so `null` on earlier episodes), `reasonSource` and `startedMethod` (see [How the reason arrived](#how-the-reason-arrived); nullable, added by the additive migration `20270102000000_add_block_episode_reason_source`), `createdAt`. Duration is `endTime - startTime`, computed on read and never stored. Indexes: `(accountId, subjectKind, subjectId, endTime)`, `(groupKey)`, `(accountId, repo, startTime)`.

- Code, resolver and group key come from `task-store/src/reason-code.ts`. A `main_red` block's `groupKey` is `main_red:{base commit}:{check}`, so two PRs blocked by the same base commit and check share it.
- `episodeAction(before, after, method, actor)` (`block-episode.ts`, pure) returns `open`, `close` (with `endedBy`) or `nothing`. A PR is blocked when `blocked` is true, a task when `status` is `blocked`. Re-blocking opens a new episode; a reason-text change while blocked does nothing.
- Close rules, first match wins: an `unblock` that clears the block is `human`, even when the record goes back to a terminal status; a write that moves the record into a terminal state (`merged`, `cancelled`, PR `closed`), or clears the block of a terminal record, is `merged` / `cancelled`; any other clear is `human` for an email actor and `auto` for everything else. A write that leaves an already-terminal record blocked does nothing, so a block set after merge stays open until it is cleared.
- The opening reason is only what the entering write set. A record can still hold the text or code of an earlier block (a task `PATCH` off `blocked` keeps `blockedReason`), so a block entered without reason text is stored with no text and code `none` (or the code that write sent).
- `BlockEpisodeService` (`block-episode-service.ts`) opens (idempotent while one is open) and closes. Closing a subject with no open episode, such as a record blocked before the migration, is a no-op. No backfill: only blocks that open after deploy get an episode. Episodes are read through `GET /block-episodes` and `GET /block-episodes/summary` (see [Block episode reads](./task-store-telemetry.md#block-episode-reads)). The summary takes a repeatable `repo` and merges the groups server-side; the list already takes `subjectId`, `limit` and `cursor`, and `GET /tasks/:id/events` already takes `limit` and `cursor`.

### Reason codes and resolvers

A code is an open string. The seeded table maps raw `blockedReason` text to a code by prefix, substring or regular expression (case-sensitive; the first matching row wins, in the order below). Text that matches nothing is `unclassified` with the raw text kept; blank text is `none`. Each seeded code has an expected resolver (`human`, `automation` or `either`) stored on the episode when it opens. A code outside the table (and `unclassified`) has resolver `unknown`.

| Code | Resolver | Matches text that |
|------|----------|-------------------|
| `main_red` | either | starts with `main_red:` |
| `external_ci` | human | starts with `external_ci:` |
| `ci_flaky` | automation | starts with `ci_flaky:` |
| `ci_needs_human` | human | starts with `ci_needs_human:` |
| `patch_no_progress` | either | starts with `patch dispatch made no progress` |
| `orphaned` | automation | starts with `orphaned --` |
| `invalid_task` | either | starts with `missing_branch`, `missing_command` or `misrouted_needs_plan_session_not_dev_task` |
| `precondition_missing` | either | starts with `plan_source_not_found:`, `plan_session_autonomous_no_spec:`, `plan_session_account_unclear` or `plan_session_invalid_session_slug` |
| `plan_contradiction` | human | starts with `plan_session_autonomous_hard_contradiction:` |
| `methodology_failed` | either | starts with `plan_session_methodology_` |
| `needs_plan` | human | starts with `needs-plan:` |
| `api_call_failed` | either | is a dev-task non-retryable failure: `{METHOD} {endpoint} returned {4xx or 5xx}`, or `{script} failed: {status or exit code}` with a script file or path |
| `access_required` | human | is a repo-removal reason: `repo {repo} was removed from the agent's repos`, or `... from the agent because` its GitHub user lost push access or the agent App was uninstalled; or starts with `needs access:` |
| `post_merge_ci_failed` | human | contains `Post-merge CI failed` |
| `squash_merge_failed` | either | contains `Squash merge failed` |
| `branch_protection` | human | contains `Merge blocked by branch protection` |
| `gate` | human | starts with `gate:` |
| `skip_spin` | either | starts with `Auto-blocked after` and contains `consecutive skips` |
| `ci_streak` | human | starts with `Auto-blocked after` and contains `consecutive patch cycles hitting the same CI failure` |
| `needs_review` | human | starts with `needs-review:` |
| `post_merge_ci_pending` | either | contains `Post-merge CI still pending`, `No GitHub Actions runs observed on the post-merge`, `No post-merge CI run appeared` or `Post-merge CI never triggered` |
| `post_merge_deploy_failed` | human | contains `Deploy stage failed`, `Deploy stage cancelled` or `Post-merge deploy` |
| `implementation_blocked` | human | contains `implementation_blocked_after_model_escalation` |
| `requirements_not_met` | human | contains `requirements_not_met` |
| `pr_creation_failed` | either | contains `pr_creation_failed` |
| `ci_max_retries_exhausted` | human | contains `ci_max_retries_exhausted` |
| `pattern_violations` | either | contains `pattern_violations` |
| `merge_conflict` | either | contains `merge-conflict` |
| `review_disagreement` | human | contains `second-round disagreement` |
| `structurally_unfixable` | human | contains `structurally unfixable` |
| `withheld_for_privacy` | human | contains `withheld for privacy` |
| `review_finding_fix_blocked` | either | contains `review-finding fix blocked` |
| `ci_fix_blocked` | either | contains `CI-fix blocked` |

Generic codes have no text pattern and are written only through an explicit `reasonCode`: `superseded` (automation), `contract_change_gate` (human), `needs_decision` (human), `quality_gate_failed` (human), `policy_guard` (human), `waiting_on_dependency` (either), `human_in_progress` (human), `patrol_reopen` (either; `patrol-close.ts` holds a task it is reopening), `other` (either). `other` is the free-form escape for a reason the table does not cover: the instructions send it with reason text of at least 20 characters that says why. Nothing checks the length.

Every code belongs to exactly one category:

| Category | Codes |
|----------|-------|
| `ci` | `main_red`, `external_ci`, `ci_flaky`, `ci_needs_human`, `ci_streak`, `ci_max_retries_exhausted`, `ci_fix_blocked` |
| `post_merge` | `post_merge_ci_failed`, `post_merge_ci_pending`, `post_merge_deploy_failed` |
| `review` | `review_disagreement`, `review_finding_fix_blocked`, `structurally_unfixable`, `withheld_for_privacy`, `quality_gate_failed`, `pattern_violations` |
| `merge` | `squash_merge_failed`, `branch_protection`, `merge_conflict` |
| `plan` (the plan no longer fits) | `requirements_not_met`, `invalid_task`, `precondition_missing`, `plan_contradiction`, `implementation_blocked` |
| `decision` (a person has to decide) | `needs_review`, `needs_plan`, `needs_decision`, `contract_change_gate`, `policy_guard`, `access_required`, `human_in_progress` |
| `no_progress` | `skip_spin`, `patch_no_progress` |
| `adherence` | `gate` |
| `tooling` | `pr_creation_failed`, `api_call_failed`, `methodology_failed` |
| `housekeeping` | `superseded`, `orphaned`, `patrol_reopen` |
| `dependency` | `waiting_on_dependency` |
| `unnamed` | `unclassified`, `none`, `other`, and any code not in the table |

`classifyBlockReason(storedCode, text)` is a pure helper in `reason-code.ts` that returns the code, resolver and category for a recorded block: a stored `unclassified` is derived again from the text with the current table, any other stored code is kept. The [block episode reads](./task-store-telemetry.md#block-episode-reads) and the [blocked summary](#blocked-summary) use it on read; stored rows are not changed.

The table lives in `task-store/src/reason-code.ts` and is the source of truth; the tables in the `unblock` skill are generated from it (`bun run generate:unblock-table`, then `bun run generate:plugin`) and `scripts/generate-unblock-table.content.test.ts` fails when they differ. `reason-code-writers.content.test.ts` fails when a block text written by the plugin, the agent or the repo-removal flow maps to `unclassified`, and `reason-code-instructions.content.test.ts` fails when a plugin block instruction sends no `reasonCode`.

### The optional `reasonCode` field

`reasonCode` is an optional string (or `null`) on the writes that set a block: `PATCH /tasks/:id`, `POST /tasks` and `/tasks/bulk`, `POST /tasks/:id/fail`, and `PATCH /prs/:id`. It is stored on the record as `blockedReasonCode` (a nullable column on `Task` and `PullRequest`, added by the additive migration `20261212040000_add_blocked_reason_code`) and returned wherever the record is read.

- An explicit non-blank code wins over parsing the reason text. A code that is not in the table is stored as given, with resolver `unknown`.
- Omitting it changes nothing, so an older plugin keeps working: the code is then parsed from the reason text. On `PATCH /tasks/:id`, `POST /tasks`, `/tasks/bulk` and `PATCH /prs/:id` a non-string value is a `400`; `POST /tasks/:id/fail` ignores a non-string value and parses the reason text instead.
- The code is dropped when the block lifts: `POST /tasks/:id/unblock`, a task `PATCH` that moves `status` off `blocked`, a PR `PATCH` with `blocked: false`, `POST /prs/:id/unblock`, `POST /prs/:id/skip/reset`, and a closed or merged PR clearing its block. A gate block never carries a code.
- Auto-blocks (the skip threshold, the stale-claim reaper, the CI-failure streak) write no code; their code comes from parsing the reason text they write.
- The code writers in this repo send a code with every block they set: the agent's patch no-progress block (`patch_no_progress`), the orphaned-work reconciler in `agent/src/coding/pr-state-reconciler.ts` (`orphaned`), the admin repo-removal block in `admin/src/coding/reconcile-open-work.ts` (`access_required`), the plugin scripts that block tasks for review or planning (`needs_review`, and `patrol_reopen` when `patrol-close.ts` holds a task it is reopening). `plugins/shipwright/scripts/block-reason-code.content.test.ts` fails when a block write in `plugins/shipwright/scripts/` has no `reasonCode`; the API still accepts a write without one.

### How the reason arrived

`SHIPWRIGHT_BLOCK_REASON_REQUIRED` on the task store takes `off` or `report` (the default, also when unset; any other value logs a startup warning and is `report`). It only records: no mode refuses, blocks or changes a write.

- `report` stores `reasonSource` on each episode as it opens: `sent` when the entering write set a non-blank code, `parsed` when the code came from that write's reason text, `missing` when the text was blank or matched nothing. A code left on the record by an earlier block is not `sent`.
- `off` stores `reasonSource` as `null`.
- `startedMethod`, the method of the opening write (`create`, `update`, `fail`, `patch`, `recordSkip`, `reap`, `recordGate` and so on), is stored in both modes.

### How episodes are recorded

`TaskService` and `PullRequestService` each take one optional `onTransition(before, after, method, actor, write)` callback (the last constructor argument; `TransitionCallback` in `block-episode-recorder.ts`). `write` is a `BlockWrite` (`block-episode.ts`) saying whether the write set `blockedReason` and `blockedReasonCode`; the recorder uses it so the opening reason is only what the entering write set, and it is required so no caller can drop it by default. `StaleClaimReaper` takes none: its task reap goes through `TaskService.reapStale()`, which fires the callback on the task service. `createBlockEpisodeRecorder(prisma)` is the only implementation: it asks `episodeAction` whether the change opens or closes an episode and calls `BlockEpisodeService`. `main.ts` passes it to `TaskService` and `PullRequestService`. There is no registry or event bus.

- The callback runs after the update commits, never inside the database transaction. An update that rolls back fires nothing.
- An error it throws is caught and logged as a warning (`[task-store] onTransition callback failed ...`); the update stays committed and the caller sees success. A failed write therefore leaves that block without an episode.
- With no callback the services behave exactly as before, with no extra reads.
- It fires for a created record (`POST /tasks`, `/tasks/bulk` and the plan write, as method `create`; only one created `blocked` opens an episode) and for the methods that already write the audit trail (claim, complete, fail, release, `recordSkip`, `resetSkip`, `unblock`, `update`, `patch-by-pr`, `recordGate`, the task reap in `TaskService.reapStale()`, which the stale-claim reaper calls, and `replace`, the cancellation of a [blocked scan task](./task-store-system-crons.md#system-crons) a later one replaces). The PR `PATCH` route writes no audit row, but fires the callback as method `update`. The actor is the record's claimant, else `system`; the reaper's task reap passes `null`.
- `hitl` is recorded at block time from the task's `hitl` flag (a PR has none, so `false`); the stale-claim reaper leaves `hitl` unchanged when its skip streak blocks a task, so those episodes record the task's existing flag (normally `false`).
- The PR block that `POST /tasks/:id/gate` writes or clears on a task's PR fires the PR callback too. A gate pass clears only the PR's `gate:` block, so it closes the PR episode; a task the gate set to `blocked` keeps its episode open until the task is unblocked.

### Blocked summary

`GET /blocked-summary` reports what is blocked right now in one Principal-scoped read, so a client no longer pages `/tasks?state=blocked`, `/prs?blocked=true` and `/block-episodes` under caps, makes per-PR task lookups, and groups locally (the MCP `blocked_overview` tool is built on it). Query: `repo` (repeatable: any of the repos, merged and sorted by the service), `owner` (an email; the session's owner, so a PR matches through its linked task's session and a PR with no linked task never does; an unknown owner returns nothing), `session`, `limit` (default 100, at most 1000), `cursor`. Admin tokens are unrestricted and agent tokens see only their own account's rows. `400` on a bad `limit` or cursor. The response is `{ totals, byReasonCode, bySession, byRepo, waiting, items, limit, nextCursor }`, plus `ownerLookup: "ok" | "unavailable"` when `owner` was sent (absent otherwise, same meaning as on `GET /tasks`): `unavailable` means the email did not resolve (no match, lookup outage or timeout, none configured), so empty totals are not an empty queue.

- Blocked versus waiting: each item carries `state`, from `classifyBlockState` (`task-store/src/task-state.ts`). `blocked` is task status `blocked` or a PR record's `blocked` flag. An open task that is not blocked is `waiting_on_dependency` when it has an unmet dependency (its `waitingOn` lists each `{ id, status }`; this wins over `hitl`), else `waiting_on_person` (`hitl`). Waiting is normal queueing, not a block: no episode records it.
- `totals` is `{ tasks, prs, waiting, mergedStillFlagged }`. `tasks` and `prs` count blocked only, as do `byReasonCode`, `bySession` and `byRepo`. `waiting` counts the waiting tasks, grouped apart under the top-level `waiting` (`byState`, `bySession`, `byRepo`), so a waiting task never shows under `(none)`. A merged PR record still flagged blocked is counted only in `mergedStillFlagged`: it is not listed or grouped, and its flag is not cleared.
- The groupings (`{ key, count, tasks, prs, oldestBlockedAt }`, oldest block first) cover every item in scope. Nothing is capped. A missing reason code groups under `(none)` and a missing session under `(no session)`. Each item carries `blockedReasonCode`, `resolver` and `category` as read by `classifyBlockReason` (a stored `unclassified`, or no stored code, is derived from the reason text; a PR blocked on its own uses its open episode's code and text when it has none), and each `byReasonCode` group carries `category`.
- `items` lists the blocked and waiting tasks and the blocked PRs, oldest block first (no block time last), paged by an explicit keyset cursor on (`blockedAt`, kind, id). Follow `nextCursor` until it is `null`; the groupings and totals are the same on every page.
- The tasks are those of `GET /tasks?state=blocked` (status `blocked`, or open with a non-empty `blockedBy`), split by `state` as above. Blocked PRs are those of `GET /prs?blocked=true`. A PR blocked on its own (`blockedVia: pr`) takes its block time from its open block episode, falling back to the PR record's `blockedAt`. A PR blocked only through a linked blocked task (`blockedVia: task`) takes the task's reason code and block time, and is not listed when that task is (it is counted once, under the task). A PR's session is its linked task's session.
- Scope is the caller's Principal, applied by the task and PR services the read composes: an agent token sees only its own account's rows in its repos. Links and episodes are read in batched queries. The service is `BlockedSummaryService` (`task-store/src/blocked-summary-service.ts`). The MCP `blocked_overview` tool reads this endpoint (`mcp-server/src/tools/blocked-overview.ts`).
- Caching: `main.ts` wraps it in `CachedBlockedSummaryService` (`task-store/src/blocked-summary-cache.ts`). A result is reused for up to 15 s, keyed by the Principal's account, agent and repo scope and every filter field (including `limit` and `cursor`), and identical concurrent calls share one computation. Failures are not cached, so a reply can trail a block change by up to the TTL.
