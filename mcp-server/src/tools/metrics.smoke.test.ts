import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import { metricGetTool } from "./metric-get.ts";
import { metricsCatalogTool } from "./metrics-catalog.ts";

const COMPARISON = {
  mode: "previous",
  current: { from: "2025-12-25", to: "2025-12-31" },
  previous: { from: "2025-12-18", to: "2025-12-24" },
};

async function setup(status = 200, now?: Date) {
  const requests: string[] = [];
  const fetchImpl = (async (url: string) => {
    requests.push(url);
    if (url.includes("/metrics/accounts")) {
      return new Response(
        JSON.stringify({ accounts: [{ id: "a1", name: "Acme" }] }),
      );
    }
    if (status !== 200) return new Response("{}", { status });
    return new Response(
      JSON.stringify({
        current: { ratio: 0.8 },
        previous: { ratio: 0.6 },
        change: { absolute: 0.2 },
        meta: { compare: COMPARISON },
      }),
    );
  }) as unknown as typeof fetch;
  const server = createMcpServer({
    tools: [metricsCatalogTool, metricGetTool],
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

/** The decoded request URL for a route, so ISO instants read plainly. */
function sent(requests: string[], route: string): string {
  return decodeURIComponent(requests.find((u) => u.includes(route)) ?? "");
}

describe("metrics_catalog", () => {
  it("lists every entry with its fields", async () => {
    const { call, requests } = await setup();
    const r = await call("metrics_catalog", {});
    const env = JSON.parse(r.text);
    expect(env.data.length).toBeGreaterThan(10);
    expect(Object.keys(env.data[0]).sort()).toEqual(
      [
        "buckets",
        "dependencies",
        "filters",
        "graphed",
        "id",
        "meaning",
        "title",
        "unit",
      ].sort(),
    );
    expect(requests).toEqual([]);
  });

  it("filters by search word case-insensitively on id, title and meaning", async () => {
    const { call } = await setup();
    const byId = JSON.parse(
      (await call("metrics_catalog", { search: "PERFECT-PR" })).text,
    );
    expect(byId.data.map((e: { id: string }) => e.id)).toContain("perfect-pr");
    const none = JSON.parse(
      (await call("metrics_catalog", { search: "zzz-nothing" })).text,
    );
    expect(none.data).toEqual([]);
  });

  it("matches a word found only in the title or only in the meaning", async () => {
    const { call } = await setup();
    const ids = async (search: string) =>
      JSON.parse((await call("metrics_catalog", { search })).text).data.map(
        (e: { id: string }) => e.id,
      );
    // "Agent readiness" is a title; neither readiness id contains "agent".
    expect(await ids("agent readiness")).toContain("readiness");
    // "ISO week" appears only in review-findings' meaning.
    expect(await ids("iso week")).toEqual(["review-findings"]);
  });
});

describe("metric_get", () => {
  it("calls the route with the mapped filters and passes the comparison through", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "perfect-pr",
      period: "7d",
      account: "acme",
      repo: ["org/app"],
      compare: "previous",
    });
    expect(r.isError).toBe(false);
    const url =
      requests.find((u) => u.includes("/metrics/quality/perfect-pr")) ?? "";
    expect(url).toContain("accountId=a1");
    expect(url).toContain("preset=7d");
    expect(url).toContain("repo=org%2Fapp");
    expect(url).toContain("compare=previous");
    const env = JSON.parse(r.text);
    expect(env.data.figures.current.ratio).toBe(0.8);
    expect(env.data.figures.previous.ratio).toBe(0.6);
    expect(env.data.figures.change.absolute).toBe(0.2);
    expect(env.data.comparison).toEqual(COMPARISON);
    expect(env.data.metric).toMatchObject({
      id: "perfect-pr",
      title: "Perfect PR",
    });
    expect(env.data.metric.meaning).toContain("perfect");
  });

  it("rejects an unsupported filter naming the supported ones", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "readiness",
      compare: "previous",
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("does not support the compare");
    expect(r.text).toContain("Filters it supports: account.");
    expect(requests).toEqual([]);
  });

  it("rejects an unsupported groupBy value and groupBy on a metric with none", async () => {
    const { call } = await setup();
    const bad = await call("metric_get", {
      metric: "merged-prs",
      groupBy: "hour",
    });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("day, week");
    const none = await call("metric_get", {
      metric: "quality-stages",
      groupBy: "day",
    });
    expect(none.isError).toBe(true);
    expect(none.text).toContain("does not support the groupBy");
  });

  it("passes groupBy and requires it when the route does", async () => {
    const { call, requests } = await setup();
    expect((await call("metric_get", { metric: "merged-prs" })).isError).toBe(
      true,
    );
    const ok = await call("metric_get", {
      metric: "merged-prs",
      groupBy: "week",
    });
    expect(ok.isError).toBe(false);
    expect(requests.some((u) => u.includes("groupBy=week"))).toBe(true);
  });

  it("maps the period to since/until for task-store routes", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "review-pass-summary",
      period: "7d",
    });
    expect(r.isError).toBe(false);
    const url = sent(requests, "/review-passes/summary");
    expect(url).toContain("task-store.test");
    // Los Angeles midnights (PST, UTC-8) as instants; `until` is exclusive in
    // the task store, so it is the midnight after today.
    expect(url).toContain("since=2025-12-25T08:00:00.000Z");
    expect(url).toContain("until=2026-01-01T08:00:00.000Z");
    expect(JSON.parse(r.text).filters).toMatchObject({
      from: "2025-12-25",
      to: "2025-12-31",
    });
  });

  it("defaults a task-store route to today with an exclusive end", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", { metric: "review-pass-summary" });
    expect(r.isError).toBe(false);
    const url = sent(requests, "/review-passes/summary");
    expect(url).toContain("since=2025-12-31T08:00:00.000Z");
    expect(url).toContain("until=2026-01-01T08:00:00.000Z");
    expect(JSON.parse(r.text).filters).toMatchObject({
      period: "today",
      from: "2025-12-31",
      to: "2025-12-31",
    });
  });

  it("maps a custom from/to onto since/until with an exclusive end", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "review-pass-summary",
      from: "2025-12-01",
      to: "2025-12-10",
    });
    expect(r.isError).toBe(false);
    const url = sent(requests, "/review-passes/summary");
    expect(url).toContain("since=2025-12-01T08:00:00.000Z");
    expect(url).toContain("until=2025-12-11T08:00:00.000Z");
  });

  it("maps a preset onto from/to for a from/to-only task-store route", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "verification-checks",
      period: "7d",
    });
    expect(r.isError).toBe(false);
    const url = sent(requests, "/verification-checks/summary");
    expect(url).toContain("from=2025-12-25T08:00:00.000Z");
    expect(url).toContain("to=2026-01-01T08:00:00.000Z");
    expect(url).not.toContain("preset=");
  });

  it("sends a custom from/to with an exclusive end to a from/to task-store route", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "verification-checks",
      from: "2025-12-01",
      to: "2025-12-10",
    });
    expect(r.isError).toBe(false);
    const url = sent(requests, "/verification-checks/summary");
    expect(url).toContain("from=2025-12-01T08:00:00.000Z");
    expect(url).toContain("to=2025-12-11T08:00:00.000Z");
  });

  it("covers the Pacific evening when the UTC date has already rolled over", async () => {
    // 21:30 PST on 2025-12-31 is 05:30 UTC on 2026-01-01.
    const { call, requests } = await setup(
      200,
      new Date("2026-01-01T05:30:00Z"),
    );
    const r = await call("metric_get", { metric: "review-pass-summary" });
    expect(r.isError).toBe(false);
    const url = sent(requests, "/review-passes/summary");
    // The whole Los Angeles day, not UTC midnight to UTC midnight.
    expect(url).toContain("since=2025-12-31T08:00:00.000Z");
    expect(url).toContain("until=2026-01-01T08:00:00.000Z");
    expect(JSON.parse(r.text).filters).toMatchObject({
      period: "today",
      from: "2025-12-31",
      to: "2025-12-31",
      timeZone: "America/Los_Angeles",
    });
  });

  it("uses the daylight-time offset for summer days", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "verification-checks",
      from: "2025-07-01",
      to: "2025-07-31",
    });
    expect(r.isError).toBe(false);
    const url = sent(requests, "/verification-checks/summary");
    expect(url).toContain("from=2025-07-01T07:00:00.000Z");
    expect(url).toContain("to=2025-08-01T07:00:00.000Z");
  });

  it("rejects a custom range on a route with no end bound", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "gate-events",
      from: "2025-12-01",
      to: "2025-12-10",
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("does not support the from, to filter");
    expect(r.text).toContain("Filters it supports: account, repo, period.");
    expect(requests).toEqual([]);
    const ok = await call("metric_get", {
      metric: "gate-events",
      period: "7d",
    });
    expect(ok.isError).toBe(false);
    const url = sent(requests, "/gate-events");
    expect(url).toContain("since=2025-12-25T08:00:00.000Z");
    expect(url).not.toContain("until=");
  });

  it("requires groupBy for review-findings", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", { metric: "review-findings" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('"review-findings" requires groupBy');
    expect(requests).toEqual([]);
    const ok = await call("metric_get", {
      metric: "review-findings",
      groupBy: "severity",
    });
    expect(ok.isError).toBe(false);
    expect(sent(requests, "/review-findings/summary")).toContain(
      "groupBy=severity",
    );
  });

  it("keeps a custom to inclusive for metrics routes", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "perfect-pr",
      from: "2025-12-01",
      to: "2025-12-10",
    });
    expect(r.isError).toBe(false);
    const url =
      requests.find((u) => u.includes("/metrics/quality/perfect-pr")) ?? "";
    expect(url).toContain("from=2025-12-01");
    expect(url).toContain("to=2025-12-10");
  });

  it("rejects more than one repo for a task-store route", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "review-pass-summary",
      repo: ["org/a", "org/b"],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("one repo at a time");
    expect(requests).toEqual([]);
    const one = await call("metric_get", {
      metric: "review-pass-summary",
      repo: ["org/a"],
    });
    expect(one.isError).toBe(false);
  });

  it("lists close and valid ids for an unknown metric", async () => {
    const { call } = await setup();
    const r = await call("metric_get", { metric: "perfect" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Close ids: perfect-pr");
    expect(r.text).toContain("Valid metric ids:");
  });

  it("turns a 404 on a quality metric into the switched-off message", async () => {
    const { call } = await setup(404);
    const r = await call("metric_get", { metric: "perfect-pr" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("quality metrics are switched off on this deployment");
    const other = await call("metric_get", { metric: "operations-summary" });
    expect(other.isError).toBe(true);
    expect(other.text).toContain("status 404");
  });

  it("turns a 404 on quality-status into the switched-off message", async () => {
    const { call } = await setup(404);
    const r = await call("metric_get", { metric: "quality-status" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("quality metrics are switched off on this deployment");
  });

  it("requires itemId for adherence-runs and sends it upstream", async () => {
    const { call, requests } = await setup();
    const missing = await call("metric_get", { metric: "adherence-runs" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('Metric "adherence-runs" requires itemId');
    expect(requests).toEqual([]);

    const ok = await call("metric_get", {
      metric: "adherence-runs",
      itemId: "T-1.2",
    });
    expect(ok.isError).toBe(false);
    const url = sent(requests, "/metrics/quality/adherence/runs");
    expect(url).toContain("itemId=T-1.2");
    expect(JSON.parse(ok.text).filters.itemId).toBe("T-1.2");
  });

  it("sends no range for adherence-runs when none is given (whole history)", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "adherence-runs",
      itemId: "T-1.2",
    });
    expect(r.isError).toBe(false);
    const url = sent(requests, "/metrics/quality/adherence/runs");
    expect(url).not.toContain("preset=");
    expect(url).not.toContain("from=");
    expect(url).not.toContain("to=");
    const filters = JSON.parse(r.text).filters;
    expect(filters.period).toBeUndefined();
    expect(filters.from).toBeUndefined();
    expect(filters.to).toBeUndefined();

    const ranged = await call("metric_get", {
      metric: "adherence-runs",
      itemId: "T-1.2",
      period: "7d",
    });
    expect(ranged.isError).toBe(false);
    expect(requests.at(-1)).toContain("preset=7d");
    expect(JSON.parse(ranged.text).filters.period).toBe("7d");
  });

  it("rejects itemId on a metric that does not take one", async () => {
    const { call, requests } = await setup();
    const r = await call("metric_get", {
      metric: "perfect-pr",
      itemId: "T-1.2",
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("does not support the itemId");
    expect(requests).toEqual([]);
  });
});
