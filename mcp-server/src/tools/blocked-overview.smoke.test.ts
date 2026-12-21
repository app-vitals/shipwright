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
const blockedSummary = (extra: Record<string, unknown> = {}) => ({
  totals: { tasks: 1, prs: 1 },
  byReasonCode: [group("main_red", 1, 1, "2026-12-01T00:00:00Z")],
  bySession: [group("s1", 1, 1, "2026-12-01T00:00:00Z")],
  byRepo: [group("org/r", 1, 1, "2026-12-01T00:00:00Z")],
  items: [
    item("pr", "pr1", "2026-12-01T00:00:00Z", { prNumber: 1 }),
    item("task", "t1", "2026-12-03T00:00:00Z"),
  ],
  limit: 1000,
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
    expect(d.totals).toEqual({ tasks: 1, prs: 1 });
    expect(d.byReasonCode).toEqual([
      expect.objectContaining({ key: "main_red", count: 2 }),
    ]);
    expect(d.bySession[0]).toMatchObject({ key: "s1", tasks: 1, prs: 1 });
    expect(d.byRepo[0]).toMatchObject({ key: "org/r" });
    expect(d.tasks.map((t: { id: string }) => t.id)).toEqual(["t1"]);
    expect(d.prs.map((p: { id: string }) => p.id)).toEqual(["pr1"]);
    expect(d.episodeSummary[0]).toMatchObject({
      repo: "org/r",
      byReasonCode: episodeSummary.byReasonCode,
    });
    expect(r.env.truncated).toBeUndefined();
    const call1 = urls.find((u) => u.pathname === "/blocked-summary");
    expect(call1?.searchParams.get("repo")).toBe("org/r");
    expect(call1?.searchParams.get("session")).toBe("s1");
    expect(call1?.searchParams.get("limit")).toBe("1000");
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
  });

  it("calls once per repo and merges the groupings", async () => {
    const { call, urls } = await setup((url) => {
      if (url.pathname === "/blocked-summary") {
        const repo = url.searchParams.get("repo") ?? "";
        return blockedSummary({
          totals: { tasks: 1, prs: 0 },
          byReasonCode: [
            group(
              "main_red",
              1,
              repo === "org/b" ? 1 : 0,
              repo === "org/a"
                ? "2026-12-05T00:00:00Z"
                : "2026-12-02T00:00:00Z",
            ),
          ],
          bySession: [
            group("s1", 1, repo === "org/b" ? 1 : 0, "2026-12-02T00:00:00Z"),
          ],
          byRepo: [group(repo, 1, 0, "2026-12-02T00:00:00Z")],
          items: [item("task", `t-${repo}`, "2026-12-02T00:00:00Z", { repo })],
        });
      }
      return episodeSummary;
    });
    const r = await call({ repo: ["org/a", "org/b"] });
    const d = r.env.data;
    expect(
      urls
        .filter((u) => u.pathname === "/blocked-summary")
        .map((u) => u.searchParams.get("repo")),
    ).toEqual(["org/a", "org/b"]);
    expect(d.totals).toEqual({ tasks: 2, prs: 0 });
    expect(d.byReasonCode).toEqual([
      expect.objectContaining({
        key: "main_red",
        count: 3,
        tasks: 2,
        prs: 1,
        oldestBlockedAt: "2026-12-02T00:00:00Z",
      }),
    ]);
    expect(d.bySession).toEqual([
      expect.objectContaining({ key: "s1", count: 3, tasks: 2, prs: 1 }),
    ]);
    expect(d.byRepo.map((g: { key: string }) => g.key)).toEqual([
      "org/a",
      "org/b",
    ]);
    expect(d.tasks).toHaveLength(2);
  });

  it("orders merged groups and items oldest block first across repos", async () => {
    const { call } = await setup((url) => {
      if (url.pathname === "/blocked-summary") {
        const repo = url.searchParams.get("repo") ?? "";
        const a = repo === "org/a";
        const at = a ? "2026-12-05T00:00:00Z" : "2026-12-01T00:00:00Z";
        const code = a ? "needs_decision" : "main_red";
        return blockedSummary({
          totals: { tasks: 1, prs: 0 },
          byReasonCode: [group(code, 1, 0, at)],
          bySession: [group(a ? "s-a" : "s-b", 1, 0, at)],
          byRepo: [group(repo, 1, 0, at)],
          items: [
            item("task", `t-${repo}`, at, { repo, blockedReasonCode: code }),
          ],
        });
      }
      return episodeSummary;
    });
    const r = await call({ repo: ["org/a", "org/b"] });
    expect(r.isError).toBe(false);
    const d = r.env.data;
    const keys = (gs: { key: string }[]) => gs.map((g) => g.key);
    expect(keys(d.byReasonCode)).toEqual(["main_red", "needs_decision"]);
    expect(keys(d.bySession)).toEqual(["s-b", "s-a"]);
    expect(keys(d.byRepo)).toEqual(["org/b", "org/a"]);
    expect(d.tasks.map((t: { id: string }) => t.id)).toEqual([
      "t-org/b",
      "t-org/a",
    ]);
  });

  it("calls the episode summary once per repo with the default 30d window", async () => {
    const { call, urls } = await setup(upstream(blockedSummary()));
    const r = await call({ repo: ["org/a", "org/b"] });
    expect(r.isError).toBe(false);
    const calls = urls.filter((u) => u.pathname === "/block-episodes/summary");
    expect(calls.map((u) => u.searchParams.get("repo"))).toEqual([
      "org/a",
      "org/b",
    ]);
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

  it("notes that owner is not applied", async () => {
    const { call, urls } = await setup(upstream(blockedSummary()));
    const r = await call({ owner: "a@b.co" });
    expect(r.isError).toBe(false);
    expect(r.env.notes.join(" ")).toContain("`owner` is not applied");
    expect(urls.every((u) => !u.searchParams.has("owner"))).toBe(true);

    const none = await call({});
    expect(none.env.notes.join(" ")).not.toContain("`owner` is not applied");
  });

  it("describes the owner field as accepted but not applied", async () => {
    const { client } = await setup(upstream(blockedSummary()));
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "blocked_overview");
    expect(tool).toBeDefined();
    const props = tool?.inputSchema.properties as Record<
      string,
      { description?: string }
    >;
    const owner = props.owner;
    expect(owner.description).toContain("not applied");
    expect(owner.description).not.toContain("Applies to tasks");
  });
});
