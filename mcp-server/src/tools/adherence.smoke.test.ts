import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import {
  adherenceExplainTool,
  adherenceRunTool,
  adherenceSkippedTool,
  adherenceTrendTool,
} from "./adherence-tools.ts";
import { QUALITY_OFF_MESSAGE } from "./metric-get.ts";

const COMPARE_META = {
  mode: "previous",
  current: { from: "2025-12-26", to: "2026-01-01" },
  previous: { from: "2025-12-19", to: "2025-12-25" },
};

const PERIOD = { runs: 30, adherentRuns: 24, rate: 0.8 };
const compare = (over: Record<string, unknown> = {}) => ({
  command: "dev-task",
  minRuns: 20,
  enoughData: true,
  current: PERIOD,
  baseline: { ...PERIOD, rate: 0.9 },
  change: { rate: -0.1, runs: 0 },
  steps: [
    {
      stepNumber: "8.5",
      title: "Refresh docs",
      reasons: { total: 4, noReason: 1, noReasonShare: 0.25 },
    },
  ],
  splits: {
    byRepo: [{ key: "org/repo" }],
    byPluginVersion: [{ key: "1.2.3" }],
  },
  ...over,
});

async function setup(
  routes: Record<string, unknown>,
  status = 200,
  now?: Date,
) {
  const requests: string[] = [];
  const fetchImpl = (async (url: string) => {
    requests.push(url);
    if (url.includes("/metrics/accounts")) {
      return new Response(
        JSON.stringify({ accounts: [{ id: "a1", name: "Acme" }] }),
      );
    }
    if (status !== 200) return new Response("{}", { status });
    const route = Object.keys(routes).find((r) => url.includes(r));
    return new Response(JSON.stringify(route ? routes[route] : {}));
  }) as unknown as typeof fetch;
  const server = createMcpServer({
    tools: [
      adherenceTrendTool,
      adherenceExplainTool,
      adherenceSkippedTool,
      adherenceRunTool,
    ],
    context: now
      ? { ...fakeContext(fetchImpl), now: () => now }
      : fakeContext(fetchImpl),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    return { isError: !!r.isError, text: r.content[0].text };
  };
  return { call, requests };
}

const sent = (requests: string[], route: string) =>
  decodeURIComponent(requests.find((u) => u.includes(route)) ?? "");

describe("adherence_trend", () => {
  it("passes filters and groupBy upstream and returns the payload", async () => {
    const payload = { bucket: "day", commands: [{ command: "dev-task" }] };
    const { call, requests } = await setup({
      "/adherence/trend": { data: payload, meta: {} },
    });
    const r = await call("adherence_trend", {
      period: "7d",
      groupBy: "day",
      repo: ["org/repo"],
      command: "dev-task",
      agent: "agent_1",
      account: "Acme",
    });
    expect(r.isError).toBe(false);
    const url = sent(requests, "/adherence/trend");
    expect(url).toContain("preset=7d");
    expect(url).toContain("groupBy=day");
    expect(url).toContain("repo=org/repo");
    expect(url).toContain("command=dev-task");
    expect(url).toContain("agent=agent_1");
    expect(url).toContain("accountId=a1");
    const env = JSON.parse(r.text);
    expect(env.data).toEqual(payload);
    expect(env.filters).toMatchObject({
      period: "7d",
      repo: ["org/repo"],
      command: "dev-task",
      agent: "agent_1",
      groupBy: "day",
    });
  });

  it("rejects several repos and bad groupBy", async () => {
    const { call, requests } = await setup({});
    const many = await call("adherence_trend", {
      repo: ["a/b", "c/d"],
    });
    expect(many.isError).toBe(true);
    expect(many.text).toContain("one repo at a time");
    const bad = await call("adherence_trend", { groupBy: "month" });
    expect(bad.isError).toBe(true);
    expect(requests.filter((u) => u.includes("/adherence/"))).toEqual([]);
  });

  it("explains when the Quality tab is off", async () => {
    const { call } = await setup({}, 404);
    const r = await call("adherence_trend", {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain(QUALITY_OFF_MESSAGE);
  });
});

describe("adherence_explain", () => {
  it("returns the compare payload in the envelope with filters applied", async () => {
    const { call, requests } = await setup({
      "/adherence/compare": {
        data: compare(),
        meta: { compare: COMPARE_META },
      },
    });
    const r = await call("adherence_explain", {
      period: "7d",
      repo: ["org/repo"],
      agent: "agent_1",
      minRuns: 10,
    });
    expect(r.isError).toBe(false);
    const url = sent(requests, "/adherence/compare");
    expect(url).toContain("compare=previous");
    expect(url).toContain("preset=7d");
    expect(url).toContain("repo=org/repo");
    expect(url).toContain("agent=agent_1");
    expect(url).toContain("minRuns=10");
    const env = JSON.parse(r.text);
    expect(env.data.compare).toEqual(compare());
    expect(env.data.comparison).toEqual(COMPARE_META);
    expect(env.filters).toMatchObject({
      period: "7d",
      repo: ["org/repo"],
      agent: "agent_1",
      minRuns: 10,
      compare: "previous",
    });
    expect(env.notes).toEqual([]);
  });

  it("omits an empty plugin-version split and says so in notes", async () => {
    const { call } = await setup({
      "/adherence/compare": {
        data: compare({
          splits: { byRepo: [{ key: "x/y" }], byPluginVersion: [] },
        }),
        meta: { compare: COMPARE_META },
      },
    });
    const env = JSON.parse((await call("adherence_explain", {})).text);
    expect(env.data.compare.splits).toEqual({ byRepo: [{ key: "x/y" }] });
    expect(env.notes.join(" ")).toContain("plugin-version");
  });

  it("omits a missing plugin-version split and notes it", async () => {
    const { call } = await setup({
      "/adherence/compare": {
        data: compare({ splits: { byRepo: [] } }),
        meta: {},
      },
    });
    const env = JSON.parse((await call("adherence_explain", {})).text);
    expect("byPluginVersion" in env.data.compare.splits).toBe(false);
    expect(env.notes.join(" ")).toContain("plugin-version");
  });

  it("notes enoughData false as not enough runs to say", async () => {
    const { call } = await setup({
      "/adherence/compare": {
        data: {
          command: "dev-task",
          enoughData: false,
          current: PERIOD,
          baseline: PERIOD,
          change: { rate: 0, runs: 0 },
        },
        meta: {},
      },
    });
    const env = JSON.parse((await call("adherence_explain", {})).text);
    expect(env.data.compare.enoughData).toBe(false);
    expect(env.notes.join(" ")).toContain("not enough runs to say");
  });

  it("tells the model how to report", () => {
    const d = adherenceExplainTool.description;
    expect(d).toContain("enoughData: false");
    expect(d).toContain("not enough runs to say");
    expect(d).toContain("facts, not verdicts");
    expect(d).toContain("no recorded reason");
  });
});

describe("adherence_skipped", () => {
  it("returns rows with paging and passes limit and offset", async () => {
    const rows = [{ runId: "run-1", stepNumber: "8.5", reason: null }];
    const { call, requests } = await setup({
      "/adherence/skipped": {
        data: { rows, total: 40, limit: 1, offset: 0, nextOffset: 1 },
        meta: {},
      },
    });
    const r = await call("adherence_skipped", {
      period: "30d",
      limit: 1,
      offset: 0,
      command: "review",
    });
    const url = sent(requests, "/adherence/skipped");
    expect(url).toContain("limit=1");
    expect(url).toContain("offset=0");
    expect(url).toContain("command=review");
    const env = JSON.parse(r.text);
    expect(env.data).toEqual(rows);
    expect(env.total).toBe(40);
    expect(env.nextCursor).toBe("1");
    expect(env.filters).toMatchObject({ limit: 1, offset: 0 });
  });

  it("reads a single day when from equals to", async () => {
    const rows = [{ runId: "run-1" }];
    const { call, requests } = await setup({
      "/adherence/skipped": {
        data: { rows, total: 1, nextOffset: null },
        meta: {},
      },
    });
    const r = await call("adherence_skipped", {
      from: "2025-12-30",
      to: "2025-12-30",
    });
    expect(r.isError).toBe(false);
    const url = sent(requests, "/adherence/skipped");
    expect(url).toContain("from=2025-12-30");
    expect(url).toContain("to=2025-12-30");
    expect(JSON.parse(r.text).data).toEqual(rows);
  });

  it("rejects from after to without reading", async () => {
    const { call, requests } = await setup({});
    const r = await call("adherence_skipped", {
      from: "2025-12-30",
      to: "2025-12-29",
    });
    expect(r.isError).toBe(true);
    expect(requests.some((u) => u.includes("/adherence/skipped"))).toBe(false);
  });

  it("leaves the other adherence tools rejecting equal dates", async () => {
    const { call } = await setup({});
    const day = { from: "2025-12-30", to: "2025-12-30" };
    for (const [name, extra] of [
      ["adherence_trend", {}],
      ["adherence_explain", {}],
      ["adherence_run", { itemId: "T-1" }],
    ] as const) {
      const r = await call(name, { ...day, ...extra });
      expect([name, r.isError]).toEqual([name, true]);
    }
  });

  it("has no next cursor on the last page", async () => {
    const { call } = await setup({
      "/adherence/skipped": {
        data: { rows: [], total: 0, nextOffset: null },
        meta: {},
      },
    });
    const env = JSON.parse((await call("adherence_skipped", {})).text);
    expect(env.nextCursor).toBeNull();
    expect(env.returned).toBe(0);
  });

  it("resumes after the last returned row when the size cap trims the page", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      runId: `run-${i}`,
      reason: "x".repeat(1000),
    }));
    const { call } = await setup({
      "/adherence/skipped": {
        data: { rows, total: 900, nextOffset: null },
        meta: {},
      },
    });
    const env = JSON.parse(
      (await call("adherence_skipped", { limit: 200, offset: 50 })).text,
    );
    expect(env.truncated).toBe(true);
    expect(env.returned).toBeGreaterThan(0);
    expect(env.returned).toBeLessThan(rows.length);
    const resume = 50 + env.returned;
    expect(env.nextCursor).toBe(String(resume));
    const more = env.notes.filter((n: string) => n.startsWith("More rows:"));
    expect(more).toEqual([`More rows: call again with offset=${resume}.`]);
  });
});

