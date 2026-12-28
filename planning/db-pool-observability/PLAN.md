# Plan: db-pool-observability

Error-patrol theme 2: Prisma/pg pool and transaction-start timeouts (task-store). Fix the likely cause and add the observability that was missing when root-causing it.

## Pass 1

### Findings

- Prod ran `pg` pool `max: 2` (8 callers waiting). vitals-os#9674 raised it to 10 on 2026-12-22. Pool-timeout errors dropped from ~1-6/hour to a handful/day; most sibling issues have been quiet for weeks (5S 12-13, 5P 11-24, 83 12-03, 6S 11-16).
- `VITALS-OS-5T` (`Unable to start a transaction`) still fires. Its latest event (2026-12-23 15:02) carries `pg_pool: {max: 10, total: 3, idle: 0, waiting: 0}`: the pool is not full, so this is no longer exhaustion.
- Hypothesis (unconfirmed): nothing in `task-store/src/prisma-client.ts` sets `idleTimeoutMillis`, so `pg` reaps idle clients after its 10s default. After a quiet spell the next request dials a fresh TLS connection to Cloud SQL; if that exceeds Prisma's 2000ms `maxWait` the transaction fails to start.
- Existing observability (shared helpers in `@app-vitals/agent-lib/pool-observability`): a `pg_pool` snapshot attached only when a pool-timeout error is captured, route/server_name tags, connection-hold warnings (>2s), and a monitor that logs only while `waiting > 0`. Missing: acquire/dial latency, pool lifecycle (connect/remove) counts, a continuous pool gauge.

### Design

- **Fix (1.1):** set `idleTimeoutMillis` in `toPoolConfig` (default raised well above 10s, overridable via env, e.g. `SHIPWRIGHT_TASK_STORE_POOL_IDLE_TIMEOUT_MS`), keeping the explicit connect-timeout floor. Optional warm minimum is out of scope unless the metrics from 1.2 show reaping still hurts.
- **Observability (1.2):** a task-store-local `pool-metrics.ts` that wraps `pool.connect` to time each acquire and flags whether a new client was dialed (via the pool's `connect` event), emitting `Sentry.metrics.distribution("pg_acquire_ms", ms, {attributes:{route,new_connection}})`; counts pool `connect`/`remove` events (`pg_pool_connect`, `pg_pool_remove`); and adds last-acquire latency and remove count to the `pg_pool` error context. Implemented locally in shipwright rather than in agent-lib to avoid a cross-repo release and bump.
- **Observability (1.3):** a 15s sampler emitting `Sentry.metrics.gauge` for pool total/idle/waiting, and a structured `warn` log when an acquire exceeds 1s (route + pool state).
- All via the optional `deps.sentryClient`; no-ops when Sentry is unset. SDK 10.73 supports metrics. Intervals/thresholds overridable by env.
- Not a task: after 1.1 is deployed and 1.2 data shows no more tx-start timeouts, resolve the quiet pool-timeout Sentry issues and close the blocked pool `error-*` tasks and the agent-side duplicates (7737805484, 7815934169, 7730758427). Held clustering-test tasks (7807999683, 7807999604) stay open per Dan.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| db-pool-observability-1.1 | — | |
| db-pool-observability-1.2 | — | |
| db-pool-observability-1.3 | 1.2 | |

```
[START]
  ├─ 1.1 idleTimeoutMillis fix
  └─ 1.2 acquire timing + lifecycle counters
        └─ 1.3 gauge sampler + slow-acquire warn (same branch)
```

Safe to deploy standalone: yes (additive; 1.1 changes only idle eviction).

### Decision Log

- Approach agreed with Dan: fix + separate observability tasks, observability not folded into the fix so the fix is not blocked.
- Observability helpers implemented in shipwright, not agent-lib: avoids a release and version bump.
