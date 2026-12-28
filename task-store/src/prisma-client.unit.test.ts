/**
 * task-store/src/prisma-client.unit.test.ts
 *
 * Unit tests for `toPoolConfig` — the pure URL→`pg.PoolConfig` translation that
 * replaces Prisma 6's Rust-engine handling of Prisma-only connection-string
 * parameters — and for `createTaskStorePool`'s idle-client error handling.
 *
 * What matters for `toPoolConfig` is that every Prisma-only parameter is either
 * translated into a `pg.PoolConfig` field or dropped from the connection string
 * — anything left in the URL is forwarded to Postgres as an unknown startup
 * parameter and the connection fails.
 *
 * No I/O in either group: `toPoolConfig` just parses a URL, and the pool is
 * constructed but never connects — its error path is driven by emitting on the
 * pool directly, the same way node-postgres surfaces an idle-client failure.
 */

import { describe, expect, spyOn, test } from "bun:test";
import {
  CONNECT_TIMEOUT_MS,
  createTaskStorePool,
  PG_DEFAULT_IDLE_TIMEOUT_MS,
  readPoolObservabilityConfig,
  toPoolConfig,
} from "./prisma-client.ts";

const BASE_URL = "postgresql://user:pass@localhost:5432/shipwright_task_store";

describe("toPoolConfig", () => {
  test("passes a no-query-params URL through with only the connect-timeout floor", () => {
    const config = toPoolConfig(BASE_URL);

    expect(config.connectionString).toBe(`${BASE_URL}`);
    expect(config.connectionTimeoutMillis).toBe(CONNECT_TIMEOUT_MS);
    expect(config.max).toBeUndefined();
    expect(config.options).toBeUndefined();
  });

  test("translates schema= into a search_path option and strips it from the URL", () => {
    const config = toPoolConfig(`${BASE_URL}?schema=task_store`);

    expect(config.options).toBe("-c search_path=task_store");
    expect(config.connectionString).not.toContain("schema");
  });

  test("translates connection_limit= into max and strips it from the URL", () => {
    const config = toPoolConfig(`${BASE_URL}?connection_limit=5`);

    expect(config.max).toBe(5);
    expect(config.connectionString).not.toContain("connection_limit");
  });

  test("raises connectionTimeoutMillis to a configured pool_timeout (seconds→ms)", () => {
    // pg has no separate pool-acquire timeout: connectionTimeoutMillis bounds
    // both the wait for a free slot and a new client's connect, so a
    // configured pool_timeout has to widen it or it is silently lost.
    const config = toPoolConfig(`${BASE_URL}?pool_timeout=20`);

    expect(config.connectionTimeoutMillis).toBe(20_000);
    expect(config.connectionString).not.toContain("pool_timeout");
  });

  test("never lowers connectionTimeoutMillis below the connect-timeout floor", () => {
    for (const value of ["1", "0", "-5", "not-a-number", ""]) {
      const config = toPoolConfig(`${BASE_URL}?pool_timeout=${value}`);
      expect(config.connectionTimeoutMillis).toBe(CONNECT_TIMEOUT_MS);
    }
  });

  test("handles the CI-style URL: all Prisma-only params translated and stripped", () => {
    const config = toPoolConfig(
      `${BASE_URL}?connection_limit=5&pool_timeout=20&schema=public&sslmode=disable`,
    );

    expect(config.max).toBe(5);
    expect(config.connectionTimeoutMillis).toBe(20_000);
    expect(config.options).toBe("-c search_path=public");
    // Non-Prisma params survive; every Prisma-only one is gone.
    expect(config.connectionString).toContain("sslmode=disable");
    expect(config.connectionString).not.toContain("connection_limit");
    expect(config.connectionString).not.toContain("pool_timeout");
    expect(config.connectionString).not.toContain("schema");
  });

  test("ignores a non-numeric connection_limit rather than passing NaN to pg", () => {
    const config = toPoolConfig(`${BASE_URL}?connection_limit=lots`);

    expect(config.max).toBeUndefined();
    expect(config.connectionString).not.toContain("connection_limit");
  });

  test("pins a legacy sslmode=require to verify-full alongside Prisma-only params", () => {
    const config = toPoolConfig(
      `${BASE_URL}?connection_limit=5&sslmode=require`,
    );

    expect(config.connectionString).toBe(`${BASE_URL}?sslmode=verify-full`);
  });
});

/**
 * Guards the idle-connection failure mode introduced by the Prisma 7 driver
 * adapter: `pg.Pool` re-emits errors raised by idle pooled clients, and an
 * unhandled `error` event throws and kills this long-lived service. Prisma 6's
 * Rust engine handled connection loss internally, so the listener is what
 * preserves the pre-upgrade behaviour.
 */
describe("toPoolConfig SHIPWRIGHT_TASK_STORE_POOL_MAX", () => {
  const env = (v: string) => ({ SHIPWRIGHT_TASK_STORE_POOL_MAX: v });

  test("env var takes precedence over connection_limit", () => {
    expect(toPoolConfig(`${BASE_URL}?connection_limit=2`, env("10")).max).toBe(
      10,
    );
  });

  test("connection_limit alone still sets max; neither leaves pg's default", () => {
    expect(toPoolConfig(`${BASE_URL}?connection_limit=2`, {}).max).toBe(2);
    expect(toPoolConfig(BASE_URL, {}).max).toBeUndefined();
  });

  test("empty env var is treated as unset without a warning", () => {
    expect(toPoolConfig(BASE_URL, env("")).max).toBeUndefined();
  });

  test.each(["abc", "0", "-3", "2.5", "Infinity"])(
    "invalid value %p is ignored with a warning and falls back",
    (bad) => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const config = toPoolConfig(`${BASE_URL}?connection_limit=2`, env(bad));
        expect(config.max).toBe(2);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    },
  );
});

