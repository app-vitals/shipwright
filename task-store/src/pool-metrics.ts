/**
 * task-store/src/pool-metrics.ts
 *
 * Pool metrics for the task-store pg pool: per-acquire latency
 * (`pg_acquire_ms`, tagged with route and whether a new client was dialed) and
 * pool lifecycle counters (`pg_pool_connect`, `pg_pool_remove`). Complements
 * the agent-lib hold/waiting observability. The metrics are a no-op when no
 * Sentry client is supplied; `trackCallbackConnectionHold` only logs, and
 * works without Sentry.
 */

import {
  type CheckoutPool,
  currentRouteContext,
  type PoolLog,
  snapshotPool,
} from "@app-vitals/agent-lib/pool-observability";

/** The slice of `Sentry.metrics` this module uses. */
export interface PoolMetricsClient {
  metrics?: {
    distribution: (
      name: string,
      value: number,
      options?: {
        unit?: string;
        attributes?: Record<string, string | boolean>;
      },
    ) => void;
    count: (name: string, value?: number) => void;
    gauge: (name: string, value: number) => void;
  };
}

/** The slice of `pg.Pool` this module touches. */
export interface MetricsPool {
  // biome-ignore lint/suspicious/noExplicitAny: matches pg's overloaded connect()
  connect: (...args: any[]) => any;
  on: (event: "connect" | "remove", listener: () => void) => unknown;
  off: (event: "connect" | "remove", listener: () => void) => unknown;
  totalCount?: number;
  idleCount?: number;
  waitingCount?: number;
}

export interface PoolMetricsOptions {
  /** Gauge sampling interval; env override applies when unset. */
  sampleIntervalMs?: number;
  /** Acquires slower than this log a warning; env override applies when unset. */
  slowAcquireMs?: number;
  env?: Record<string, string | undefined>;
}

export const DEFAULT_SAMPLE_INTERVAL_MS = 15_000;
export const DEFAULT_SLOW_ACQUIRE_MS = 1000;

