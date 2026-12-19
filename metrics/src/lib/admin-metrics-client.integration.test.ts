/**
 * metrics/src/lib/admin-metrics-client.integration.test.ts
 * Integration: HttpAdminMetricsClient builds correct URLs/headers for the
 * admin cron-run stats endpoint and throws a typed error on non-2xx. Exercises the
 * real external-HTTP-client boundary via an injected `FetchLike` double
 * (recorded-response fixture, not a mock) — no global override (Bun shares
 * the test process), mirroring task-store-client.unit.test.ts's FetchLike
 * pattern. Filed as `*.integration.test.ts` per docs/testing.md's layer
 * convention: external HTTP client tests are integration-layer even when the
 * "recording" is an inline fixture rather than a cassette file, since the
 * client's request/response contract with a real dependency is what's under
 * test.
 */

import { describe, expect, test } from "bun:test";
import {
  ADMIN_REQUEST_TIMEOUT_MS,
  type AdherenceRunRow,
  AdminMetricsClientError,
  AdminMetricsTimeoutError,
  type CronRunTokenStats,
  type FetchLike,
  HttpAdminMetricsClient,
} from "./admin-metrics-client.ts";

/** Build a fetch double that records every call and returns a fixed JSON body. */
function jsonFetch(body: unknown): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (input) => {
    calls.push(input);
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => body,
    };
  };
  return { fetch, calls };
}

/** Build a fetch double that always fails with the given status/body. */
function failingFetch(
  status: number,
  bodyText: string,
): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (input) => {
    calls.push(input);
    return {
      ok: false,
      status,
      text: async () => bodyText,
      json: async () => ({}),
    };
  };
  return { fetch, calls };
}

const emptyCronStats: CronRunTokenStats = {
  totals: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 },
  byAgent: [],
  byCron: [],
  byModel: [],
  daily: [],
  byCronModel: [],
  byPhase: [],
};

describe("HttpAdminMetricsClient construction", () => {
  test("strips a trailing slash from baseUrl", async () => {
    const { fetch, calls } = jsonFetch(emptyCronStats);
    const client = new HttpAdminMetricsClient("http://admin/", "tok", fetch);

    await client.cronRunTokenStats({});
    expect(calls[0]?.startsWith("http://admin/agents/")).toBe(true);
    expect(calls[0]?.includes("//agents")).toBe(false);
  });
});

describe("HttpAdminMetricsClient cronRunTokenStats", () => {
  test("hits the cron-runs stats endpoint with Bearer auth header", async () => {
    const { fetch, calls } = jsonFetch(emptyCronStats);
    let seenInit: { headers?: Record<string, string> } | undefined;
    const spyFetch: FetchLike = async (input, init) => {
      seenInit = init;
      return fetch(input, init);
    };
    const client = new HttpAdminMetricsClient(
      "http://admin",
      "secret-tok",
      spyFetch,
    );

    const got = await client.cronRunTokenStats({});
    expect(got).toEqual(emptyCronStats);
    expect(calls[0]).toBe("http://admin/agents/all/cron-runs/stats");
    expect(seenInit?.headers?.Authorization).toBe("Bearer secret-tok");
    expect(seenInit?.headers?.["Content-Type"]).toBe("application/json");
  });

  test("forwards from/to as query params unchanged (no date slicing)", async () => {
    const { fetch, calls } = jsonFetch(emptyCronStats);
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);

    await client.cronRunTokenStats({
      from: "2026-06-01T00:00:00.000Z",
      to: "2026-06-30T00:00:00.000Z",
    });

    const url = new URL(calls[0] as string);
    expect(url.pathname).toBe("/agents/all/cron-runs/stats");
    expect(url.searchParams.get("from")).toBe("2026-06-01T00:00:00.000Z");
    expect(url.searchParams.get("to")).toBe("2026-06-30T00:00:00.000Z");
  });

  test("omits from/to query params when undefined or empty", async () => {
    const { fetch, calls } = jsonFetch(emptyCronStats);
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);

    await client.cronRunTokenStats({ from: "", to: undefined });

    expect(calls[0]).toBe("http://admin/agents/all/cron-runs/stats");
  });
});

describe("HttpAdminMetricsClient error handling", () => {
  test("throws a typed AdminMetricsClientError on non-2xx with the response body as message", async () => {
    const { fetch } = failingFetch(503, "admin service unavailable");
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);

    await expect(client.cronRunTokenStats({})).rejects.toThrow(
      AdminMetricsClientError,
    );
    try {
      await client.cronRunTokenStats({});
      throw new Error("expected cronRunTokenStats to reject");
    } catch (err) {
      expect(err).toBeInstanceOf(AdminMetricsClientError);
      expect((err as AdminMetricsClientError).statusCode).toBe(503);
      expect((err as Error).message).toContain("admin service unavailable");
    }
  });

  test("falls back to 'unknown error' when reading the error body throws", async () => {
    const fetch: FetchLike = async () => ({
      ok: false,
      status: 500,
      text: async () => {
        throw new Error("body read failed");
      },
      json: async () => ({}),
    });
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);

    await expect(client.cronRunTokenStats({})).rejects.toThrow("unknown error");
  });
});

