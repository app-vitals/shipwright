/**
 * task-store/src/pool-metrics.ts
 *
 * Pool metrics for the task-store pg pool: per-acquire latency
 * (`pg_acquire_ms`, tagged with route and whether a new client was dialed) and
 * pool lifecycle counters (`pg_pool_connect`, `pg_pool_remove`). Complements
 * the agent-lib hold/waiting observability. Everything is a no-op when no
 * Sentry client is supplied.
 */

import { currentRouteContext } from "@app-vitals/agent-lib/pool-observability";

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
  };
}

/** The slice of `pg.Pool` this module touches. */
export interface MetricsPool {
  // biome-ignore lint/suspicious/noExplicitAny: matches pg's overloaded connect()
  connect: (...args: any[]) => any;
  on: (event: "connect" | "remove", listener: () => void) => unknown;
  off: (event: "connect" | "remove", listener: () => void) => unknown;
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
): PoolMetrics {
  const metrics = sentryClient?.metrics;
  if (!metrics) return NOOP_METRICS;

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
  const record = (startedAt: number, connectsBefore: number) => {
    const ms = now() - startedAt;
    lastAcquireMs = ms;
    const route = currentRouteContext();
    metrics.distribution("pg_acquire_ms", ms, {
      unit: "millisecond",
      attributes: {
        route: route ? `${route.method} ${route.route}` : "unknown",
        new_connection: connectEvents > connectsBefore,
      },
    });
  };

  pool.connect = function (this: unknown, ...args: unknown[]) {
    // Callback-style connect is not used by the pg adapter; leave it untouched.
    if (typeof args[0] === "function") {
      return originalConnect.apply(this, args);
    }
    const startedAt = now();
    const connectsBefore = connectEvents;
    const result = originalConnect.apply(this, args);
    return Promise.resolve(result).then(
      (client) => {
        record(startedAt, connectsBefore);
        return client;
      },
      (err) => {
        record(startedAt, connectsBefore);
        throw err;
      },
    );
  };

  return {
    stats: () => ({ lastAcquireMs, removeCount }),
    stop: () => {
      pool.connect = originalConnect;
      pool.off("connect", onConnect);
      pool.off("remove", onRemove);
    },
  };
}