function positiveNumber(raw: string | number | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** `METHOD pattern` of the request in progress, if any. */
function currentRoute(): string | null {
  const rc = currentRouteContext();
  return rc ? `${rc.method} ${rc.route}` : null;
}

export interface CallbackHoldOptions {
  /** Same default as agent-lib's `trackConnectionHold`. */
  thresholdMs?: number;
  log?: PoolLog;
  now?: () => number;
}

/**
 * Logs long connection holds for callback-style `pool.connect(cb)`, which is
 * how `pg.Pool#query` (ordinary single queries) checks out a client. agent-lib's
 * `trackConnectionHold` covers only the promise style and passes callbacks
 * through; this does the reverse, so together each hold is logged once.
 * Returns a function restoring the original `connect`.
 */
export function trackCallbackConnectionHold(
  pool: CheckoutPool,
  options: CallbackHoldOptions = {},
): () => void {
  const {
    thresholdMs = 2000,
    log = (m, d) => console.warn(m, d),
    now = () => performance.now(),
  } = options;
  const originalConnect = pool.connect;

  pool.connect = function (this: unknown, ...args: unknown[]) {
    if (typeof args[0] !== "function") {
      return originalConnect.apply(this, args);
    }
    const cb = args[0] as (...cbArgs: unknown[]) => unknown;
    // Read at call time: a queued callback fires in the releaser's context.
    const route = currentRoute();
    args[0] = function (this: unknown, ...cbArgs: unknown[]) {
      const [err, client] = cbArgs as [
        unknown,
        { release: (...a: unknown[]) => unknown } | undefined,
      ];
      if (err || !client) return cb.apply(this, cbArgs);
      const checkedOutAt = now();
      const release = client.release;
      let reported = false;
      // Every call still reaches pg, so its double-release error surfaces.
      const tracked = (...releaseArgs: unknown[]) => {
        if (!reported) {
          reported = true;
          const heldMs = now() - checkedOutAt;
          if (heldMs > thresholdMs) {
            log("pg connection held past threshold", {
              route,
              heldMs: Math.round(heldMs),
              pool: snapshotPool(pool),
            });
          }
        }
        return release.apply(client, releaseArgs);
      };
      client.release = tracked;
      // pg also passes the release function as the third (`done`) argument.
      return cb.call(this, err, client, tracked);
    };
    return originalConnect.apply(this, args);
  };

  return () => {
    pool.connect = originalConnect;
  };
}

export interface PoolMetricsStats {
  /** Latency of the most recent completed acquire, null before the first. */
  lastAcquireMs: number | null;
  /** Clients removed from the pool since metrics were enabled. */
  removeCount: number;
}

export interface PoolMetrics {
  stats: () => PoolMetricsStats;
  /** Restores `pool.connect` and detaches the event listeners. */
  stop: () => void;
}

const NOOP_METRICS: PoolMetrics = {
  stats: () => ({ lastAcquireMs: null, removeCount: 0 }),
  stop: () => {},
};

export function enablePoolMetrics(
  pool: MetricsPool,
  sentryClient?: PoolMetricsClient,
  now: () => number = () => performance.now(),
  options: PoolMetricsOptions = {},
): PoolMetrics {
  const metrics = sentryClient?.metrics;
  if (!metrics) return NOOP_METRICS;

  const env = options.env ?? process.env;
  const intervalMs =
    positiveNumber(options.sampleIntervalMs) ??
    positiveNumber(env.SHIPWRIGHT_TASK_STORE_POOL_SAMPLE_INTERVAL_MS) ??
    DEFAULT_SAMPLE_INTERVAL_MS;
  const slowMs =
    positiveNumber(options.slowAcquireMs) ??
    positiveNumber(env.SHIPWRIGHT_TASK_STORE_POOL_SLOW_ACQUIRE_MS) ??
    DEFAULT_SLOW_ACQUIRE_MS;

  const snapshot = () => ({
    total: pool.totalCount ?? 0,
    idle: pool.idleCount ?? 0,
    waiting: pool.waitingCount ?? 0,
  });
  const sample = () => {
    const s = snapshot();
    metrics.gauge("pg_pool_total", s.total);
    metrics.gauge("pg_pool_idle", s.idle);
    metrics.gauge("pg_pool_waiting", s.waiting);
  };
  const timer = setInterval(sample, intervalMs);
  timer.unref?.();

  let lastAcquireMs: number | null = null;
  let removeCount = 0;
  // pg emits 'connect' synchronously while dialing, before connect() resolves,
  // so a bump between start and settle means this acquire created a client.
  let connectEvents = 0;

  const onConnect = () => {
    connectEvents++;
    metrics.count("pg_pool_connect", 1);
  };
  const onRemove = () => {
    removeCount++;
    metrics.count("pg_pool_remove", 1);
  };
  pool.on("connect", onConnect);
  pool.on("remove", onRemove);

  const originalConnect = pool.connect;
  const record = (startedAt: number, connectsBefore: number, route: string) => {
    const ms = now() - startedAt;
    lastAcquireMs = ms;
    metrics.distribution("pg_acquire_ms", ms, {
      unit: "millisecond",
      attributes: {
        route,
        new_connection: connectEvents > connectsBefore,
      },
    });
    if (ms > slowMs) {
      console.warn(
        JSON.stringify({
          event: "pg_pool_slow_acquire",
          route,
          acquireMs: Math.round(ms),
          thresholdMs: slowMs,
          pool: snapshot(),
        }),
      );
    }
  };

  pool.connect = function (this: unknown, ...args: unknown[]) {
    const startedAt = now();
    const connectsBefore = connectEvents;
    // Resolve the route at call time: when the pool is full, pg-pool fires a
    // queued callback from _pulseQueue() in the releasing request's async
    // context, so a lookup at settle time would name the wrong route.
    const route = currentRoute() ?? "unknown";
    // Callback-style connect: pg-pool's Pool.query (used by the pg adapter for
    // ordinary queries) calls this.connect(cb). Record before the callback.
    if (typeof args[0] === "function") {
      const cb = args[0] as (...cbArgs: unknown[]) => unknown;
      let recorded = false;
      args[0] = function (this: unknown, ...cbArgs: unknown[]) {
        if (!recorded) {
          recorded = true;
          record(startedAt, connectsBefore, route);
        }
        return cb.apply(this, cbArgs);
      };
      return originalConnect.apply(this, args);
    }
    const result = originalConnect.apply(this, args);
    return Promise.resolve(result).then(
      (client) => {
        record(startedAt, connectsBefore, route);
        return client;
      },
      (err) => {
        record(startedAt, connectsBefore, route);
        throw err;
      },
    );
  };

  return {
    stats: () => ({ lastAcquireMs, removeCount }),
    stop: () => {
      clearInterval(timer);
      pool.connect = originalConnect;
      pool.off("connect", onConnect);
      pool.off("remove", onRemove);
    },
  };
}
