# Plan: pr-skip-reason-tracking

Repo: app-vitals/shipwright. Origin: PR app-vitals/agent#782 auto-blocked after 3 review skips; the cause (a missing reviewer plugin) was not visible on the PR record, and the unblock path did not clear both a blocked PR and its blocked task.

## Pass 1 — 2026-12-15 — no spec (verbal)

### Design
1. **Skip reason on PRs.** Add nullable `PullRequest.lastSkipReason`. `POST /prs/:id/skip` accepts an optional `{reason}` body (the agent client already sends it; the route ignores it today). `PullRequestService.recordSkip(id, reason)` stores it. The streak stays a plain increment (decision: keep the `pr-skip-loop-guard` rule that blocking beats an infinite loop; tasks keep their reason-aware streak). The auto-block text becomes `Auto-blocked after N consecutive skips: {reason}` (no reason: the existing text), keeping the `Auto-blocked after` prefix and `consecutive skips` substring that `reason-code.ts` (`skip_spin`), `resetSkip`, `check-helpers.ts` and `/unblock` match on. `resetSkip` and `unblock` clear `lastSkipReason`. OpenAPI, generated admin types and the `prs.openapi.smoke` mock follow.
2. **Unblock clears both sides.** A PR is blocked when `pr.blocked` or any linked task has `status: blocked` (`isPrBlocked`). Unblocking only one side leaves the item blocked. `POST /prs/:id/unblock` also unblocks blocked linked tasks (all linked tasks for a bundle); `POST /tasks/:id/unblock` also unblocks a blocked linked PR record. The write rules stay as they are (which entity gets blocked is unchanged); only unblock is made symmetric. Linked tasks are resolved live by repo+pr, as in `GET /tasks?repo=&pr=` (the `taskId` column no longer exists).
3. **Unblock command target.** `/shipwright:unblock` parses its argument as an `org/repo` filter list, so a task id or PR target only works by fallback. Accept a task id or `org/repo#N` as the target (and keep `org/repo` as a repo filter), updating `commands/unblock.md` and its content test.

### Tasks
| Task | Title | Depends on | Layer | Cx | Model |
|---|---|---|---|---|---|
| pr-skip-reason-tracking-1.1 | feat: record the skip reason on PRs and name it in the auto-block text | - | Database | 3 | sonnet |
| pr-skip-reason-tracking-2.1 | fix: make unblock clear both the PR and its linked tasks | - | Shared | 3 | sonnet |
| pr-skip-reason-tracking-3.1 | fix: accept a task id or org/repo#N as the unblock target | 2.1 | CLI | 2 | haiku |

Dependency map: 1.1 and 2.1 start immediately; 3.1 waits on 2.1 (it documents the cascading behavior).
Breaking-change safety: all safe to deploy standalone (additive nullable column; behavior-widening unblock; docs-only command change).
Not carried: reason-aware PR streaks (deferred); a single block-write rule / `POST /prs/:id/block` (deferred; unblock symmetry removes the confusion for now).
HITL scan: no tasks require human steps.

## Decision Log
- PR streak semantics: kept the plain increment, record reason only (Dan, 2026-12-15).
- Block-write rule: not changed; unblock made symmetric instead (Dan, 2026-12-15).
