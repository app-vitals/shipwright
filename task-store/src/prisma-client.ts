/**
 * task-store/src/prisma-client.ts
 *
 * Single construction site for the task-store PrismaClient.
 *
 * Prisma 7 removed the Rust query engine's built-in connection handling: the
 * client no longer reads the datasource URL itself (the v6 `datasources`
 * constructor option is gone, and `datasource { url }` is gone from
 * schema.prisma), and instead requires a driver adapter. Here that's `PrismaPg`
 * over a `pg.Pool`.
 *
 * main.ts and every `*.integration.test.ts` go through this factory so the
 * adapter wiring — and its pool-lifecycle and timeout defaults — lives in
 * exactly one place.
 */

import { pinPgSslMode } from "@app-vitals/agent-lib/pg-sslmode";
import {
  startPoolMonitor,
  trackConnectionHold,
} from "@app-vitals/agent-lib/pool-observability";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "../prisma/client/client.ts";
import { trackCallbackConnectionHold } from "./pool-metrics.ts";

export { PrismaClient };

/**
 * Floor for `pg`'s `connectionTimeoutMillis`. Prisma 6's Rust engine applied a
 * 5s Postgres connect timeout by default; `pg` defaults to 0 (wait forever), so
 * without this an unreachable database hangs the caller instead of failing
 * fast — which in turn would hang GET /health/ready rather than reporting
 * not-ready. Restated explicitly to preserve the v6 behaviour.
 *
 * A configured `pool_timeout` can raise this (see `toPoolConfig`), never lower
 * it.
 */
export const CONNECT_TIMEOUT_MS = 5000;

/**
 * Prisma-specific connection-string parameters that `pg` does not understand.
 * They were interpreted by the v6 query engine; under the driver adapter they
 * have to be translated into `pg.PoolConfig` (or dropped) or `pg` forwards
 * them to Postgres as unknown startup parameters and the connection fails.
 */
const PRISMA_ONLY_PARAMS = ["connection_limit", "pool_timeout", "schema"];

/** Env var that sets the pg pool max; takes precedence over `connection_limit`. */
/** pg.Pool's default `max` when none is configured. */
const PG_DEFAULT_POOL_MAX = 10;

export const POOL_MAX_ENV = "SHIPWRIGHT_TASK_STORE_POOL_MAX";

/**
 * Positive integer env value, or undefined when unset/blank. A set but invalid
 * value is ignored with a warning (never throws, never echoes more than the
 * variable's own value).
 */
function parsePositiveIntegerEnv(
  name: string,
  raw: string | undefined,
): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  console.warn(
    `[task-store] ignoring invalid ${name}=${JSON.stringify(raw)}: expected a positive integer`,
  );
  return undefined;
}

function parsePoolMax(raw: string | undefined): number | undefined {
  return parsePositiveIntegerEnv(POOL_MAX_ENV, raw);
}

/** pg's default `idleTimeoutMillis` is 10s; see `toPoolConfig` for why it is raised. */
export const PG_DEFAULT_IDLE_TIMEOUT_MS = 60_000;

export const POOL_IDLE_TIMEOUT_ENV =
  "SHIPWRIGHT_TASK_STORE_POOL_IDLE_TIMEOUT_MS";

function parsePoolIdleTimeout(raw: string | undefined): number | undefined {
  return parsePositiveIntegerEnv(POOL_IDLE_TIMEOUT_ENV, raw);
}

/**
 * Splits a Prisma-style Postgres URL into a `pg`-safe connection string plus
 * the `pg.PoolConfig` overrides implied by the Prisma-only query parameters.
 *
 * Exported for unit testing — callers should use `createPrismaClient`.
 */