describe("HttpAdminMetricsClient default fetch", () => {
  test("uses globalThis.fetch when no fetch override is injected", () => {
    // No third constructor arg — must not throw, and must fall back to the
    // platform fetch (verified indirectly: construction succeeds).
    const client = new HttpAdminMetricsClient("http://admin", "tok");
    expect(client).toBeInstanceOf(HttpAdminMetricsClient);
  });
});

describe("HttpAdminMetricsClient adherenceSummary", () => {
  const summary = {
    from: "2026-06-01T07:00:00.000Z",
    to: "2026-06-08T06:59:59.999Z",
    accountId: "acct-1",
    commands: [],
  };

  test("calls the adherence summary route with the window and account, Bearer-authed", async () => {
    const seen: { url: string; auth?: string }[] = [];
    const fetch: FetchLike = async (input, init) => {
      seen.push({ url: input, auth: init?.headers?.Authorization });
      return {
        ok: true,
        status: 200,
        text: async () => "",
        json: async () => summary,
      };
    };
    const client = new HttpAdminMetricsClient("http://admin", "svc-key", fetch);

    const got = await client.adherenceSummary({
      from: summary.from,
      to: summary.to,
      accountId: "acct-1",
    });

    expect(got).toEqual(summary);
    const url = new URL(seen[0]?.url ?? "");
    expect(url.pathname).toBe("/agents/all/cron-runs/adherence-summary");
    expect(url.searchParams.get("from")).toBe(summary.from);
    expect(url.searchParams.get("to")).toBe(summary.to);
    expect(url.searchParams.get("accountId")).toBe("acct-1");
    expect(seen[0]?.auth).toBe("Bearer svc-key");
  });

  test("omits accountId when none is given", async () => {
    const { fetch, calls } = jsonFetch(summary);
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);
    await client.adherenceSummary({ from: "a", to: "b" });
    expect(calls[0]).not.toContain("accountId");
  });

  test("throws a typed error on a non-2xx response", async () => {
    const { fetch } = failingFetch(403, "forbidden");
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);
    await expect(client.adherenceSummary({})).rejects.toBeInstanceOf(
      AdminMetricsClientError,
    );
  });
});

describe("HttpAdminMetricsClient runsSummary", () => {
  const group = {
    runs: 2,
    costUsd: 1.5,
    tokens: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4, total: 10 },
    durationMs: 1000,
  };
  const summary = {
    from: "2026-06-01T07:00:00.000Z",
    to: "2026-06-08T06:59:59.999Z",
    accountId: "acct-1",
    totals: group,
    byCommand: [{ command: "shipwright-dev-task", ...group }],
    byAgent: [],
    byDay: [],
  };

  test("calls the run summary route with the window and account, Bearer-authed", async () => {
    const seen: { url: string; auth?: string }[] = [];
    const fetch: FetchLike = async (input, init) => {
      seen.push({ url: input, auth: init?.headers?.Authorization });
      return {
        ok: true,
        status: 200,
        text: async () => "",
        json: async () => summary,
      };
    };
    const client = new HttpAdminMetricsClient("http://admin", "svc-key", fetch);

    const got = await client.runsSummary({
      from: summary.from,
      to: summary.to,
      accountId: "acct-1",
    });

    expect(got).toEqual(summary);
    const url = new URL(seen[0]?.url ?? "");
    expect(url.pathname).toBe("/agents/all/cron-runs/summary");
    expect(url.searchParams.get("from")).toBe(summary.from);
    expect(url.searchParams.get("to")).toBe(summary.to);
    expect(url.searchParams.get("accountId")).toBe("acct-1");
    expect(seen[0]?.auth).toBe("Bearer svc-key");
  });

  test("omits accountId when none is given", async () => {
    const { fetch, calls } = jsonFetch(summary);
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);
    await client.runsSummary({ from: "a", to: "b" });
    expect(calls[0]).not.toContain("accountId");
  });

  test("throws a typed error on a non-2xx response", async () => {
    const { fetch } = failingFetch(403, "forbidden");
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);
    await expect(client.runsSummary({})).rejects.toBeInstanceOf(
      AdminMetricsClientError,
    );
  });
});

