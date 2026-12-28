# Task store: block episodes

A block episode is one row recording one stretch of time a task or PR record was blocked: why (a reason code), who is expected to clear it (the resolver), and how long it lasted. This page is the reference for the record, the reason codes and resolvers, the optional `reasonCode` request field, and how episodes are recorded. The rest of the task store is in [`task-store.md`](./task-store.md); PR block fields are in [`task-store-pr-tracking.md`](./task-store-pr-tracking.md#block-reason-codes).

## The record

`BlockEpisode` (pipeline-friction 1.2) stores one row each time a task or PR record is blocked, added by the additive migration `20261212030000_add_block_episode`. Fields: `id`, `accountId` (required, no default), `subjectKind` (`task` | `pull_request`), `subjectId` (a plain string, not a foreign key, so the episode outlives its subject), `repo`, `reasonCode`, `reasonText` (raw text at open), `checkName` (when the text names one), `resolver` (`human` | `automation` | `either` | `unknown`, stored at open), `hitl` (the record's flag when it blocked), `groupKey`, `startTime`, `endTime` (`null` while open), `endedBy` (`auto` | `human` | `merged` | `cancelled`, `null` while open), `createdAt`. Duration is `endTime - startTime`, computed on read and never stored. Indexes: `(accountId, subjectKind, subjectId, endTime)`, `(groupKey)`, `(accountId, repo, startTime)`.

- Code, resolver and group key come from `task-store/src/reason-code.ts`. A `main_red` block's `groupKey` is `main_red:{base commit}:{check}`, so two PRs blocked by the same base commit and check share it.
- `episodeAction(before, after, method, actor)` (`block-episode.ts`, pure) returns `open`, `close` (with `endedBy`) or `nothing`. A PR is blocked when `blocked` is true, a task when `status` is `blocked`. Re-blocking opens a new episode; a reason-text change while blocked does nothing; a terminal new state (`merged`, `cancelled`, PR `closed`) closes with `merged` / `cancelled`; otherwise the close is `human` for an `unblock` or an email actor and `auto` for everything else.
- `BlockEpisodeService` (`block-episode-service.ts`) opens (idempotent while one is open) and closes. Closing a subject with no open episode, such as a record blocked before the migration, is a no-op. No backfill: only blocks that open after deploy get an episode. Episodes are read through `GET /block-episodes` and `GET /block-episodes/summary` (see [Block episode reads](./task-store-telemetry.md#block-episode-reads)). The summary takes a repeatable `repo` and merges the groups server-side; the list already takes `subjectId`, `limit` and `cursor`, and `GET /tasks/:id/events` already takes `limit` and `cursor`.

## Reason codes and resolvers

A code is an open string. The seeded table maps raw `blockedReason` text to a code by prefix or substring (case-sensitive; the first matching row wins). Text that matches nothing is `unclassified` with the raw text kept; blank text is `none`. Each seeded code has an expected resolver (`human`, `automation` or `either`) stored on the episode when it opens. A code outside the table (and `unclassified`) has resolver `unknown`.

| Code | Resolver | Matches text that |
|------|----------|-------------------|
| `main_red` | either | starts with `main_red:` |
| `external_ci` | human | starts with `external_ci:` |
| `ci_flaky` | automation | starts with `ci_flaky:` |
| `ci_needs_human` | human | starts with `ci_needs_human:` |
| `post_merge_ci_failed` | human | contains `Post-merge CI failed` |
| `squash_merge_failed` | either | contains `Squash merge failed` |
| `branch_protection` | human | contains `Merge blocked by branch protection` |
| `gate` | human | starts with `gate:` |
| `skip_spin` | either | starts with `Auto-blocked after` and contains `consecutive skips` |
| `ci_streak` | human | starts with `Auto-blocked after` and contains `consecutive patch cycles hitting the same CI failure` |
| `needs_review` | human | starts with `needs-review:` |
| `implementation_blocked` | human | contains `implementation_blocked_after_model_escalation` |
| `requirements_not_met` | human | contains `requirements_not_met` |
| `pr_creation_failed` | either | contains `pr_creation_failed` |
| `ci_max_retries_exhausted` | human | contains `ci_max_retries_exhausted` |
| `pattern_violations` | either | contains `pattern_violations` |
| `merge_conflict` | either | contains `merge-conflict` |
| `review_disagreement` | human | contains `second-round disagreement` |
| `structurally_unfixable` | human | contains `structurally unfixable` |
| `review_finding_fix_blocked` | either | contains `review-finding fix blocked` |
| `ci_fix_blocked` | either | contains `CI-fix blocked` |

Generic codes have no text pattern and are written only through an explicit `reasonCode`: `superseded` (automation), `contract_change_gate` (human), `patch_no_progress` (either), `needs_decision` (human), `precondition_missing` (either), `access_required` (human), `invalid_task` (either), `quality_gate_failed` (human), `policy_guard` (human), `waiting_on_dependency` (either), `human_in_progress` (human), `orphaned` (automation).

The table lives in `task-store/src/reason-code.ts` and is the source of truth; `plugins/shipwright/skills/unblock/SKILL.md` stays hand-edited and a content test fails when it stops listing a seeded pattern it lists today.

## The optional `reasonCode` field

`reasonCode` is an optional string (or `null`) on the writes that set a block: `PATCH /tasks/:id`, `POST /tasks` and `/tasks/bulk`, `POST /tasks/:id/fail`, and `PATCH /prs/:id`. It is stored on the record as `blockedReasonCode` (a nullable column on `Task` and `PullRequest`, added by the additive migration `20261212040000_add_blocked_reason_code`) and returned wherever the record is read.

- An explicit non-blank code wins over parsing the reason text. A code that is not in the table is stored as given, with resolver `unknown`.
- Omitting it changes nothing, so an older plugin keeps working: the code is then parsed from the reason text. On `PATCH /tasks/:id`, `POST /tasks`, `/tasks/bulk` and `PATCH /prs/:id` a non-string value is a `400`; `POST /tasks/:id/fail` ignores a non-string value and parses the reason text instead.
- The code is dropped when the block lifts: `POST /tasks/:id/unblock`, a task `PATCH` that moves `status` off `blocked`, a PR `PATCH` with `blocked: false`, `POST /prs/:id/unblock`, `POST /prs/:id/skip/reset`, and a closed or merged PR clearing its block. A gate block never carries a code.
- Auto-blocks (the skip threshold, the stale-claim reaper, the CI-failure streak) write no code; their code comes from parsing the reason text they write.

## How episodes are recorded

`TaskService` and `PullRequestService` each take one optional `onTransition(before, after, method, actor)` callback (the last constructor argument; `TransitionCallback` in `block-episode-recorder.ts`). `StaleClaimReaper` takes none: its task reap goes through `TaskService.reapStale()`, which fires the callback on the task service. `createBlockEpisodeRecorder(prisma)` is the only implementation: it asks `episodeAction` whether the change opens or closes an episode and calls `BlockEpisodeService`. `main.ts` passes it to `TaskService` and `PullRequestService`. There is no registry or event bus.

- The callback runs after the update commits, never inside the database transaction. An update that rolls back fires nothing.
- An error it throws is caught and logged as a warning (`[task-store] onTransition callback failed ...`); the update stays committed and the caller sees success. A failed write therefore leaves that block without an episode.
- With no callback the services behave exactly as before, with no extra reads.
- It fires for the methods that already write the audit trail (claim, complete, fail, release, `recordSkip`, `resetSkip`, `unblock`, `update`, `patch-by-pr`, `recordGate`, the task reap in `TaskService.reapStale()`, which the stale-claim reaper calls, and `replace`, the cancellation of a [blocked scan task](./task-store-system-crons.md#system-crons) a later one replaces). The PR `PATCH` route writes no audit row, but fires the callback as method `update`. The actor is the record's claimant, else `system`; the reaper's task reap passes `null`.
- `hitl` is recorded at block time from the task's `hitl` flag (a PR has none, so `false`); the stale-claim reaper leaves `hitl` unchanged when its skip streak blocks a task, so those episodes record the task's existing flag (normally `false`).
- Not covered yet: creating a record that is already blocked, and the PR block that `POST /tasks/:id/gate` writes on a task's PR (only the task side fires).

## Blocked summary

`GET /blocked-summary` reports what is blocked right now in one Principal-scoped read, so a client no longer pages `/tasks?state=blocked`, `/prs?blocked=true` and `/block-episodes` under caps, makes per-PR task lookups, and groups locally (the MCP `blocked_overview` tool is built on it). Query: `repo` (repeatable: any of the repos, merged and sorted by the service), `owner` (an email; the session's owner, so a PR matches through its linked task's session and a PR with no linked task never does; an unknown owner returns nothing), `session`, `limit` (default 100, at most 1000), `cursor`. Admin tokens are unrestricted and agent tokens see only their own account's rows. `400` on a bad `limit` or cursor. The response is `{ totals, byReasonCode, bySession, byRepo, items, limit, nextCursor }`, plus `ownerLookup: "ok" | "unavailable"` when `owner` was sent (absent otherwise, same meaning as on `GET /tasks`): `unavailable` means the email did not resolve (no match, lookup outage or timeout, none configured), so empty totals are not an empty queue.

- `totals` (`{ tasks, prs }`) and the three groupings (`{ key, count, tasks, prs, oldestBlockedAt }`, oldest block first) cover every blocked item in scope. Nothing is capped. A missing reason code groups under `(none)` and a missing session under `(no session)`.
- `items` lists the blocked tasks and PRs, oldest block first (no block time last), paged by an explicit keyset cursor on (`blockedAt`, kind, id). Follow `nextCursor` until it is `null`; the groupings and totals are the same on every page.
- Blocked tasks are those of `GET /tasks?state=blocked`: status `blocked`, or open with a non-empty `blockedBy`. Blocked PRs are those of `GET /prs?blocked=true`. A PR blocked on its own (`blockedVia: pr`) takes its block time from its open block episode, falling back to the PR record's `blockedAt`. A PR blocked only through a linked blocked task (`blockedVia: task`) takes the task's reason code and block time, and is not listed when that task is (it is counted once, under the task). A PR's session is its linked task's session.
- Scope is the caller's Principal, applied by the task and PR services the read composes: an agent token sees only its own account's rows in its repos. Links and episodes are read in batched queries. The service is `BlockedSummaryService` (`task-store/src/blocked-summary-service.ts`). The MCP `blocked_overview` tool reads this endpoint (`mcp-server/src/tools/blocked-overview.ts`).
- Caching: `main.ts` wraps it in `CachedBlockedSummaryService` (`task-store/src/blocked-summary-cache.ts`). A result is reused for up to 15 s, keyed by the Principal's account, agent and repo scope and every filter field (including `limit` and `cursor`), and identical concurrent calls share one computation. Failures are not cached, so a reply can trail a block change by up to the TTL.
