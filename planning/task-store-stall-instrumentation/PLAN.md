# Plan: task-store-stall-instrumentation

Error-patrol follow-up to `db-pool-observability`: pool timeouts still fire at a low rate (VITALS-OS-5T, 5Y, 5S) after the pool fixes. The new slow-acquire logs point at bursts, not pool size.

## Pass 1

### Findings (24h of `pg_pool_slow_acquire` logs, 2026-12-24)

- 87 slow-acquire events in 44 bursts. 47 (54%) land at second :01 or :02 of the minute: every agent's loop cron runs `* * * * *` and fires `GET /tasks` in the same second.
- `GET /tasks` is 75 of 87 (86%); `connection held past threshold` warnings show `GET /tasks` holding a connection 2.1-2.3s and `GET /prs` up to 6.2s. The store holds about 6,250 tasks.
- 51 of 87 (59%) were slow acquires with idle connections available; 36 were genuinely saturated (10/10 busy, up to 17 waiting). Slow acquire with idle clients free points to a blocked event loop or slow dial, not pool starvation. On 2026-12-24 10:33:13 VITALS-OS-5Y, 5S and 5T fired in the same second, with `lastAcquireMs` 11,195 on a pool of 4/10 (0 waiting) and `removeCount` 126; no deploy was running.
- The idle-timeout fix is live (`pg pool idle timeout: 60000ms` in startup logs); its effect on churn is not yet measurable.
- Cannot tell from current data whether the stalls are a blocked event loop or slow SQL.

### Design

- **1.1 (instrumentation, task-store):** add an event-loop lag gauge (`Sentry.metrics.gauge("event_loop_lag_ms")`, sampled every 5s by measuring timer drift, so it works under Bun without relying on `perf_hooks.monitorEventLoopDelay`) and a per-route request-duration distribution (`Sentry.metrics.distribution("http_request_ms", ms, {attributes:{route, method, status_class}})`) from a middleware placed with the existing `routeContextMiddleware` in `task-store/src/app.ts`. Both go through the optional `deps.sentryClient` (no-op when Sentry is unset); the lag sampler is wired and stopped next to `enablePoolMetrics` in `main.ts`. A structured warn is logged when a single lag sample exceeds 500ms.
- **1.2 (loop tick offset, agent):** in `dispatchLoop` (`agent/src/coding/extension.ts`), delay the start of every loop tick by a stable per-agent offset of 0-20s derived from a hash of the agent id (deterministic, so cadence is unchanged and agents are spread across the minute). The offset is injectable for tests and skipped when the agent id is missing.
- **Later (not planned):** making `GET /tasks`/`GET /prs` cheaper (query, index or caching pass), driven by what 1.1 shows.
- After deploy: recheck VITALS-OS-5T, 5Y, 5S, 5V, 6P, 83; the slow-acquire logs by second-of-minute should flatten after 1.2.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| task-store-stall-instrumentation-1.1 | — | |
| task-store-stall-instrumentation-1.2 | — | |

Safe to deploy standalone: yes (1.1 is additive; 1.2 shifts tick start by at most 20s).

### Decision Log

- Per-agent stable offset rather than random per-tick jitter: keeps cadence predictable and is testable.
- Timer-drift lag sampler rather than `monitorEventLoopDelay`: avoids relying on Bun's partial `perf_hooks` support.
