import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import { registry } from "./registry.ts";

type Handler = (url: URL) => unknown;

async function setup(handler: Handler) {
  const urls: URL[] = [];
  const fetchImpl = (async (input: string) => {
    const url = new URL(input);
    urls.push(url);
    await new Promise((r) => setTimeout(r, 5));
    return new Response(JSON.stringify(handler(url)));
  }) as unknown as typeof fetch;
  const server = createMcpServer({
    tools: registry,
    context: fakeContext(fetchImpl),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (args: Record<string, unknown>) => {
    const r = (await client.callTool({
      name: "blocked_overview",
      arguments: args,
    })) as { isError?: boolean; content: { text: string }[] };
    return {
      isError: !!r.isError,
      // biome-ignore lint/suspicious/noExplicitAny: test envelope
      env: JSON.parse(r.content[0].text) as any,
    };
  };
  return { call, urls, client };
}

const group = (key: string, tasks: number, prs: number, at: string | null) => ({
  key,
  count: tasks + prs,
  tasks,
  prs,
  oldestBlockedAt: at,
});
const item = (
  kind: "task" | "pr",
  id: string,
  at: string | null,
  extra: Record<string, unknown> = {},
) => ({
  kind,
  id,
  repo: "org/r",
  session: "s1",
  blockedReasonCode: "main_red",
  blockedAt: at,
  ...extra,
});
const totals = (
  tasks: number,
  prs: number,
  waiting = 0,
  mergedStillFlagged = 0,
) => ({ tasks, prs, waiting, mergedStillFlagged });
const blockedSummary = (extra: Record<string, unknown> = {}) => ({
  totals: { tasks: 1, prs: 1 },
  byReasonCode: [group("main_red", 1, 1, "2026-12-01T00:00:00Z")],
  bySession: [group("s1", 1, 1, "2026-12-01T00:00:00Z")],
  byRepo: [group("org/r", 1, 1, "2026-12-01T00:00:00Z")],
  items: [
    item("pr", "pr1", "2026-12-01T00:00:00Z", { prNumber: 1 }),
    item("task", "t1", "2026-12-03T00:00:00Z"),
  ],
  limit: 100,
  nextCursor: null,
  ...extra,
});
const episodeSummary = {
  byReasonCode: [{ key: "main_red", episodes: 2 }],
  byResolver: [],
};

const upstream = (blocked: unknown) => (url: URL) =>
  url.pathname === "/blocked-summary" ? blocked : episodeSummary;

describe("blocked_overview", () => {
  it("returns the task store's summary and splits items into tasks and PRs", async () => {
    const { call, urls } = await setup(upstream(blockedSummary()));
    const r = await call({ repo: ["org/r"], session: "s1" });
    expect(r.isError).toBe(false);
    const d = r.env.data;
    expect(d.totals).toEqual(totals(1, 1));
    expect(d.byReasonCode).toEqual([
      expect.objectContaining({ key: "main_red", count: 2 }),
    ]);
    expect(d.bySession[0]).toMatchObject({ key: "s1", tasks: 1, prs: 1 });
    expect(d.byRepo[0]).toMatchObject({ key: "org/r" });
    expect(d.tasks.map((t: { id: string }) => t.id)).toEqual(["t1"]);
    expect(d.prs.map((p: { id: string }) => p.id)).toEqual(["pr1"]);
    expect(d.episodeSummary).toEqual(episodeSummary);
    expect(r.env.truncated).toBeUndefined();
    const call1 = urls.find((u) => u.pathname === "/blocked-summary");
    expect(call1?.searchParams.getAll("repo")).toEqual(["org/r"]);
    expect(call1?.searchParams.get("session")).toBe("s1");
    expect(call1?.searchParams.get("limit")).toBe("100");
  });

  it("passes item state and separate blocked and waiting totals through", async () => {
    const waiting = {
      byState: [group("waiting_on_dependency", 1, 0, null)],
      bySession: [group("s1", 1, 0, null)],
      byRepo: [group("org/r", 1, 0, null)],
    };
    const { call, client } = await setup(
      upstream(
        blockedSummary({
          totals: totals(1, 0, 1, 2),
          waiting,
          items: [
            item("task", "t1", "2026-12-01T00:00:00Z", { state: "blocked" }),
            item("task", "t2", null, {
              state: "waiting_on_dependency",
              waitingOn: [{ id: "t1", status: "blocked" }],
            }),
          ],
        }),
      ),
    );
    const r = await call({});
    expect(r.env.data.totals).toEqual(totals(1, 0, 1, 2));
    expect(r.env.data.waiting).toEqual(waiting);
    expect(r.env.data.tasks.map((t: { state: string }) => t.state)).toEqual([
      "blocked",
      "waiting_on_dependency",
    ]);
    expect(r.env.data.tasks[1].waitingOn).toEqual([
      { id: "t1", status: "blocked" },
    ]);
    const tool = (await client.listTools()).tools.find(
      (t) => t.name === "blocked_overview",
    );
    expect(tool?.description).toContain("waiting is not blocked");
  });

  it("makes a bounded number of upstream calls however much is blocked", async () => {
    const many = Array.from({ length: 500 }, (_, i) =>
      item("pr", `pr${i}`, "2026-12-01T00:00:00Z", { prNumber: i }),
    );
    const { call, urls } = await setup(
      upstream(
        blockedSummary({
          totals: { tasks: 0, prs: 500 },
          items: many,
        }),
      ),
    );
    const r = await call({});
    expect(r.isError).toBe(false);
    expect(r.env.data.prs).toHaveLength(500);
    // One summary call and one episode-summary call; nothing per item.
    expect(urls.map((u) => u.pathname).sort()).toEqual([
      "/block-episodes/summary",
      "/blocked-summary",
    ]);
  });

  it("flags truncation when the item page has more", async () => {
    const { call } = await setup(
      upstream(blockedSummary({ nextCursor: "c2" })),
    );
    const r = await call({});
    expect(r.env.truncated).toBe(true);
    expect(r.env.notes.join(" ")).toContain("totals and groupings cover all");
    expect(r.env.notes.join(" ")).toContain("100 oldest");
  });

  it("makes one blocked-summary call carrying every repo and uses upstream totals", async () => {
    const { call, urls } = await setup(
      upstream(
        blockedSummary({
          totals: { tasks: 7, prs: 3 },
          byRepo: [
            group("a/x", 4, 1, "2026-12-01T00:00:00Z"),
            group("b/y", 3, 2, "2026-12-02T00:00:00Z"),
          ],
        }),
      ),
    );
    const r = await call({ repo: ["a/x", "b/y", "c/z"] });
    expect(r.isError).toBe(false);
    const summaries = urls.filter((u) => u.pathname === "/blocked-summary");
    expect(summaries).toHaveLength(1);
    expect(summaries[0].searchParams.getAll("repo")).toEqual([
      "a/x",
      "b/y",
      "c/z",
    ]);
    expect(summaries[0].searchParams.get("limit")).toBe("100");
    expect(r.env.data.totals).toEqual(totals(7, 3));
    expect(r.env.data.byRepo.map((g: { key: string }) => g.key)).toEqual([
      "a/x",
      "b/y",
    ]);
    // One episode-summary call carries every repo too: two calls in total.
    const eps = urls.filter((u) => u.pathname === "/block-episodes/summary");
    expect(eps).toHaveLength(1);
    expect(eps[0].searchParams.getAll("repo")).toEqual(["a/x", "b/y", "c/z"]);
    expect(urls).toHaveLength(2);
  });

  it("orders items oldest block first", async () => {
    const { call } = await setup(
      upstream(
        blockedSummary({
          items: [
            item("task", "late", "2026-12-05T00:00:00Z"),
            item("task", "early", "2026-12-01T00:00:00Z"),
            item("task", "none", null),
          ],
        }),
      ),
    );
    const r = await call({ repo: ["org/a", "org/b"] });
    expect(r.env.data.tasks.map((t: { id: string }) => t.id)).toEqual([
      "early",
      "late",
      "none",
    ]);
  });

  it("calls /blocked-summary once with every repo and passes the groupings through", async () => {
    const { call, urls } = await setup(upstream(blockedSummary()));
    const r = await call({ repo: ["org/a", "org/b"], owner: "a@b.co" });
    expect(r.isError).toBe(false);
    const calls = urls.filter((u) => u.pathname === "/blocked-summary");
    expect(calls).toHaveLength(1);
    expect(calls[0].searchParams.getAll("repo")).toEqual(["org/a", "org/b"]);
    expect(calls[0].searchParams.get("owner")).toBe("a@b.co");
    expect(r.env.data.totals).toEqual(totals(1, 1));
    expect(r.env.data.byRepo.map((g: { key: string }) => g.key)).toEqual([
      "org/r",
    ]);
  });

  it("calls the episode summary once, carrying every repo, with the default 30d window", async () => {
    const { call, urls } = await setup(upstream(blockedSummary()));
    const r = await call({ repo: ["org/a", "org/b"] });
    expect(r.isError).toBe(false);
    const calls = urls.filter((u) => u.pathname === "/block-episodes/summary");
    expect(calls).toHaveLength(1);
    expect(calls[0].searchParams.getAll("repo")).toEqual(["org/a", "org/b"]);
    // fakeContext's now is 2026-01-01T00:00Z, i.e. 2025-12-31 in the
    // reporting time zone; 30d is that day and the 29 before it.
    for (const u of calls) {
      expect(u.searchParams.get("from")).toBe("2025-12-02T00:00:00.000Z");
      expect(u.searchParams.get("to")).toBe("2025-12-31T23:59:59.999Z");
    }
  });

  it.each([
    [
      "period 7d",
      { period: "7d" },
      "2025-12-25T00:00:00.000Z",
      "2025-12-31T23:59:59.999Z",
    ],
    [
      "explicit from/to",
      { from: "2025-12-01", to: "2025-12-10" },
      "2025-12-01T00:00:00.000Z",
      "2025-12-10T23:59:59.999Z",
    ],
  ])(
    "passes a caller-supplied window (%s) to the episode summary",
    async (_label, window, from, to) => {
      const { call, urls } = await setup(upstream(blockedSummary()));
      const r = await call({ repo: ["org/r"], ...window });
      expect(r.isError).toBe(false);
      const calls = urls.filter(
        (u) => u.pathname === "/block-episodes/summary",
      );
      expect(calls).toHaveLength(1);
      expect(calls[0].searchParams.get("from")).toBe(from);
      expect(calls[0].searchParams.get("to")).toBe(to);
    },
  );

  it("passes the resolved accountId on every upstream call", async () => {
    const { call, urls } = await setup((url) => {
      if (url.pathname === "/metrics/accounts") {
        return { accounts: [{ id: "a1", name: "Acme" }] };
      }
      return upstream(blockedSummary())(url);
    });
    const r = await call({ account: "acme", repo: ["org/r"] });
    expect(r.isError).toBe(false);
    expect(r.env.filters.account).toEqual({ id: "a1", name: "Acme" });
    const calls = urls.filter((u) => u.pathname !== "/metrics/accounts");
    expect(calls).toHaveLength(2);
    for (const u of calls) expect(u.searchParams.get("accountId")).toBe("a1");
  });

  it("notes an unresolved owner instead of reporting an empty queue", async () => {
    const { call } = await setup(
      upstream(
        blockedSummary({
          totals: { tasks: 0, prs: 0 },
          byReasonCode: [],
          bySession: [],
          byRepo: [],
          items: [],
          ownerLookup: "unavailable",
        }),
      ),
    );
    const r = await call({ owner: "nobody@b.co" });
    expect(r.isError).toBe(false);
    expect(r.env.data.totals).toEqual(totals(0, 0));
    const notes = r.env.notes.join(" ");
    expect(notes).toContain('could not resolve owner "nobody@b.co"');
    expect(notes).toContain("does not mean that owner has no blocked");
  });

  it("adds no owner note when the owner resolves", async () => {
    const { call } = await setup(
      upstream(blockedSummary({ ownerLookup: "ok" })),
    );
    const r = await call({ owner: "a@b.co" });
    expect(r.env.notes.join(" ")).not.toContain("could not resolve owner");
  });

  it("no longer notes that owner is not applied", async () => {
    const { call } = await setup(upstream(blockedSummary()));
    const r = await call({ owner: "a@b.co" });
    expect(r.isError).toBe(false);
    expect(r.env.notes.join(" ")).not.toContain("is not applied");
  });
});
