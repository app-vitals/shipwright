# Plan: claude-quota-backoff

Error-patrol theme 6, item 4: Claude weekly-limit (429) failures retried every loop tick.

## Pass 1

### Findings

- VITALS-OS-65: `ClaudeRunError: claude exited 1: api_error_status=429 You've hit your weekly limit · resets 8pm (UTC)`, 1,135 events 2026-09-19 to 2026-10-04 from one agent, none in the last 14 days. Each loop tick dispatched an item, the run failed on the exhausted quota, and the next tick did it again.
- Where it fails: inside `dispatch()` in `agent/src/coding/loop-orchestrator.ts`, after the item is claimed. The dispatch catch records the failed run (`cronRunReporter.completeRun(..., "failed", ...)`), calls `recordSkip(..., DISPATCH_ERROR_SKIP_REASON)`, reports to Sentry via `reportClaudeError`, and rethrows; the drain loop catch then logs `Dispatch failed for ...` and `continue`s. The failure never aborts the tick, so a tick-level guard (like `withGhAuthGuard`) cannot see it, and the item stays claimed.
- The error text carries the reset time, so the loop can resume at the reset.
- The pattern matches `gh-rate-limit-backoff`: back off instead of retrying every minute, report once per episode, stay visible without a Sentry exception.

### Design

- Detect the quota error in the orchestrator's dispatch failure handling: `ClaudeRunError` with `apiErrorStatus === 429` and a usage-limit message (`/hit your .*limit/i`). Other 429s and all other errors keep today's behavior.
- On detection: set an orchestrator-level `quotaBackoffUntil` (same shape as the existing `backoffUntil` empty-queue backoff, checked at the top of the tick before any candidate collection and logged distinctly). Resume time is the parsed `resets {time} (UTC)` when it falls within the next 24h; otherwise (unparseable, or a weekly reset further out) probe again after 60 minutes, so the loop never sleeps indefinitely. Add 0-60s jitter.
- Release the item's claim (best effort, using the existing release helpers) so another agent with its own quota can pick it up.
- Per episode, not per tick: one warning log, `Sentry.metrics.count("claude_quota_exhausted", 1, {attributes:{agent_id}})` via the existing sentryClient, and one skipped cron run (reason `claude:quota-exhausted until {ISO}`) so the admin runs list shows it. The 429 is not reported to Sentry as an exception.
- Out of scope (decided with Dan): exempting a mid-dispatch 429 from the skip streak (`SKIP_BLOCK_THRESHOLD = 3`). Revisit only if a quota-caused auto-block is observed; the new counter and skipped runs make that visible.
- Dependency: the `gh-rate-limit-backoff` task adds the once-per-episode skipped-run reporting this reuses, so this task depends on it. At planning time that task was merged but blocked on a cancelled post-merge CI run.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| claude-quota-backoff-1.1 | gh-rate-limit-backoff-1.1 | |

Safe to deploy standalone: yes (a narrow new branch for an exact error signature).

After deploy: resolve VITALS-OS-65 and close error-7742646188.

### Decision Log

- Orchestrator-level backoff rather than a tick guard, because dispatch errors never reach the tick.
- No skip-streak exemption yet (Dan).
