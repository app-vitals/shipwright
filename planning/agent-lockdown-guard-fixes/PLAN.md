# Plan: agent-lockdown-guard-fixes

Home repo: `app-vitals/shipwright`. No spec file; planned from a verbal request.

## Background

After agent access was locked down, the agent's task-store token became an agent-scoped token (`agentId` set) instead of an admin token. Two things surfaced:

1. `/shipwright:agent-readiness` hit `GET /system-crons` and got 403 (`requireAdmin`, `task-store/src/routes/system-crons.ts`). The scorer calls it from `isRepoScoped` (aborts the run), `cronsOffFor` (swallows the error) and `detectSelfMaintaining`.
2. dev-task re-dispatched the stuck `SC-agent-readiness-*` task for hours instead of blocking it.

## Findings

### Guard audit (agent-scoped token)
Only two task-store surfaces are admin-only: `/system-crons/*` and `/tokens`. `/tokens` appears only in human setup docs. The only agent-run caller of `/system-crons` is the readiness scorer. All other task-store reads and agent-API reads the skills use returned 200 with the agent token.

### Why dev-task never blocked
The skip-streak auto-block (`recordSkip`, `computeSkipStreak`, threshold 3) and the stale-claim reaper exist but never trip:
- A non-silent dev-task run takes an unconditional `resetSkip` (`agent/src/coding/loop-orchestrator.ts`, "real progress clears any prior skip streak"). The before/after progress check is PR-only (`itemType === "pr"`) and only runs on the silent path.
- DTW-1.3 auto-resume re-runs a still-claimed task up to 3 more times, giving bursts of 4 dispatches seconds apart.
- A second agent's silent run records `command:no-work`, overwriting the reaper's `stale_claim_timeout`. The streak needs the same reason 3 times in a row, so it restarts at 1 each cycle.
- patch and review also block from the skill via `references/escalation-pattern.md`; dev-task only has fixed block reasons and no "required call failed" step.

## Design

No new endpoint and no new runtime mechanism. Reuse the existing streak, auto-block and `/unblock`.

- **System-cron reads:** drop the blanket admin guard on the three GET routes (list, last-trigger, triggers); keep admin-only on create, patch, enable, disable and fire. Agent tokens already resolve to their own account via `resolveAccountScope`. The guard is a single `app.use("*", ...)` (`task-store/src/routes/system-crons.ts:314`), so it becomes per-route middleware on the five mutating routes. Update the "admin-only" OpenAPI summaries on list, last-trigger and triggers, the 403 description (line 66), and the header comments (`system-crons.ts:7`, `task-store/src/app.ts:23`). Regenerate `task-store/openapi.json` and `docs/mcp-tools.md` (derived from them).
- **Fail loudly, not gracefully:** the scorer must not swallow access errors. A 401/403 aborts the run so the task is blocked and the failure is seen.
- **dev-task progress:** snapshot task state (`status`, `pr`, `branch`, `claimedBy`) before and after a whole dispatch (including auto-resumes). Unchanged means `recordSkip` with a shared no-progress reason instead of `resetSkip`. The stale-claim reaper uses the same reason string so the two no longer alternate.
- **Skill step:** dev-task blocks the task with a reason when a required call fails in a way a retry will not fix, in the shape of `escalation-pattern.md`. Applies to slash-command (`SC-*`) tasks too.
- **Regression check:** a contract test fails when a plugin skill or script calls an admin-only task-store route.

## Tasks

| Task | Depends on | Layer |
|---|---|---|
| agent-lockdown-guard-fixes-1.1 | none | API |
| agent-lockdown-guard-fixes-1.2 | none | CLI |
| agent-lockdown-guard-fixes-2.1 | none | CLI |
| agent-lockdown-guard-fixes-2.2 | none | Background |
| agent-lockdown-guard-fixes-2.3 | none (bundled with 2.2) | Background |
| agent-lockdown-guard-fixes-3.1 | 1.1 | Shared |

```
[START]
  ├─ 1.1 allow agent reads of system-cron definitions
  │     └─ 3.1 contract test for admin-only routes
  ├─ 1.2 scorer fails loudly on access errors
  ├─ 2.1 dev-task skill blocks on unrecoverable call failure
  └─ 2.2 + 2.3 (one branch) dev-task no-progress streak + shared reaper reason
```

## Breaking Change Safety

- 1.1 widens read access only; safe to deploy standalone: yes.
- 1.2 changes scorer behavior from swallowing to failing; no consumers beyond the readiness run: yes.
- 2.2/2.3 change the reaper's recorded skip reason string. Consumers that match the old string are updated in the same PR (atomic update): `task-store/src/stale-claim-reaper.ts` (`STALE_CLAIM_REAP_REASON`, currently an unexported const at line 50), `stale-claim-reaper.unit.test.ts`, `stale-claim-reaper.integration.test.ts`, and `docs/task-store-pr-tracking.md:86`. `task-store/src/task-service.ts:136` only mentions the string in a comment (update the comment); `commands/unblock.md` does not match on it. Existing rows with `lastSkipReason=stale_claim_timeout` restart their streak at 1 after the change. The reaper lives in `task-store` and the orchestrator in `agent`, which do not import each other, so the shared reason is a literal in both, pinned equal by a content test (or exported from a package both already depend on).
- 2.1 and 3.1 are additive: yes.

## Not carried

- The five blocked `SC-agent-readiness-*` tasks need `/unblock` after 1.1 ships. No task is filed: blocked tasks are the signal.

## Decision Log

- Scorer 403: option 1 chosen (relax GET only), not a new endpoint, not graceful degradation.
- dev-task blocking: count once per dispatch with a live-state check plus a skill-level block step.