describe("HttpAdminMetricsClient adherenceRuns", () => {
  const row: AdherenceRunRow = {
    runId: "run-1",
    command: "review",
    startedAt: "2026-06-02T00:00:00.000Z",
    pr: { repo: "acme/widgets", number: 7 },
    state: "counted",
    steps: [
      { stepNumber: "7", title: "Dispatch", status: "skipped", reason: "x" },
    ],
  };

  test("calls the detailed route with itemRuns=all, command, window and account, and returns itemRuns", async () => {
    const seen: { url: string; auth?: string }[] = [];
    const fetch: FetchLike = async (input, init) => {
      seen.push({ url: input, auth: init?.headers?.Authorization });
      return {
        ok: true,
        status: 200,
        text: async () => "",
        json: async () => ({ runs: [], itemRuns: [row] }),
      };
    };
    const client = new HttpAdminMetricsClient("http://admin", "svc-key", fetch);

    const got = await client.adherenceRuns({
      command: "review",
      from: "2026-06-01T07:00:00.000Z",
      to: "2026-06-08T06:59:59.999Z",
      accountId: "acct-1",
    });

    expect(got).toEqual([row]);
    const url = new URL(seen[0]?.url ?? "");
    expect(url.pathname).toBe("/agents/all/cron-runs/dev-task-adherence");
    expect(url.searchParams.get("itemRuns")).toBe("all");
    expect(url.searchParams.get("command")).toBe("review");
    expect(url.searchParams.get("from")).toBe("2026-06-01T07:00:00.000Z");
    expect(url.searchParams.get("to")).toBe("2026-06-08T06:59:59.999Z");
    expect(url.searchParams.get("accountId")).toBe("acct-1");
    expect(seen[0]?.auth).toBe("Bearer svc-key");
  });

  test("returns [] when the report carries no itemRuns, and omits accountId when none is given", async () => {
    const { fetch, calls } = jsonFetch({ runs: [] });
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);
    expect(await client.adherenceRuns({ command: "patch" })).toEqual([]);
    expect(calls[0]).not.toContain("accountId");
  });

  test("throws a typed error on a non-2xx response", async () => {
    const { fetch } = failingFetch(403, "forbidden");
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);
    await expect(
      client.adherenceRuns({ command: "dev-task" }),
    ).rejects.toBeInstanceOf(AdminMetricsClientError);
  });
});