export function toPoolConfig(
  databaseUrl: string,
  env: Record<string, string | undefined> = process.env,
): pg.PoolConfig {
  const url = new URL(databaseUrl);
  const overrides: pg.PoolConfig = {};

  const connectionLimit = url.searchParams.get("connection_limit");
  if (connectionLimit !== null && Number.isFinite(Number(connectionLimit))) {
    overrides.max = Number(connectionLimit);
  }

  // `SHIPWRIGHT_TASK_STORE_POOL_MAX` wins over the URL's `connection_limit`, so
  // the pool can be sized without editing the secret that holds the URL.
  const envMax = parsePoolMax(env[POOL_MAX_ENV]);
  if (envMax !== undefined) overrides.max = envMax;

  const schema = url.searchParams.get("schema");
  if (schema) overrides.options = `-c search_path=${schema}`;

  // `pool_timeout` (seconds) was v6's budget for waiting on a free pool slot,
  // independent of the connect timeout. `pg` has no separate acquire timeout:
  // pg-pool's `connect()` arms the same `connectionTimeoutMillis` timer on both
  // the "pool is full / queue behind an idle client" path and the "dial a new
  // client" path. A configured `pool_timeout` therefore widens that single
  // budget rather than being silently dropped — CI sets `pool_timeout=20`, and
  // on the server a webhook-carrying transaction can hold its pool connection
  // for up to `WEBHOOK_TX_TIMEOUT_MS` (10s, task-service.ts), longer than a
  // waiter capped at the 5s floor would tolerate.
  //
  // Deliberate divergence: v6 read `pool_timeout=0` as "wait forever". pg's
  // equivalent (`connectionTimeoutMillis: 0`) would apply to the connect path
  // too, so an unreachable database would hang GET /health/ready instead of
  // reporting not-ready. `0` — like a negative or non-numeric value — falls
  // back to the floor instead.
  const poolTimeout = url.searchParams.get("pool_timeout");
  const poolTimeoutMs =
    poolTimeout !== null && Number.isFinite(Number(poolTimeout))
      ? Number(poolTimeout) * 1000
      : 0;

  for (const param of PRISMA_ONLY_PARAMS) url.searchParams.delete(param);

  // Idle timeout: pg's 10s default reaps idle clients, so a burst after a quiet
  // spell redials (TLS included) and can outlast Prisma's 2000ms maxWait.
  // `SHIPWRIGHT_TASK_STORE_POOL_IDLE_TIMEOUT_MS` overrides the 60s default. It
  // is set after the `...overrides` spread so no URL parameter can replace it.
  const envIdle = parsePoolIdleTimeout(env[POOL_IDLE_TIMEOUT_ENV]);

  return {
    // Legacy sslmode aliases are pinned to verify-full so a future pg major
    // cannot silently drop certificate verification — see @app-vitals/agent-lib/pg-sslmode.
    connectionString: pinPgSslMode(url.toString()),
    connectionTimeoutMillis: Math.max(poolTimeoutMs, CONNECT_TIMEOUT_MS),
    ...overrides,
    idleTimeoutMillis: envIdle ?? PG_DEFAULT_IDLE_TIMEOUT_MS,
  };
}

/** Default sink for idle-client pool errors. */
function logIdlePoolError(err: unknown): void {
  console.error("[task-store] idle pg pool client error:", err);
}

/**
 * Builds the task-store's `pg.Pool` from `databaseUrl`.
 *
 * `pg.Pool` is an EventEmitter that re-emits errors raised by *idle* pooled
 * clients (a Postgres restart/failover or an idle-connection timeout), and an
 * unhandled `error` event on an EventEmitter throws — which would take down
 * this long-lived service instead of just failing the in-flight query. Prisma
 * 6's Rust engine absorbed connection loss internally, so the listener below
 * restores that behaviour: node-postgres already evicts the broken client from
 * the pool, so logging is enough and the next query re-connects. Mirrors
 * `createChatPool` in the platform chat service's prisma client.
 *
 * `logError` is injectable so the listener can be exercised without a real
 * Postgres failure.
 *
 * Exported for unit testing — callers should use `createPrismaClient`.
 */
