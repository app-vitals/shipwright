import { describe, expect, test } from "bun:test";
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
      for (const bad of [TOKEN, "Bearer", "internal.example", "k=v", "connect failed", "8443"])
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
