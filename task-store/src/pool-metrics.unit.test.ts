import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import { routeContextMiddleware } from "@app-vitals/agent-lib/pool-observability";
import { type Context, Hono } from "hono";
import { matchedRoutes } from "hono/route";
import { enablePoolMetrics, type PoolMetricsClient } from "./pool-metrics.ts";

function fakeSentry() {
  const dists: { name: string; value: number; attributes?: unknown }[] = [];
  const counts: Record<string, number> = {};
  const gauges: { name: string; value: number }[] = [];
  const client: PoolMetricsClient = {
    metrics: {
      distribution: (name, value, o) =>
        dists.push({ name, value, attributes: o?.attributes }),
      count: (name, v = 1) => {
        counts[name] = (counts[name] ?? 0) + v;
      },
      gauge: (name, value) => {
        gauges.push({ name, value });
      },
    },
  };
  return { client, dists, counts, gauges };
}

function fakePool(opts: { dial?: boolean; fail?: boolean } = {}) {
  const ee = new EventEmitter();
  const pool = Object.assign(ee, {
    // biome-ignore lint/suspicious/noExplicitAny: test fake
    connect: ((...a: any[]) => {
      const cb = a[0];
      if (typeof cb === "function") {
        if (opts.dial) ee.emit("connect");
        const client = { release() {} };
        if (opts.fail) cb(new Error("timeout"), undefined, () => {});
        else cb(undefined, client, () => {});
        return undefined;
      }
      return (async () => {
        if (opts.dial) ee.emit("connect");
        if (opts.fail) throw new Error("timeout");
        return { release() {} };
      })();
    }) as (...a: unknown[]) => unknown,
  });
  return pool as typeof pool & { off: EventEmitter["off"] };
}

describe("enablePoolMetrics", () => {
  it("times callback-style connect (Pool.query path) once, before the callback", () => {
    const { client, dists } = fakeSentry();
    const pool = fakePool({ dial: true });
    let t = 0;
    enablePoolMetrics(pool, client, () => (t += 5));
    const seen: unknown[] = [];
    pool.connect(function (this: unknown, err: unknown) {
      seen.push(err, dists.length);
    });
    expect(seen).toEqual([undefined, 1]);
    expect(dists).toHaveLength(1);
    expect(dists[0]?.value).toBe(5);
    expect(dists[0]?.attributes).toMatchObject({ new_connection: true });
  });

  it("records callback-style connect errors and still invokes the callback", () => {
    const { client, dists } = fakeSentry();
    const pool = fakePool({ fail: true });
    enablePoolMetrics(pool, client);
    let got: unknown;
    pool.connect((err: unknown) => {
      got = err;
    });
    expect((got as Error).message).toBe("timeout");
    expect(dists).toHaveLength(1);
  });

  it("times acquires and flags new connections", async () => {
    const { client, dists } = fakeSentry();
    const pool = fakePool({ dial: true });
    let t = 0;
    enablePoolMetrics(pool, client, () => (t += 5));
    await pool.connect();
    expect(dists).toHaveLength(1);
    expect(dists[0]?.name).toBe("pg_acquire_ms");
    expect(dists[0]?.value).toBe(5);
    expect(dists[0]?.attributes).toEqual({
      route: "unknown",
      new_connection: true,
    });
  });

  it("flags reused connections and tags the route", async () => {
    const { client, dists } = fakeSentry();
    const pool = fakePool();
    enablePoolMetrics(pool, client);
    const app = new Hono();
    app.use(
      "*",
      routeContextMiddleware((c) => matchedRoutes(c as unknown as Context)),
    );
    app.get("/x/:id", async (c) => {
      await pool.connect();
      return c.text("ok");
    });
    await app.request("/x/1");
    expect(dists[0]?.attributes).toEqual({
      route: "GET /x/:id",
      new_connection: false,
    });
  });

  it("records latency even when the acquire fails", async () => {
    const { client, dists } = fakeSentry();
    const pool = fakePool({ fail: true });
    enablePoolMetrics(pool, client);
    await expect(pool.connect()).rejects.toThrow("timeout");
    expect(dists).toHaveLength(1);
  });

  it("counts connect/remove events and exposes stats", async () => {
    const { client, counts } = fakeSentry();
    const pool = fakePool();
    const m = enablePoolMetrics(pool, client, () => 0);
    pool.emit("connect");
    pool.emit("connect");
    pool.emit("remove");
    expect(counts).toEqual({ pg_pool_connect: 2, pg_pool_remove: 1 });
    expect(m.stats().removeCount).toBe(1);
    await pool.connect();
    expect(m.stats().lastAcquireMs).toBe(0);
  });

  it("stop restores connect and detaches listeners", () => {
    const { client, counts } = fakeSentry();
    const pool = fakePool();
    const original = pool.connect;
    const m = enablePoolMetrics(pool, client);
    expect(pool.connect).not.toBe(original);
    m.stop();
    expect(pool.connect).toBe(original);
    pool.emit("remove");
    expect(counts).toEqual({});
  });

  it("is a no-op without a sentry client", () => {
    const pool = fakePool();
    const original = pool.connect;
    for (const c of [undefined, {} as PoolMetricsClient]) {
      const m = enablePoolMetrics(pool, c);
      expect(pool.connect).toBe(original);
      expect(pool.listenerCount("connect")).toBe(0);
      expect(m.stats()).toEqual({ lastAcquireMs: null, removeCount: 0 });
      m.stop();
    }
  });
});