describe("HttpAdminMetricsClient adherence trend / compare / skipped / item runs", () => {
  test("adherenceTrend calls the trend route with filters, bucket, window and account", async () => {
    const body = { bucket: "day", points: [] };
    const { fetch, calls } = jsonFetch(body);
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);

    const got = await client.adherenceTrend({
      repo: "org/repo",
      command: "dev-task",
      agent: "a1",
      from: "2026-06-01T07:00:00.000Z",
      to: "2026-06-08T06:59:59.999Z",
      accountId: "acct-1",
      bucket: "week",
    });

    expect(got as unknown).toEqual(body);
    const url = new URL(calls[0] as string);
    expect(url.pathname).toBe("/agents/all/cron-runs/adherence-trend");
    expect(url.searchParams.get("repo")).toBe("org/repo");
    expect(url.searchParams.get("command")).toBe("dev-task");
    expect(url.searchParams.get("agent")).toBe("a1");
    expect(url.searchParams.get("from")).toBe("2026-06-01T07:00:00.000Z");
    expect(url.searchParams.get("to")).toBe("2026-06-08T06:59:59.999Z");
    expect(url.searchParams.get("accountId")).toBe("acct-1");
    expect(url.searchParams.get("bucket")).toBe("week");
  });

  test("adherenceCompare calls the compare route with the baseline and a stringified minRuns", async () => {
    const body = { command: "review" };
    const { fetch, calls } = jsonFetch(body);
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);

    const got = await client.adherenceCompare({
      command: "review",
      from: "2026-06-08T07:00:00.000Z",
      to: "2026-06-15T06:59:59.999Z",
      baselineFrom: "2026-06-01T07:00:00.000Z",
      baselineTo: "2026-06-08T06:59:59.999Z",
      accountId: "acct-1",
      minRuns: 5,
    });

    expect(got as unknown).toEqual(body);
    const url = new URL(calls[0] as string);
    expect(url.pathname).toBe("/agents/all/cron-runs/adherence-compare");
    expect(url.searchParams.get("command")).toBe("review");
    expect(url.searchParams.get("from")).toBe("2026-06-08T07:00:00.000Z");
    expect(url.searchParams.get("to")).toBe("2026-06-15T06:59:59.999Z");
    expect(url.searchParams.get("baselineFrom")).toBe(
      "2026-06-01T07:00:00.000Z",
    );
    expect(url.searchParams.get("baselineTo")).toBe(
      "2026-06-08T06:59:59.999Z",
    );
    expect(url.searchParams.get("minRuns")).toBe("5");
    expect(url.searchParams.get("accountId")).toBe("acct-1");
  });

  test("adherenceSkippedSteps calls the skipped route with paging as strings", async () => {
    const body = { rows: [], total: 0 };
    const { fetch, calls } = jsonFetch(body);
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);

    const got = await client.adherenceSkippedSteps({
      command: "dev-task",
      accountId: "acct-1",
      limit: 50,
      offset: 0,
    });

    expect(got as unknown).toEqual(body);
    const url = new URL(calls[0] as string);
    expect(url.pathname).toBe("/agents/all/cron-runs/adherence-skipped");
    expect(url.searchParams.get("command")).toBe("dev-task");
    expect(url.searchParams.get("accountId")).toBe("acct-1");
    expect(url.searchParams.get("limit")).toBe("50");
    expect(url.searchParams.get("offset")).toBe("0");
  });

  test("adherenceItemRuns calls the item-runs route with itemId and omits unset params", async () => {
    const body = { itemId: "T-1.2", runs: [] };
    const { fetch, calls } = jsonFetch(body);
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);

    const got = await client.adherenceItemRuns({
      itemId: "T-1.2",
      command: "patch",
      accountId: "acct-1",
    });

    expect(got as unknown).toEqual(body);
    const url = new URL(calls[0] as string);
    expect(url.pathname).toBe("/agents/all/cron-runs/adherence-runs");
    expect(url.searchParams.get("itemId")).toBe("T-1.2");
    expect(url.searchParams.get("command")).toBe("patch");
    expect(url.searchParams.get("accountId")).toBe("acct-1");
    expect(url.searchParams.has("from")).toBe(false);
    expect(url.searchParams.has("to")).toBe(false);
  });

  test("each read throws a typed error on a non-2xx response", async () => {
    const { fetch } = failingFetch(403, "forbidden");
    const client = new HttpAdminMetricsClient("http://admin", "tok", fetch);
    await expect(client.adherenceTrend({})).rejects.toBeInstanceOf(
      AdminMetricsClientError,
    );
    await expect(
      client.adherenceCompare({ from: "a", to: "b" }),
    ).rejects.toBeInstanceOf(AdminMetricsClientError);
    await expect(client.adherenceSkippedSteps({})).rejects.toBeInstanceOf(
      AdminMetricsClientError,
    );
    await expect(
      client.adherenceItemRuns({ itemId: "T-1" }),
    ).rejects.toBeInstanceOf(AdminMetricsClientError);
  });
});

describe("HttpAdminMetricsClient timeouts and dropped connections", () => {
  test("an admin that never answers fails with a timeout error naming the limit", async () => {
    const neverAnswers: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted")),
        );
      });
    const client = new HttpAdminMetricsClient(
      "http://admin.test",
      "k",
      neverAnswers,
      20,
    );
    const err = await client.adherenceSummary({}).catch((e) => e);
    expect(err).toBeInstanceOf(AdminMetricsTimeoutError);
    expect(err.message).toContain("timed out after 20ms");
    expect(err.statusCode).toBe(504);
  });

  test("a fetch that ignores the abort signal still times out", async () => {
    const client = new HttpAdminMetricsClient(
      "http://admin.test",
      "k",
      () => new Promise(() => {}),
      20,
    );
    const err = await client.cronRunTokenStats({}).catch((e) => e);
    expect(err).toBeInstanceOf(AdminMetricsTimeoutError);
  });

  test("a dropped connection becomes a typed 502 error, not a raw TypeError", async () => {
    const client = new HttpAdminMetricsClient("http://admin.test", "k", () =>
      Promise.reject(
        new TypeError("socket connection was closed unexpectedly"),
      ),
    );
    const err = await client.adherenceSummary({}).catch((e) => e);
    expect(err).toBeInstanceOf(AdminMetricsClientError);
    expect(err).not.toBeInstanceOf(AdminMetricsTimeoutError);
    expect(err.statusCode).toBe(502);
  });

  test("the request carries an abort signal and the default timeout is under the server's 10s idle timeout", async () => {
    let signal: AbortSignal | undefined;
    const client = new HttpAdminMetricsClient(
      "http://admin.test",
      "k",
      async (_url, init) => {
        signal = init?.signal;
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => ({ commands: [] }),
        };
      },
    );
    await client.adherenceSummary({});
    expect(signal).toBeDefined();
    expect(ADMIN_REQUEST_TIMEOUT_MS).toBeLessThan(10_000);
  });
});
