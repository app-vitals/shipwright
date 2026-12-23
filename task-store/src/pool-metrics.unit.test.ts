import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { routeContextMiddleware } from "@app-vitals/agent-lib/pool-observability";
import { Hono } from "hono";
import { enablePoolMetrics, type PoolMetricsClient } from "./pool-metrics.ts";

function fakeSentry() {
  const dists: { name: string; value: number; attributes?: unknown }[] = [];
  const counts: Record<string, number> = {};
  const client: PoolMetricsClient = {
    metrics: {
      distribution: (name, value, o) =>
        dists.push({ name, value, attributes: o?.attributes }),
      count: (name, v = 1) => {
        counts[name] = (counts[name] ?? 0) + v;
      },
    },
  };
  return { client, dists, counts };
}

function fakePool(opts: { dial?: boolean; fail?: boolean } = {}) {
  const ee = new EventEmitter();
  const pool = Object.assign(ee, {
    // biome-ignore lint/suspicious/noExplicitAny: test fake
    connect: (async (..._a: any[]) => {
      if (opts.dial) ee.emit("connect");
      if (opts.fail) throw new Error("timeout");
      return { release() {} };
    }) as (...a: unknown[]) => unknown,
  });
  return pool as typeof pool & { off: EventEmitter["off"] };
}

describe("enablePoolMetrics", () => {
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
    app.use("*", routeContextMiddleware());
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
