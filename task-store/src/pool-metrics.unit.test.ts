import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import { routeContextMiddleware } from "@app-vitals/agent-lib/pool-observability";
import { type Context, Hono } from "hono";
import { matchedRoutes } from "hono/route";
import pg from "pg";
import {
  enablePoolMetrics,
  type PoolMetricsClient,
  trackCallbackConnectionHold,
} from "./pool-metrics.ts";
import { enablePoolObservability } from "./prisma-client.ts";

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

// ─── Connection holds (real pg.Pool over an in-memory client) ───────────────

/** Stands in for pg.Client so the real pool runs with no I/O. */
class FakeClient extends EventEmitter {
  _queryable = true;
  _ending = false;
  connect(cb: (err?: Error) => void) {
    process.nextTick(cb);
  }
  query(
    _text: unknown,
    _values: unknown,
    cb: (err: Error | undefined, res: unknown) => void,
  ) {
    process.nextTick(() => cb(undefined, { rows: [] }));
  }
  end(cb?: () => void) {
    cb?.();
  }
}

function realPool(max = 1) {
  return new pg.Pool({
    max,
    Client: FakeClient as unknown as typeof pg.Client,
  });
}

/** Clock that advances `step` ms on every read. */
function steppingClock(step: number) {
  let t = 0;
  return () => (t += step);
}

async function inRoute(path: string, fn: () => Promise<unknown>) {
  const app = new Hono();
  app.use(
    "*",
    routeContextMiddleware((c) => matchedRoutes(c as unknown as Context)),
  );
  app.get(path, async (c) => {
    await fn();
    return c.text("ok");
  });
  await app.request(path);
}

describe("trackCallbackConnectionHold", () => {
  it("logs a long hold once for Pool.query, with the route and pool stats", async () => {
    const pool = realPool();
    const logs: [string, Record<string, unknown> | undefined][] = [];
    trackCallbackConnectionHold(pool, {
      thresholdMs: 100,
      log: (m, d) => logs.push([m, d]),
      now: steppingClock(500),
    });
    await inRoute("/things", () => pool.query("select 1"));

    expect(logs).toHaveLength(1);
    expect(logs[0]?.[0]).toBe("pg connection held past threshold");
    expect(logs[0]?.[1]).toMatchObject({
      route: "GET /things",
      heldMs: 500,
      pool: { max: 1 },
    });
    await pool.end();
  });

  it("stays quiet at or under the threshold", async () => {
    const pool = realPool();
    const logs: unknown[] = [];
    trackCallbackConnectionHold(pool, {
      thresholdMs: 500,
      log: (m) => logs.push(m),
      now: steppingClock(500),
    });
    await pool.query("select 1");
    expect(logs).toEqual([]);
    await pool.end();
  });

  it("tracks release via the callback's done argument", async () => {
    const pool = realPool();
    const logs: unknown[] = [];
    trackCallbackConnectionHold(pool, {
      thresholdMs: 1,
      log: (m) => logs.push(m),
      now: steppingClock(10),
    });
    await new Promise<void>((resolve) => {
      pool.connect((_err, _client, done) => {
        done();
        resolve();
      });
    });
    expect(logs).toHaveLength(1);
    expect(pool.idleCount).toBe(1);
    await pool.end();
  });

  it("names the queued caller's route, not the releaser's", async () => {
    const pool = realPool(1);
    const logs: Record<string, unknown>[] = [];
    trackCallbackConnectionHold(pool, {
      thresholdMs: 1,
      log: (_m, d) => logs.push(d ?? {}),
      now: steppingClock(10),
    });
    const holder = await pool.connect();
    let queued: Promise<unknown> = Promise.resolve();
    await inRoute("/waiter", async () => {
      queued = pool.query("select 1");
    });
    await inRoute("/releaser", async () => holder.release());
    await queued;
    expect(logs.map((d) => d.route)).toEqual(["GET /waiter"]);
    await pool.end();
  });

  it("passes connect errors to the callback untouched", () => {
    const boom = new Error("boom");
    const pool = {
      totalCount: 0,
      idleCount: 0,
      waitingCount: 0,
      connect: (cb: (err: Error) => void) => cb(boom),
    };
    trackCallbackConnectionHold(pool);
    let got: unknown;
    pool.connect((err) => {
      got = err;
    });
    expect(got).toBe(boom);
  });
});

describe("enablePoolObservability + enablePoolMetrics composition", () => {
  async function holds(env: {
    sentry?: PoolMetricsClient;
    run: (pool: pg.Pool) => Promise<unknown>;
  }) {
    const pool = realPool();
    const original = pool.connect;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Same wrap and stop order as main.ts.
      const stopObservability = enablePoolObservability(pool, {
        holdThresholdMs: 1,
      });
      const metrics = enablePoolMetrics(pool, env.sentry);
      await env.run(pool);
      const count = warn.mock.calls.filter(
        (c) => c[0] === "pg connection held past threshold",
      ).length;
      metrics.stop();
      stopObservability();
      return { count, restored: pool.connect === original };
    } finally {
      warn.mockRestore();
      await pool.end();
    }
  }
  const slowRelease = () => new Promise((r) => setTimeout(r, 10));
  const callbackStyle = (pool: pg.Pool) =>
    new Promise<void>((resolve) => {
      pool.connect(async (_err, client) => {
        await slowRelease();
        client?.release();
        resolve();
      });
    });
  const promiseStyle = async (pool: pg.Pool) => {
    const client = await pool.connect();
    await slowRelease();
    client.release();
  };

  for (const [name, sentry] of [
    ["without Sentry", undefined],
    ["with Sentry", fakeSentry().client],
  ] as const) {
    for (const [style, run] of [
      ["callback", callbackStyle],
      ["promise", promiseStyle],
    ] as const) {
      it(`logs a ${style}-style hold exactly once ${name}, and restores connect`, async () => {
        expect(await holds({ sentry, run })).toEqual({
          count: 1,
          restored: true,
        });
      });
    }
  }
});
