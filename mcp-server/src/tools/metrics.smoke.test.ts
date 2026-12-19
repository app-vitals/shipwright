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

async function setup(status = 200) {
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
    context: fakeContext(fetchImpl),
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
    expect(r.text).toContain("Filters it supports:");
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
    const url =
      requests.find((u) => u.includes("/review-passes/summary")) ?? "";
    expect(url).toContain("task-store.test");
    expect(url).toContain("since=2025-12-25");
    expect(url).toContain("until=2025-12-31");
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
});
