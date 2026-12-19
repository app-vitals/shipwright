import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import { MAX_PAGES } from "./blocked-overview.ts";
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
  return { call, urls };
}

const task = (id: string, code: string | null, at: string, extra = {}) => ({
  id,
  title: id,
  status: "blocked",
  session: "s1",
  repo: "org/r",
  blockedReasonCode: code,
  blockedAt: at,
  ...extra,
});
const pr = (n: number, code: string | null, at: string) => ({
  id: `pr${n}`,
  repo: "org/r",
  prNumber: n,
  blockedReasonCode: code,
  blockedAt: at,
});

const summary = {
  byReasonCode: [{ key: "main_red", episodes: 2 }],
  byResolver: [],
};

describe("blocked_overview", () => {
  it("groups by blockedReasonCode, oldest block first, across PR pages", async () => {
    const { call, urls } = await setup((url) => {
      if (url.pathname === "/tasks") {
        return {
          tasks: [
            task("t1", "needs_decision", "2026-12-05T00:00:00Z"),
            task("t2", "main_red", "2026-12-03T00:00:00Z"),
          ],
        };
      }
      if (url.pathname === "/prs") {
        return url.searchParams.get("cursor")
          ? {
              prs: [pr(2, "main_red", "2026-12-01T00:00:00Z")],
              nextCursor: null,
            }
          : {
              prs: [pr(1, "needs_decision", "2026-12-04T00:00:00Z")],
              nextCursor: "c2",
            };
      }
      return summary;
    });
    const r = await call({ repo: ["org/r"] });
    expect(r.isError).toBe(false);
    const d = r.env.data;
    expect(d.totals).toEqual({ tasks: 2, prs: 2 });
    // main_red holds the oldest block (PR 2, Dec 1) so it leads.
    expect(d.byReasonCode.map((g: { key: string }) => g.key)).toEqual([
      "main_red",
      "needs_decision",
    ]);
    expect(d.byReasonCode[0]).toMatchObject({
      count: 2,
      tasks: 1,
      prs: 1,
      oldestBlockedAt: "2026-12-01T00:00:00Z",
    });
    expect(d.tasks.map((t: { id: string }) => t.id)).toEqual(["t2", "t1"]);
    expect(d.bySession[0].key).toBe("(no session)");
    expect(d.byRepo[0]).toMatchObject({ key: "org/r", count: 4 });
    expect(d.episodeSummary[0]).toMatchObject({
      repo: "org/r",
      byReasonCode: summary.byReasonCode,
    });
    expect(r.env.truncated).toBeUndefined();
    expect(urls.filter((u) => u.pathname === "/prs")).toHaveLength(2);
    const tasksCall = urls.find((u) => u.pathname === "/tasks");
    expect(tasksCall?.searchParams.get("state")).toBe("blocked");
  });

  it("sets a note and truncated when the PR page cap is hit", async () => {
    let prCalls = 0;
    const { call } = await setup((url) => {
      if (url.pathname === "/tasks") return { tasks: [] };
      if (url.pathname === "/prs") {
        prCalls++;
        return {
          prs: [pr(prCalls, "main_red", "2026-12-01T00:00:00Z")],
          nextCursor: `c${prCalls + 1}`,
        };
      }
      return summary;
    });
    const r = await call({});
    expect(prCalls).toBe(MAX_PAGES);
    expect(r.env.truncated).toBe(true);
    expect(r.env.data.totals.prs).toBe(MAX_PAGES);
    expect(r.env.notes.join(" ")).toContain(`after ${MAX_PAGES} pages`);
  });

  it("limits PRs to the session's tasks and notes that owner is tasks-only", async () => {
    const { call, urls } = await setup((url) => {
      if (url.pathname === "/tasks") {
        return url.searchParams.get("fields")
          ? { tasks: [{ id: "t1", repo: "org/r", pr: 1 }], nextCursor: null }
          : { tasks: [task("t1", "main_red", "2026-12-03T00:00:00Z")] };
      }
      if (url.pathname === "/prs") {
        return {
          prs: [
            pr(1, "main_red", "2026-12-01T00:00:00Z"),
            pr(9, "main_red", "2026-12-02T00:00:00Z"),
          ],
          nextCursor: null,
        };
      }
      return summary;
    });
    const r = await call({ session: "s1", owner: "a@b.co" });
    expect(r.env.data.prs.map((p: { prNumber: number }) => p.prNumber)).toEqual(
      [1],
    );
    expect(r.env.notes.join(" ")).toContain("owner");
    const prsCall = urls.find((u) => u.pathname === "/prs");
    expect(prsCall?.searchParams.has("session")).toBe(false);
    expect(prsCall?.searchParams.has("owner")).toBe(false);
  });
});