export function createTaskStorePool(
  databaseUrl: string,
  logError: (err: unknown) => void = logIdlePoolError,
): pg.Pool {
  const config = toPoolConfig(databaseUrl);
  const pool = new pg.Pool(config);

  pool.on("error", logError);
  // pg's own default (10) applies when neither the env var nor connection_limit
  // is set. Only the size is logged — never the URL or credentials.
  console.log(`[task-store] pg pool max: ${config.max ?? PG_DEFAULT_POOL_MAX}`);
  console.log(
    `[task-store] pg pool idle timeout: ${config.idleTimeoutMillis ?? PG_DEFAULT_IDLE_TIMEOUT_MS}ms`,
  );

  return pool;
}

export interface PoolObservabilityConfig {
  /** Undefined → @app-vitals/agent-lib/pool-observability's default hold threshold. */
  holdThresholdMs?: number;
  /** Undefined → @app-vitals/agent-lib/pool-observability's default monitor interval. */
  monitorIntervalMs?: number;
}

/** Positive finite number, or undefined for unset / non-numeric / non-positive values. */
function parsePositiveMs(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Reads the pool-observability overrides from the environment
 * (`SHIPWRIGHT_TASK_STORE_POOL_HOLD_THRESHOLD_MS`,
 * `SHIPWRIGHT_TASK_STORE_POOL_MONITOR_INTERVAL_MS`). Invalid values are ignored
 * so a typo falls back to the defaults rather than disabling observability.
 *
 * Exported for unit testing.
 */
export function readPoolObservabilityConfig(
  env: Record<string, string | undefined> = process.env,
): PoolObservabilityConfig {
  return {
    holdThresholdMs: parsePositiveMs(
      env.SHIPWRIGHT_TASK_STORE_POOL_HOLD_THRESHOLD_MS,
    ),
    monitorIntervalMs: parsePositiveMs(
      env.SHIPWRIGHT_TASK_STORE_POOL_MONITOR_INTERVAL_MS,
    ),
  };
}

/**
 * Turns on connection-hold tracking (promise- and callback-style checkouts)
 * and the waiting-clients monitor for `pool`. Observability only — pool size
 * and query behavior are untouched.
 * Returns a function that stops the monitor and restores `pool.connect`.
 */
export function enablePoolObservability(
  pool: pg.Pool,
  config: PoolObservabilityConfig = readPoolObservabilityConfig(),
): () => void {
  const untrackCallback = trackCallbackConnectionHold(pool, {
    thresholdMs: config.holdThresholdMs,
  });
  const untrack = trackConnectionHold(pool, {
    thresholdMs: config.holdThresholdMs,
  });
  const stopMonitor = startPoolMonitor(pool, {
    intervalMs: config.monitorIntervalMs,
  });
  return () => {
    stopMonitor();
    // Reverse of the wrap order, so `connect` ends up as it started.
    untrack();
    untrackCallback();
  };
}

/**
 * Builds an adapter-backed PrismaClient for the given Postgres URL.
 *
 * `disposeExternalPool` is on deliberately: `PrismaPg` defaults it to `false`,
 * meaning a caller-supplied pool outlives `prisma.$disconnect()`. The
 * integration suite builds and disconnects a client per test and the service
 * ends its client on graceful shutdown, both of which assume `$disconnect()`
 * actually releases the sockets — as it did in v6.
 *
 * Also returns the underlying `pool` so main.ts can attach pool observability.
 */
export function createPrismaClientWithPool(databaseUrl: string): {
  prisma: PrismaClient;
  pool: pg.Pool;
} {
  const pool = createTaskStorePool(databaseUrl);
  const adapter = new PrismaPg(pool, { disposeExternalPool: true });
  return { prisma: new PrismaClient({ adapter }), pool };
}

export function createPrismaClient(databaseUrl: string): PrismaClient {
  return createPrismaClientWithPool(databaseUrl).prisma;
}