/**
 * `pg`'s default `idleTimeoutMillis` is 10s: a client idle longer than that is
 * closed, and the next checkout redials (TLS handshake included). Under bursty
 * load that redial churn can exceed Prisma's 2000ms maxWait, so the task store
 * raises the default and exposes an env override.
 */
describe("toPoolConfig SHIPWRIGHT_TASK_STORE_POOL_IDLE_TIMEOUT_MS", () => {
  const env = (v: string) => ({
    SHIPWRIGHT_TASK_STORE_POOL_IDLE_TIMEOUT_MS: v,
  });

  test("defaults idleTimeoutMillis to PG_DEFAULT_IDLE_TIMEOUT_MS (60s) when unset", () => {
    expect(PG_DEFAULT_IDLE_TIMEOUT_MS).toBe(60_000);
    expect(toPoolConfig(BASE_URL, {}).idleTimeoutMillis).toBe(60_000);
  });

  test("env var overrides the default", () => {
    expect(toPoolConfig(BASE_URL, env("120000")).idleTimeoutMillis).toBe(
      120_000,
    );
  });

  test("empty env var is treated as unset without a warning", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(toPoolConfig(BASE_URL, env("")).idleTimeoutMillis).toBe(60_000);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test.each(["abc", "0", "-3", "2.5", "Infinity"])(
    "invalid value %p is ignored with a warning and falls back to the default",
    (bad) => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const config = toPoolConfig(BASE_URL, env(bad));
        expect(config.idleTimeoutMillis).toBe(60_000);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    },
  );

  test("URL params cannot override the idle timeout", () => {
    const config = toPoolConfig(
      `${BASE_URL}?idleTimeoutMillis=1&connection_limit=3`,
      {},
    );
    expect(config.idleTimeoutMillis).toBe(60_000);
  });

  test("logs the effective idle timeout alongside the pool max", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const pool = createTaskStorePool(BASE_URL);
      await pool.end();
      expect(log).toHaveBeenCalledWith(
        "[task-store] pg pool idle timeout: 60000ms",
      );
    } finally {
      log.mockRestore();
    }
  });
});

describe("createTaskStorePool", () => {
  // Port 1 is never a Postgres: the pool is never connected, so this is inert.
  const UNUSED_URL =
    "postgresql://user:pass@127.0.0.1:1/shipwright_task_store_unit_test";

  test("registers an error listener so idle-client errors cannot crash the process", async () => {
    const pool = createTaskStorePool(UNUSED_URL);

    expect(pool.listenerCount("error")).toBeGreaterThan(0);

    await pool.end();
  });

  test("routes an idle-client error to the logger instead of throwing", async () => {
    const logged: unknown[] = [];
    const pool = createTaskStorePool(UNUSED_URL, (err) => logged.push(err));

    const idleError = new Error("Connection terminated unexpectedly");
    // `emit` returns false when nothing is listening — which is exactly the
    // unhandled-'error' case node would turn into a process-killing throw.
    expect(pool.emit("error", idleError)).toBe(true);

    expect(logged).toEqual([idleError]);

    await pool.end();
  });

  test("logs the effective max once, without the URL or credentials", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const pool = createTaskStorePool(`${BASE_URL}?connection_limit=7`);
      await pool.end();
      const lines = log.mock.calls.map((c) => String(c[0]));
      expect(lines).toEqual([
        "[task-store] pg pool max: 7",
        "[task-store] pg pool idle timeout: 60000ms",
      ]);
      expect(lines.join(" ")).not.toContain("pass");
    } finally {
      log.mockRestore();
    }
  });

  test("logs pg's default of 10 when nothing configures the pool", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const pool = createTaskStorePool(BASE_URL);
      await pool.end();
      expect(log).toHaveBeenCalledWith("[task-store] pg pool max: 10");
    } finally {
      log.mockRestore();
    }
  });

  test("still applies the toPoolConfig translation to its connection options", async () => {
    const pool = createTaskStorePool(`${BASE_URL}?connection_limit=5`);

    expect(pool.options.max).toBe(5);
    expect(pool.options.connectionTimeoutMillis).toBe(CONNECT_TIMEOUT_MS);

    await pool.end();
  });
});

describe("readPoolObservabilityConfig", () => {
  test("returns undefined overrides when unset", () => {
    expect(readPoolObservabilityConfig({})).toEqual({
      holdThresholdMs: undefined,
      monitorIntervalMs: undefined,
    });
  });

  test("parses positive numeric overrides", () => {
    expect(
      readPoolObservabilityConfig({
        SHIPWRIGHT_TASK_STORE_POOL_HOLD_THRESHOLD_MS: "500",
        SHIPWRIGHT_TASK_STORE_POOL_MONITOR_INTERVAL_MS: "10000",
      }),
    ).toEqual({ holdThresholdMs: 500, monitorIntervalMs: 10000 });
  });

  test("ignores empty, non-numeric, zero, and negative values", () => {
    for (const bad of ["", "abc", "0", "-5"]) {
      expect(
        readPoolObservabilityConfig({
          SHIPWRIGHT_TASK_STORE_POOL_HOLD_THRESHOLD_MS: bad,
          SHIPWRIGHT_TASK_STORE_POOL_MONITOR_INTERVAL_MS: bad,
        }),
      ).toEqual({ holdThresholdMs: undefined, monitorIntervalMs: undefined });
    }
  });
});
