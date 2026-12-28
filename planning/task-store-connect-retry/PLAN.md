# Plan: task-store-connect-retry

Error-patrol leftovers, item 1: `ECONNREFUSED` from the agent's task-store query during a task-store rollout.

## Pass 1

### Findings

- Sentry VITALS-OS-4H (262 events, last 2026-10-19, older `agent/src/check-helpers.ts` path) and VITALS-OS-6G (7 events, last 2026-12-21): `TypeError: ECONNREFUSED: Unable to connect` thrown from `query()` in `agent/src/coding/check-helpers.ts` (called by `getDevTaskCandidates`), which aborts the loop tick and reaches Sentry.
- Cause is the task-store restarting during a rollout. The release-conductor API shows task-store and chart releases landing every 5-30 minutes (about 100/day). Both 6G events in the last 14 days line up with a chart deploy: 2026-12-20 21:27 (chart-1.32.1182 at 21:22) and 2026-12-21 09:12 (chart-1.32.1220 at 09:09). Only 2 events in 14 days, so the window is tiny.
- `error-7807999604` (ECONNRESET sibling) is a held clustering-test task per Dan and stays open.

### Design

- In the task-store client built in `agent/src/coding/check-helpers.ts`, wrap the read path (`query` and the single-record GETs that go through `doFetch`) in a small retry for connection-level failures only: `ECONNREFUSED` and `ECONNRESET` (matched on the error `code`/message), 3 attempts total with short backoff (about 1s then 3s, roughly 10s worst case), injectable sleep for tests. HTTP responses (any status) are never retried; writes (claim, heartbeat, release, PATCH, POST) are not retried here because they are not all idempotent.
- After the attempts are exhausted the original error is thrown unchanged, so a real outage still surfaces exactly as today.
- Out of scope: a tick-level skip for task-store outages, and retry for 5xx responses (pool theme).
- After deploy: close error-7619111645 and error-7803303312 and resolve VITALS-OS-4H and 6G. error-7807999604 stays held.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| task-store-connect-retry-1.1 | — | |

Safe to deploy standalone: yes.

### Decision Log

- Retry reads only; writes are not all idempotent (Dan approved the retry proposal, scope chosen here).
