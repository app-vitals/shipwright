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

function pr(n: number, over: Row = {}): Row {
  return {
    id: `pr${n}`,
    repo: "org/x",
    prNumber: n,
    title: `PR ${n}`,
    verdictOutcome: "perfect",
    verdictMissedParts: [],
    mergedAt: "2025-12-30T12:00:00.000Z",
    verdictEvaluatedAt: "2025-12-30T13:00:00.000Z",
    ...over,
  };
}

async function setup(
  prs: Row[],
  opts: {
    metricsStatus?: number;
    accounts?: number;
    /** Serve `/prs` in pages: page i+1 is reached with cursor `c{i+1}`. */
    prsPages?: Row[][];
    /** Hand back a next cursor on every page, so paging never ends. */
    endlessPrs?: boolean;
  } = {},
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
      const repo = u.searchParams.get("repo");
      const acct = u.searchParams.get("accountId");
      if (repo === "org/x") return new Response(JSON.stringify(figures(1, 1)));
      if (repo) return new Response(JSON.stringify(figures(3, 0)));
      if (acct === "a2") return new Response(JSON.stringify(figures(0, 2)));
      return new Response(JSON.stringify(figures(4, 1)));
    }
    if (u.pathname === "/prs") {
      const origin = u.searchParams.get("origin");
      const accountId = u.searchParams.get("accountId");
      const cursor = u.searchParams.get("cursor");
      const pages = opts.prsPages ?? [prs];
      const index = cursor ? Number(cursor.slice(1)) - 1 : 0;
      let rows = origin && origin !== "shipwright" ? [] : (pages[index] ?? []);
      if (accountId) rows = rows.filter((r) => r.accountId === accountId);
      const repos = u.searchParams.getAll("repo");
      if (repos.length)
        rows = rows.filter((r) => repos.includes(r.repo as string));
      const nextCursor =
        opts.endlessPrs || index + 1 < pages.length ? `c${index + 2}` : null;
      return new Response(
        JSON.stringify({ prs: rows, total: rows.length, nextCursor }),
      );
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

const PRS = [
  pr(1, { verdictOutcome: "missed", verdictMissedParts: ["ci"] }),
  pr(2),
  pr(3, {
    repo: "org/y",
    verdictOutcome: "missed",
    verdictMissedParts: ["commits", "review"],
  }),
  // merged before the period: not part of it
  pr(4, {
    verdictOutcome: "missed",
    verdictMissedParts: ["ci"],
    mergedAt: "2025-12-01T00:00:00.000Z",
  }),
  // no verdict yet
  pr(5, { verdictOutcome: null }),
];

describe("perfect_pr", () => {
  it("returns the headline, part rates, trend and the period's missed PRs", async () => {
    const { call, requests } = await setup(PRS);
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
    expect(env.data.missedPrs[0].title).toBe("PR 1");
    expect(env.data.missedTotal).toBe(2);
    const main = requests.find(
      (u) =>
        u.pathname === "/metrics/quality/perfect-pr" &&
        !u.searchParams.has("repo"),
    );
    expect(main?.searchParams.get("preset")).toBe("7d");
    expect(main?.searchParams.get("groupBy")).toBe("week");
    const prsReq = requests.find((u) => u.pathname === "/prs");
    expect(prsReq?.searchParams.get("origin")).toBe("shipwright");
    expect(prsReq?.searchParams.get("updatedSince")).toBe(
      "2025-12-25T08:00:00.000Z",
    );
  });

  it("splits by repo with one bounded route call per repo", async () => {
    const { call, requests } = await setup(PRS);
    const { env } = await call({ period: "7d" });
    expect(env.data.byRepo).toEqual([
      { repo: "org/x", headline: expect.objectContaining({ rate: 0.5 }) },
      { repo: "org/y", headline: expect.objectContaining({ rate: 1 }) },
    ]);
    const perRepo = requests.filter(
      (u) =>
        u.pathname === "/metrics/quality/perfect-pr" &&
        u.searchParams.has("repo"),
    );
    expect(perRepo.map((u) => u.searchParams.get("repo")).sort()).toEqual([
      "org/x",
      "org/y",
    ]);
  });

  it("splits by account, and not when one account is chosen", async () => {
    const { call } = await setup(PRS, { accounts: 2 });
    const all = (await call({ period: "7d" })).env;
    expect(all.data.byAccount.map((a: Row) => a.account)).toEqual([
      { id: "a1", name: "Acme" },
      { id: "a2", name: "Acct2" },
    ]);
    expect(all.data.byAccount[1].headline.rate).toBe(0);
    const one = (await call({ period: "7d", account: "acme" })).env;
    expect(one.data.byAccount).toBeUndefined();
    expect(one.filters.account).toEqual({ id: "a1", name: "Acme" });
  });

  it("omits the entry-point split with a note when it is not recorded", async () => {
    const { call } = await setup(PRS);
    const { env } = await call({ period: "7d" });
    expect(env.data.byEntryPoint).toBeUndefined();
    expect(env.notes.join(" ")).toContain("entry point");
    expect(env.notes.join(" ")).toContain("not recorded");
  });

  it("limits the missed list and says how many there are", async () => {
    const { call } = await setup(PRS);
    const { env } = await call({ period: "7d", limit: 1 });
    expect(env.data.missedPrs).toHaveLength(1);
    expect(env.data.missedTotal).toBe(2);
  });

  it("says quality metrics are off on a 404", async () => {
    const { call } = await setup(PRS, { metricsStatus: 404 });
    const r = await call({ period: "7d" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("quality metrics are switched off");
  });

  it("follows the /prs cursor to the last page without repeating PRs", async () => {
    const { call, requests } = await setup([], {
      prsPages: [
        [pr(1, { verdictOutcome: "missed", verdictMissedParts: ["ci"] })],
        [
          pr(2, {
            repo: "org/y",
            verdictOutcome: "missed",
            verdictMissedParts: ["review"],
          }),
        ],
      ],
    });
    const { env } = await call({ period: "7d" });
    const prsReqs = requests.filter((u) => u.pathname === "/prs");
    expect(prsReqs).toHaveLength(2);
    expect(prsReqs[0].searchParams.has("cursor")).toBe(false);
    expect(prsReqs[1].searchParams.get("cursor")).toBe("c2");
    expect(env.data.missedPrs.map((p: Row) => p.prNumber)).toEqual([1, 2]);
    expect(env.data.missedTotal).toBe(2);
    expect(env.data.byRepo.map((r: Row) => r.repo)).toEqual(["org/x", "org/y"]);
    expect(env.notes.join(" ")).not.toContain("Too many PRs");
  });

  it("stops paging at the cap and says the PR list is partial", async () => {
    const { call, requests } = await setup(PRS, { endlessPrs: true });
    const { env } = await call({ period: "7d" });
    expect(requests.filter((u) => u.pathname === "/prs")).toHaveLength(10);
    expect(env.notes.join(" ")).toContain("Too many PRs");
  });

  it("reads only the chosen account's PRs", async () => {
    const { call, requests } = await setup(
      [
        pr(1, {
          accountId: "a1",
          verdictOutcome: "missed",
          verdictMissedParts: ["ci"],
        }),
        pr(2, {
          accountId: "a2",
          verdictOutcome: "missed",
          verdictMissedParts: ["ci"],
        }),
      ],
      { accounts: 2 },
    );
    const { env } = await call({ period: "7d", account: "acme" });
    const prsReq = requests.find((u) => u.pathname === "/prs");
    expect(prsReq?.searchParams.get("accountId")).toBe("a1");
    expect(env.data.missedPrs.map((p: Row) => p.prNumber)).toEqual([1]);
    expect(env.data.missedTotal).toBe(1);
  });

  it("places a closed, unmerged PR by its verdict time", async () => {
    const { call } = await setup([
      pr(7, {
        mergedAt: null,
        verdictOutcome: "missed",
        verdictMissedParts: ["review"],
        verdictEvaluatedAt: "2025-12-30T13:00:00.000Z",
      }),
      // closed and judged before the period: not part of it
      pr(8, {
        mergedAt: null,
        verdictOutcome: "missed",
        verdictMissedParts: ["ci"],
        verdictEvaluatedAt: "2025-12-01T00:00:00.000Z",
      }),
    ]);
    const { env } = await call({ period: "7d" });
    expect(env.data.missedPrs).toEqual([
      {
        repo: "org/x",
        prNumber: 7,
        title: "PR 7",
        missedParts: ["review"],
        mergedAt: null,
      },
    ]);
    expect(env.data.missedTotal).toBe(1);
  });
  it("leaves out PRs placed on or after the period end", async () => {
    const { call } = await setup([
      pr(1, {
        verdictOutcome: "missed",
        verdictMissedParts: ["ci"],
        mergedAt: "2025-12-27T20:00:00Z",
      }),
      // after midnight 2025-12-28 in the reporting time zone: past the end
      pr(2, {
        verdictOutcome: "missed",
        verdictMissedParts: ["ci"],
        mergedAt: "2025-12-28T09:00:00Z",
      }),
    ]);
    const { env } = await call({ from: "2025-12-20", to: "2025-12-27" });
    expect(env.data.missedPrs.map((p: Row) => p.prNumber)).toEqual([1]);
    expect(env.data.missedTotal).toBe(1);
  });

  it("reads only the chosen repo's PRs and figures", async () => {
    const { call, requests } = await setup(PRS);
    const { env } = await call({ period: "7d", repo: ["org/y"] });
    const prsReq = requests.find((u) => u.pathname === "/prs");
    expect(prsReq?.searchParams.getAll("repo")).toEqual(["org/y"]);
    const main = requests.find(
      (u) =>
        u.pathname === "/metrics/quality/perfect-pr" &&
        u.searchParams.get("groupBy") === "week" &&
        !u.searchParams.has("accountId"),
    );
    expect(main?.searchParams.getAll("repo")).toEqual(["org/y"]);
    expect(env.data.headline.rate).toBe(1);
    expect(env.data.byRepo.map((r: Row) => r.repo)).toEqual(["org/y"]);
    expect(env.data.missedPrs.map((p: Row) => p.prNumber)).toEqual([3]);
    expect(env.data.missedTotal).toBe(1);
  });
});
