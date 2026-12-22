import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  MetricsReader,
  TaskStoreReader,
  UpstreamError,
} from "./upstream-reader.ts";

const TOKEN = "s3cret-token-xyz";
const BASE = "https://internal.example.corp:8443/api/";

function recorder(res: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return res();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("readers", () => {
  test("GET with bearer, keeps base prefix, strips trailing slash", async () => {
    const r = recorder(() => Response.json({ ok: 1 }));
    const reader = new TaskStoreReader({
      baseUrl: BASE,
      token: TOKEN,
      fetchImpl: r.fetchImpl,
    });
    expect(await reader.get("/tasks", { status: "ready" })).toEqual({ ok: 1 });
    expect(r.calls[0]!.url).toBe(
      "https://internal.example.corp:8443/api/tasks?status=ready",
    );
    expect(r.calls[0]!.init.method).toBe("GET");
    expect(
      (r.calls[0]!.init.headers as Record<string, string>).authorization,
    ).toBe(`Bearer ${TOKEN}`);
    expect(r.calls[0]!.init.body).toBeUndefined();
  });

  test("array values repeat; undefined/null skipped", async () => {
    const r = recorder(() => Response.json([]));
    const reader = new MetricsReader({
      baseUrl: BASE,
      token: TOKEN,
      fetchImpl: r.fetchImpl,
    });
    await reader.get("metrics", {
      repo: ["a/x", "b/y"],
      org: ["o"],
      a: undefined,
      b: null,
      n: 3,
    });
    expect(r.calls[0]!.url).toBe(
      "https://internal.example.corp:8443/api/metrics?repo=a%2Fx&repo=b%2Fy&org=o&n=3",
    );
  });

  test("exposes only get", () => {
    const reader = new TaskStoreReader({ baseUrl: BASE, token: TOKEN });
    const methods = Object.getOwnPropertyNames(
      Object.getPrototypeOf(Object.getPrototypeOf(reader)),
    );
    expect(methods.filter((m) => m !== "constructor")).toEqual(["get"]);
  });
});

describe("error mapping", () => {
  function expectSafe(e: unknown, upstream: string) {
    expect(e).toBeInstanceOf(UpstreamError);
    const m = (e as Error).message;
    expect(m).toContain(upstream);
    expect(m).not.toContain(TOKEN);
    expect(m).not.toContain("internal.example.corp");
    expect(m).not.toContain("https://");
    expect(m.toLowerCase()).not.toContain("bearer");
  }

  test("non-2xx names upstream and status, hides body", async () => {
    const r = recorder(
      () =>
        new Response(`boom ${TOKEN} internal.example.corp`, { status: 503 }),
    );
    const reader = new TaskStoreReader({
      baseUrl: BASE,
      token: TOKEN,
      fetchImpl: r.fetchImpl,
    });
    const e = (await reader.get("/tasks").catch((x) => x)) as UpstreamError;
    expectSafe(e, "task-store");
    expect(e.message).toContain("503");
    expect(e.status).toBe(503);
    expect(e.message).not.toContain("boom");
  });

  test("network error message is not leaked", async () => {
    const fetchImpl = (async () => {
      throw new Error(`connect ECONNREFUSED internal.example.corp ${TOKEN}`);
    }) as unknown as typeof fetch;
    const reader = new MetricsReader({
      baseUrl: BASE,
      token: TOKEN,
      fetchImpl,
    });
    const e = (await reader.get("/m").catch((x) => x)) as UpstreamError;
    expectSafe(e, "metrics");
    expect(e.message).not.toContain("ECONNREFUSED");
  });

  describe("network failure cause", () => {
    function failing(err: unknown) {
      const logs: unknown[] = [];
      const reader = new TaskStoreReader({
        baseUrl: BASE,
        token: TOKEN,
        fetchImpl: (async () => {
          throw err;
        }) as unknown as typeof fetch,
        logFailure: (entry) => logs.push(entry),
      });
      return { logs, reader };
    }

    test("coded error: message ends with code and one log line", async () => {
      const err = Object.assign(new Error("x"), { code: "ECONNREFUSED" });
      const { logs, reader } = failing(err);
      const e = (await reader
        .get("/tasks", { q: "secret-query" })
        .catch((x) => x)) as UpstreamError;
      expect(e.message).toBe(
        "task-store upstream request failed (network error: ECONNREFUSED)",
      );
      expect(logs).toEqual([
        {
          event: "upstream_network_error",
          upstream: "task-store",
          path: "/api/tasks",
          cause: "ECONNREFUSED",
        },
      ]);
    });

    test("uses nested cause code", async () => {
      const err = new TypeError("fetch failed", {
        cause: { code: "ENOTFOUND" },
      });
      const { reader } = failing(err);
      const e = (await reader.get("/t").catch((x) => x)) as UpstreamError;
      expect(e.message).toEndWith("(network error: ENOTFOUND)");
    });

    test("no code: reports the error name", async () => {
      const { logs, reader } = failing(new TypeError("bad header"));
      const e = (await reader.get("/t").catch((x) => x)) as UpstreamError;
      expect(e.message).toEndWith("(network error: TypeError)");
      expect((logs[0] as { cause: string }).cause).toBe("TypeError");
    });

    test("never leaks token, header, query, host or raw message", async () => {
      const err = Object.assign(
        new Error(
          `connect failed https://internal.example.corp:8443/api/t?k=v Bearer ${TOKEN}`,
        ),
        { code: `bad code ${TOKEN}` },
      );
      const { logs, reader } = failing(err);
      const e = (await reader
        .get("/t", { k: "v" })
        .catch((x) => x)) as UpstreamError;
      const all = e.message + JSON.stringify(logs);
      for (const bad of [
        TOKEN,
        "Bearer",
        "internal.example",
        "k=v",
        "connect failed",
        "8443",
      ])
        expect(all).not.toContain(bad);
      expect(e.message).toEndWith("(network error: Error)");
    });
  });

  test("invalid JSON", async () => {
    const r = recorder(
      () => new Response(`not json ${TOKEN}`, { status: 200 }),
    );
    const reader = new MetricsReader({
      baseUrl: BASE,
      token: TOKEN,
      fetchImpl: r.fetchImpl,
    });
    const e = (await reader.get("/m").catch((x) => x)) as UpstreamError;
    expectSafe(e, "metrics");
    expect(e.message).toContain("invalid JSON");
  });
});

describe("timeout and concurrency", () => {
  test("a request that never answers times out without leaking URL/host/token", async () => {
    jest.useFakeTimers();
    try {
      const fetchImpl = (() =>
        new Promise(() => {})) as unknown as typeof fetch;
      const reader = new TaskStoreReader({
        baseUrl: BASE,
        token: TOKEN,
        fetchImpl,
        timeoutMs: 1000,
      });
      const p = reader.get("/tasks").catch((e: Error) => e);
      await Promise.resolve();
      await Promise.resolve();
      jest.advanceTimersByTime(1000);
      const err = (await p) as Error;
      expect(err).toBeInstanceOf(UpstreamError);
      expect(err.message).toContain("task-store");
      expect(err.message).toContain("timed out");
      expect(err.message).not.toContain("internal.example.corp");
      expect(err.message).not.toContain("https://");
      expect(err.message).not.toContain(TOKEN);
    } finally {
      jest.useRealTimers();
    }
  });

  test("limit 2: five concurrent gets never exceed 2 in flight and start in order", async () => {
    let inFlight = 0;
    let max = 0;
    const started: string[] = [];
    const resolvers: (() => void)[] = [];
    const fetchImpl = ((url: string) => {
      started.push(new URL(url).pathname);
      inFlight++;
      max = Math.max(max, inFlight);
      return new Promise<Response>((resolve) => {
        resolvers.push(() => {
          inFlight--;
          resolve(Response.json({ ok: 1 }));
        });
      });
    }) as unknown as typeof fetch;
    const reader = new TaskStoreReader({
      baseUrl: "https://h.test",
      token: TOKEN,
      fetchImpl,
      maxInFlight: 2,
    });
    const done = [0, 1, 2, 3, 4].map((i) => reader.get(`/r${i}`));
    const tick = () => new Promise((r) => setTimeout(r, 0));
    await tick();
    expect(started).toEqual(["/r0", "/r1"]);
    for (let i = 0; i < 5; i++) {
      while (resolvers.length === 0) await tick();
      resolvers.shift()!();
      await tick();
    }
    await Promise.all(done);
    expect(started).toEqual(["/r0", "/r1", "/r2", "/r3", "/r4"]);
    expect(max).toBe(2);
  });

  test("timed-out and failed requests release their slot", async () => {
    jest.useFakeTimers();
    try {
      let n = 0;
      const fetchImpl = (() => {
        n++;
        if (n === 1) return new Promise(() => {});
        if (n === 2) return Promise.reject(new Error("boom"));
        return Promise.resolve(Response.json({ ok: 1 }));
      }) as unknown as typeof fetch;
      const reader = new TaskStoreReader({
        baseUrl: "https://h.test",
        token: TOKEN,
        fetchImpl,
        maxInFlight: 1,
        timeoutMs: 500,
        logFailure: () => {},
      });
      const a = reader.get("/a").catch((e: Error) => e);
      const b = reader.get("/b").catch((e: Error) => e);
      const c = reader.get("/c");
      await Promise.resolve();
      await Promise.resolve();
      jest.advanceTimersByTime(500);
      expect(((await a) as Error).message).toContain("timed out");
      expect(((await b) as Error).message).toContain("network error");
      expect(await c).toEqual({ ok: 1 });
    } finally {
      jest.useRealTimers();
    }
  });

  test("invalid timeoutMs / maxInFlight fall back to the defaults", async () => {
    const r = recorder(() => Response.json({ ok: 1 }));
    const reader = new TaskStoreReader({
      baseUrl: "https://h.test",
      token: TOKEN,
      fetchImpl: r.fetchImpl,
      maxInFlight: 0,
      timeoutMs: -1,
    });
    expect(await reader.get("/t")).toEqual({ ok: 1 });
    expect(r.calls).toHaveLength(1);
  });
});

describe("defaults and env lookup", () => {
  const TIMEOUT_ENV = "SHIPWRIGHT_MCP_SERVER_UPSTREAM_TIMEOUT_MS";
  const MAX_ENV = "SHIPWRIGHT_MCP_SERVER_UPSTREAM_MAX_IN_FLIGHT";
  const saved = {
    [TIMEOUT_ENV]: process.env[TIMEOUT_ENV],
    [MAX_ENV]: process.env[MAX_ENV],
  };

  beforeEach(() => {
    delete process.env[TIMEOUT_ENV];
    delete process.env[MAX_ENV];
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const hang = (() => new Promise(() => {})) as unknown as typeof fetch;
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  async function expectTimeoutAt(ms: number) {
    jest.useFakeTimers();
    try {
      const reader = new TaskStoreReader({
        baseUrl: "https://h.test",
        token: TOKEN,
        fetchImpl: hang,
      });
      let settled: unknown;
      reader.get("/t").catch((e: Error) => {
        settled = e;
      });
      await flush();
      jest.advanceTimersByTime(ms - 1);
      await flush();
      expect(settled).toBeUndefined();
      jest.advanceTimersByTime(1);
      await flush();
      expect(settled).toBeInstanceOf(UpstreamError);
      expect((settled as Error).message).toContain(`timed out after ${ms} ms`);
    } finally {
      jest.useRealTimers();
    }
  }

  test("timeout comes from the env var when timeoutMs is not passed", async () => {
    process.env[TIMEOUT_ENV] = "750";
    await expectTimeoutAt(750);
  });

  test("timeout defaults to 20000 ms with no env var and no timeoutMs", async () => {
    await expectTimeoutAt(20_000);
  });

  async function startedWithFiveGets(): Promise<number> {
    let calls = 0;
    const fetchImpl = (() => {
      calls++;
      return new Promise(() => {});
    }) as unknown as typeof fetch;
    const reader = new TaskStoreReader({
      baseUrl: "https://h.test",
      token: TOKEN,
      fetchImpl,
      timeoutMs: 60_000,
    });
    jest.useFakeTimers();
    try {
      for (let i = 0; i < 5; i++) reader.get(`/r${i}`).catch(() => {});
      await flush();
      return calls;
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  }

  test("max in flight defaults to 3 with no env var and no maxInFlight", async () => {
    expect(await startedWithFiveGets()).toBe(3);
  });

  test("max in flight comes from the env var when maxInFlight is not passed", async () => {
    process.env[MAX_ENV] = "1";
    expect(await startedWithFiveGets()).toBe(1);
  });
});
