# Plan: system-cron-single-open

Home repo: `app-vitals/shipwright`. No written spec; the requirement came from an incident review.

## Problem

On a single catch-up, the `security-patrol` system cron created 42 tasks (about 7 daily slots x 6 repos) at once. Cause: the cron's schedule was changed from weekly to daily. The scheduler's catch-up baseline is `max(last claimed slot, enabledAt)`, and a schedule edit does not move either, so every newly-due daily slot since the last weekly firing was fired in one burst. Separately, nothing stops a cron from creating a new task for a repo that still has an unfinished task from an earlier slot (e.g. `error-patrol` piled up one blocked task per day on a missing credential).

## Design

Business logic only. No schema change.

1. **Scheduler catch-up (`admin/src/coding/system-cron-scheduler.ts`).** `dueSlots()` still returns every slot after the baseline, but the tick fires only the last one. The baseline advances to that slot, so intermediate slots are never replayed. This covers schedule edits, outages and an unconfigured lookup App alike.
2. **`SystemCronService.fire()` (`task-store/src/system-cron-service.ts`).** Inside the existing transaction:
   - Take `pg_try_advisory_xact_lock(hashtext(cronId))` first. If it is not acquired, return `claimed: false` and write nothing; the slot stays unclaimed and is re-fired on the next tick. Two fires of the same cron (different slots, e.g. from two admin replicas) therefore never interleave; different crons do not block each other.
   - Order inside the transaction: lock, then query open tasks and filter repos, then insert the trigger row with the filtered count, then create tasks. The query must come before the claim insert because `fire()` writes `taskCount` in that insert, and `taskCount` means tasks created. The open-task query matches `source = "system-cron"`, `originRef = cronId`, `status IN (pending, in_progress, pr_open, approved, blocked)` and `repo IN (repos)`; those repos are dropped before the trigger row and tasks are written.
   - A slot whose repos are all skipped is still claimed (trigger row written, `taskCount` = tasks created) so the scheduler does not retry it every tick. Send no `task.write` webhook when no task was created.
3. **Key choice.** The match is `(originRef, repo, source = "system-cron")`, not `originRef + repo`. Downstream tasks filed by the scan (`security-fix`, `error-fix`, ...) also carry `originRef = cronId`; they have their own lifecycle and dedup and can stay open for weeks (hitl, blocked), so counting them would stop the repo being scanned.
4. **Terminal states** (done, merged, deployed, released, cancelled) do not block: the next slot creates a new task.

## Decision Log

- Concurrency: advisory lock on `cronId`, try-lock (no waiting). Chosen with Dan; a held lock returns `claimed: false` and the retry next tick sees the winner's tasks.
- Catch-up: fire only the latest missed slot (chosen with Dan over oldest-only and baseline-reset-on-schedule-change).
- Response shape unchanged: `taskIds` lists only created tasks; no `skippedRepos` field.

## Tasks

| Task | Title | Depends on | Complexity | Model |
|---|---|---|---|---|
| system-cron-single-open-1.1 | fix: fire only the latest missed system-cron slot on catch-up | — | 2 | haiku |
| system-cron-single-open-1.2 | fix: skip system-cron repos that already have an open scan task | — | 3 | sonnet |

Dependency Map: no edges. 1.1 (root cause) should ship first; the two touch different packages (`admin`, `task-store`) so they are separate PRs.

Safe to deploy standalone: yes for both (no renames, removals or constraints).

### system-cron-single-open-1.1
- Scheduler fires only the last due slot per definition per tick; the baseline advances to it.
- Docs and comments: update every place that documents the per-slot catch-up (site-docs freshness is enforced): the header comment of `admin/src/coding/system-cron-scheduler.ts` ("Catch-up is unbounded", lines ~10-14), `docs/task-store.md` (scheduler paragraph, ~line 229), `docs/agent-key-files.md` (scheduler row, line 20), `site/src/content/docs/system-crons.mdx` (schedule line ~28, "slots missed ... are caught up") and `site/src/content/docs/admin-console-glossary.mdx` (~line 717, "Scheduled times missed ... are caught up"). Re-grep "catch" in `docs/` and `site/src/content/docs/` before finishing.
- Tests: unit test that three due slots produce one fire for the latest; scheduler integration test that the next tick computes no due slots. Retire/update any existing scheduler test that asserts one fire per missed slot, since that behavior is intentionally removed.

### system-cron-single-open-1.2
- `fire()` takes the advisory try-lock, then queries and skips repos with an open `source = "system-cron"` task for the same `originRef`, only then inserts the trigger row (`taskCount` = filtered count), keeps the slot claimed when all are skipped, and sends no webhook for an empty batch.
- Update the `/fire` route description and `docs/task-store.md`; regenerate `openapi.json` and `docs/mcp-tools.md` if the description changes.
- Tests (integration, real DB): open tasks in each non-terminal status (pending, in_progress, pr_open, approved, blocked) skip their repo; a terminal task does not; an open `security-fix` task with the same `originRef` does not block a scan; held lock returns `claimed: false` with no rows; all-skipped slot is claimed with `taskCount` 0.
