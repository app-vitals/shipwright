import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import { perfectPrTool } from "./perfect-pr.ts";

type Row = Record<string, unknown>;

function figures(perfect: number, missed: number) {
  const part = { pass: perfect, miss: missed, unknown: 0, rate: 0.5 };
  return {
    headline: {
      perfect,
      missed,
      final: perfect + missed,
      rate: perfect + missed ? perfect / (perfect + missed) : null,
    },
    parts: { commits: part, ci: part, review: part },
    blank: 0,
    closedWithoutMerge: 0,
    strict: { perfect: 0, known: 0, rate: null },
    trend: {
      groupBy: "week",
      weeks: [
        {
          week: "2025-12-22",
          perfect,
          missed,
          final: perfect + missed,
          blank: 0,
          closedWithoutMerge: 0,
        },
      ],
      releases: [],
    },
    meta: { generatedAt: "x", filters: {}, compare: null },
  };
}

const MISSED = [
  {
    repo: "org/x",
    prNumber: 1,
    title: "PR 1",
    missedParts: ["ci"],
    mergedAt: "2025-12-30T12:00:00.000Z",
  },
  {
    repo: "org/y",
    prNumber: 3,
    title: null,
    missedParts: ["commits", "review"],
    mergedAt: null,
  },
];

async function setup(
  opts: { metricsStatus?: number; accounts?: number; repos?: number } = {},
) {
  const requests: URL[] = [];
  const fetchImpl = (async (url: string) => {
    const u = new URL(url);
    requests.push(u);
    if (u.pathname === "/metrics/accounts") {
      const n = opts.accounts ?? 1;
      return new Response(
        JSON.stringify({
          accounts: Array.from({ length: n }, (_, i) => ({
            id: `a${i + 1}`,
            name: i === 0 ? "Acme" : `Acct${i + 1}`,
          })),
        }),
      );
    }
    if (u.pathname === "/metrics/quality/perfect-pr") {
      if (opts.metricsStatus) {
        return new Response("{}", { status: opts.metricsStatus });
      }
      const by = u.searchParams.get("groupBy");
      if (by === "repo" || by === "account") {
        const n = (by === "repo" ? opts.repos : opts.accounts) ?? 2;
        const groups = Array.from({ length: n }, (_, i) => ({
          key: by === "repo" ? `org/${"xyz"[i] ?? `r${i}`}` : `a${i + 1}`,
          headline: figures(i === 0 ? 1 : 0, 1).headline,
          parts: figures(1, 1).parts,
        }));
        return new Response(JSON.stringify({ ...figures(4, 1), groups }));
      }
      const body: Row = figures(4, 1);
      if (u.searchParams.get("includeMissed") === "true") {
        body.missedPrs = MISSED.slice(
          0,
          Number(u.searchParams.get("limit") ?? 50),
        );
        body.missedTotal = MISSED.length;
      }
      return new Response(JSON.stringify(body));
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const server = createMcpServer({
    tools: [perfectPrTool],
    context: fakeContext(fetchImpl),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (args: Record<string, unknown>) => {
    const r = (await client.callTool({
      name: "perfect_pr",
      arguments: args,
    })) as { isError?: boolean; content: { text: string }[] };
    const text = r.content[0].text;
    return {
      isError: !!r.isError,
      text,
      env: r.isError ? null : JSON.parse(text),
    };
  };
  return { call, requests };
}

const routeCalls = (requests: URL[]) =>
  requests.filter((u) => u.pathname === "/metrics/quality/perfect-pr");

describe("perfect_pr", () => {
  it("returns the headline, part rates, trend and the period's missed PRs", async () => {
    const { call, requests } = await setup();
    const { env } = await call({ period: "7d" });
    expect(env.data.headline.rate).toBe(0.8);
    expect(env.data.parts.ci.rate).toBe(0.5);
    expect(env.data.trend.weeks).toHaveLength(1);
    expect(
      env.data.missedPrs.map((p: Row) => [p.repo, p.prNumber, p.missedParts]),
    ).toEqual([
      ["org/x", 1, ["ci"]],
      ["org/y", 3, ["commits", "review"]],
    ]);
    expect(env.data.missedTotal).toBe(2);
    expect(env.data.groups).toBeUndefined();
    const main = routeCalls(requests).find(
      (u) => !["repo", "account"].includes(u.searchParams.get("groupBy") ?? ""),
    );
    expect(main?.searchParams.get("preset")).toBe("7d");
    expect(main?.searchParams.get("groupBy")).toBe("week");
    expect(main?.searchParams.get("includeMissed")).toBe("true");
    expect(requests.some((u) => u.pathname === "/prs")).toBe(false);
  });

  it("forwards groupBy=repo and groupBy=account to the route and maps the groups", async () => {
    const { call, requests } = await setup({ accounts: 2 });
    const { env } = await call({ period: "7d" });
    const groupBys = routeCalls(requests).map((u) =>
      u.searchParams.get("groupBy"),
    );
    expect(groupBys.sort()).toEqual(["account", "repo", "week"]);
    expect(env.data.byRepo.map((r: Row) => r.repo)).toEqual(["org/x", "org/y"]);
    expect(env.data.byRepo[0].headline.rate).toBe(0.5);
    expect(env.data.byAccount.map((a: Row) => a.account)).toEqual([
      { id: "a1", name: "Acme" },
      { id: "a2", name: "Acct2" },
    ]);
  });

  it("makes the same number of route calls however many repos and accounts there are", async () => {
    const small = await setup({ accounts: 1, repos: 1 });
    await small.call({ period: "7d" });
    const big = await setup({ accounts: 30, repos: 40 });
    const { env } = await big.call({ period: "7d" });
    expect(routeCalls(big.requests)).toHaveLength(
      routeCalls(small.requests).length,
    );
    expect(big.requests.length).toBe(small.requests.length);
    expect(env.data.byRepo).toHaveLength(40);
    expect(env.data.byAccount).toHaveLength(30);
  });

  it("skips the account group when one account is chosen", async () => {
    const { call, requests } = await setup({ accounts: 2 });
    const { env } = await call({ period: "7d", account: "acme" });
    expect(env.data.byAccount).toBeUndefined();
    expect(env.filters.account).toEqual({ id: "a1", name: "Acme" });
    for (const u of routeCalls(requests)) {
      expect(u.searchParams.get("accountId")).toBe("a1");
      expect(u.searchParams.get("groupBy")).not.toBe("account");
    }
  });

  it("forwards the repo filter, day bucket and limit", async () => {
    const { call, requests } = await setup();
    const { env } = await call({
      period: "7d",
      repo: ["org/y"],
      groupBy: "day",
      limit: 1,
    });
    for (const u of routeCalls(requests)) {
      expect(u.searchParams.getAll("repo")).toEqual(["org/y"]);
    }
    const main = routeCalls(requests)[0];
    expect(main.searchParams.get("groupBy")).toBe("day");
    expect(main.searchParams.get("limit")).toBe("1");
    expect(env.data.missedPrs).toHaveLength(1);
    expect(env.data.missedTotal).toBe(2);
  });

  it("omits the entry-point split with a note when it is not recorded", async () => {
    const { call } = await setup();
    const { env } = await call({ period: "7d" });
    expect(env.data.byEntryPoint).toBeUndefined();
    expect(env.notes.join(" ")).toContain("entry point");
    expect(env.notes.join(" ")).toContain("not recorded");
  });

  it("says quality metrics are off on a 404", async () => {
    const { call } = await setup({ metricsStatus: 404 });
    const r = await call({ period: "7d" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("quality metrics are switched off");
  });
});