describe("adherence_run", () => {
  it("requires itemId", async () => {
    const { call } = await setup({});
    const r = await call("adherence_run", {});
    expect(r.isError).toBe(true);
  });

  it("reads the whole history without a period", async () => {
    const runs = [{ runId: "run-1", command: "dev-task", steps: [] }];
    const { call, requests } = await setup({
      "/adherence/runs": { data: { itemId: "T-1.2", runs }, meta: {} },
    });
    const r = await call("adherence_run", { itemId: "T-1.2" });
    const url = sent(requests, "/adherence/runs");
    expect(url).toContain("itemId=T-1.2");
    expect(url).not.toContain("preset=");
    expect(url).not.toContain("from=");
    const env = JSON.parse(r.text);
    expect(env.data).toEqual(runs);
    expect(env.filters).toMatchObject({ itemId: "T-1.2" });
    expect(env.filters.period).toBeUndefined();
  });

  it("sends a period when asked", async () => {
    const { call, requests } = await setup({
      "/adherence/runs": { data: { itemId: "T-1", runs: [] }, meta: {} },
    });
    await call("adherence_run", {
      itemId: "T-1",
      period: "30d",
      command: "patch",
    });
    const url = sent(requests, "/adherence/runs");
    expect(url).toContain("preset=30d");
    expect(url).toContain("command=patch");
  });
});