describe("pool sampler and slow-acquire warnings", () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function samplerPool() {
    return Object.assign(fakePool(), {
      totalCount: 4,
      idleCount: 1,
      waitingCount: 2,
    });
  }

  it("emits gauges per interval and stop halts them", () => {
    jest.useFakeTimers();
    const { client, gauges } = fakeSentry();
    const pool = samplerPool();
    const m = enablePoolMetrics(pool, client, undefined, { env: {} });
    jest.advanceTimersByTime(14_999);
    expect(gauges).toHaveLength(0);
    jest.advanceTimersByTime(1);
    expect(gauges).toEqual([
      { name: "pg_pool_total", value: 4 },
      { name: "pg_pool_idle", value: 1 },
      { name: "pg_pool_waiting", value: 2 },
    ]);
    pool.waitingCount = 0;
    jest.advanceTimersByTime(15_000);
    expect(gauges).toHaveLength(6);
    expect(gauges[5]).toEqual({ name: "pg_pool_waiting", value: 0 });
    m.stop();
    jest.advanceTimersByTime(60_000);
    expect(gauges).toHaveLength(6);
  });

  it("warns once for a slow acquire with route and snapshot", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { client } = fakeSentry();
    const pool = samplerPool();
    let t = 0;
    const m = enablePoolMetrics(pool, client, () => (t += 1500), { env: {} });
    const app = new Hono();
    app.use(
      "*",
      routeContextMiddleware((c) => matchedRoutes(c as unknown as Context)),
    );
    app.get("/slow/:id", async (c) => {
      await pool.connect();
      return c.text("ok");
    });
    await app.request("/slow/1");
    expect(warn).toHaveBeenCalledTimes(1);
    const rec = JSON.parse(warn.mock.calls[0]?.[0] as string);
    expect(rec.route).toBe("GET /slow/:id");
    expect(rec.acquireMs).toBe(1500);
    expect(rec.pool).toEqual({ total: 4, idle: 1, waiting: 2 });
    m.stop();
  });

  it("attributes a queued acquire to the waiting route, not the releasing one", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { client, dists } = fakeSentry();
    // Mimics pg-pool when full: connect(cb) queues, and a later release from
    // another request fires the callback inside that request's async context.
    const queue: ((...a: unknown[]) => unknown)[] = [];
    const pool = Object.assign(new EventEmitter(), {
      connect: ((cb: (...a: unknown[]) => unknown) => {
        queue.push(cb);
      }) as (...a: unknown[]) => unknown,
    });
    let t = 0;
    const m = enablePoolMetrics(pool, client, () => (t += 1500), { env: {} });
    const app = new Hono();
    app.use(
      "*",
      routeContextMiddleware((c) => matchedRoutes(c as unknown as Context)),
    );
    app.get("/waiter/:id", async (c) => {
      await new Promise((resolve) => pool.connect(() => resolve(undefined)));
      return c.text("ok");
    });
    app.post("/releaser/:id", (c) => {
      queue.shift()?.(undefined, { release() {} }, () => {});
      return c.text("ok");
    });
    const waiting = app.request("/waiter/1");
    while (queue.length === 0) await new Promise((r) => setTimeout(r, 0));
    await app.request("/releaser/1", { method: "POST" });
    await waiting;
    expect(dists).toHaveLength(1);
    expect(dists[0]?.attributes).toMatchObject({ route: "GET /waiter/:id" });
    expect(warn).toHaveBeenCalledTimes(1);
    const rec = JSON.parse(warn.mock.calls[0]?.[0] as string);
    expect(rec.route).toBe("GET /waiter/:id");
    m.stop();
  });

  it("warns for slow failed acquires and not for fast ones", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { client } = fakeSentry();
    const failing = fakePool({ fail: true });
    let t = 0;
    const m1 = enablePoolMetrics(failing, client, () => (t += 2000), {
      env: {},
    });
    await expect(failing.connect()).rejects.toThrow("timeout");
    expect(warn).toHaveBeenCalledTimes(1);
    m1.stop();

    warn.mockClear();
    const fast = fakePool();
    const m2 = enablePoolMetrics(fast, client, () => (t += 1000), { env: {} });
    await fast.connect(); // exactly at threshold: not slower
    expect(warn).not.toHaveBeenCalled();
    m2.stop();
  });

  it("honors env overrides and ignores invalid values", async () => {
    jest.useFakeTimers();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const { client, gauges } = fakeSentry();
    const pool = samplerPool();
    let t = 0;
    const m = enablePoolMetrics(pool, client, () => (t += 300), {
      env: {
        SHIPWRIGHT_TASK_STORE_POOL_SAMPLE_INTERVAL_MS: "1000",
        SHIPWRIGHT_TASK_STORE_POOL_SLOW_ACQUIRE_MS: "200",
      },
    });
    jest.advanceTimersByTime(1000);
    expect(gauges).toHaveLength(3);
    await pool.connect();
    expect(warn).toHaveBeenCalledTimes(1);
    m.stop();

    for (const bad of ["abc", "0", "-5", "Infinity", ""]) {
      warn.mockClear();
      gauges.length = 0;
      const p = samplerPool();
      const mm = enablePoolMetrics(p, client, () => (t += 1500), {
        env: {
          SHIPWRIGHT_TASK_STORE_POOL_SAMPLE_INTERVAL_MS: bad,
          SHIPWRIGHT_TASK_STORE_POOL_SLOW_ACQUIRE_MS: bad,
        },
      });
      jest.advanceTimersByTime(14_999);
      expect(gauges).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(gauges).toHaveLength(3);
      await p.connect();
      expect(warn).toHaveBeenCalledTimes(1); // default 1000ms threshold
      mm.stop();
    }
  });

  it("starts no timer and does not wrap on the no-op path", () => {
    jest.useFakeTimers();
    const pool = samplerPool();
    const original = pool.connect;
    enablePoolMetrics(pool, undefined, undefined, { env: {} });
    expect(pool.connect).toBe(original);
    expect(jest.getTimerCount()).toBe(0);
  });
});
