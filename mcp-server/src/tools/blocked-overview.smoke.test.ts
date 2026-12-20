import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import { MAX_PAGES, MAX_TASK_LOOKUPS } from "./blocked-overview.ts";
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

const task = (
  id: string,
  code: string | null,
  at: string | null,
  extra: Record<string, unknown> = {},
) => ({
  id,
  title: id,
  status: "blocked",
  session: "s1",
  repo: "org/r",
  blockedReasonCode: code,
  blockedAt: at,
  ...extra,
});
const pr = (
  n: number,
  code: string | null,
  at: string | null,
  extra: Record<string, unknown> = {},
) => ({
  id: `pr${n}`,
  repo: "org/r",
  prNumber: n,
  blocked: true,
  blockedReasonCode: code,
  blockedAt: at,
  ...extra,
});
const episode = (prId: string, startTime: string, reasonCode = "main_red") => ({
  id: `ep-${prId}`,
  subjectKind: "pull_request",
  subjectId: prId,
  repo: "org/r",
  reasonCode,
  startTime,
  endTime: null,
});

const summary = {
  byReasonCode: [{ key: "main_red", episodes: 2 }],
  byResolver: [],
};

describe("blocked_overview", () => {
  it("groups by blockedReasonCode, oldest block first, across PR pages", async () => {
    const { call, urls } = await setup((url) => {
      if (url.pathname === "/tasks") {
        const n = url.searchParams.get("pr");
        if (n) {
          return {
            tasks: [
              { id: `tp${n}`, repo: "org/r", pr: Number(n), session: "s2" },
            ],
          };
        }
        return {
          tasks: [
            task("t1", "needs_decision", "2026-12-05T00:00:00Z"),
            task("t2", "main_red", "2026-12-03T00:00:00Z"),
          ],
        };
      }
      if (url.pathname === "/block-episodes") {
        return {
          episodes: [
            episode("pr1", "2026-12-04T00:00:00Z"),
            episode("pr2", "2026-12-01T00:00:00Z"),
          ],
          nextCursor: null,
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
    // Each PR takes its linked task's session (looked up by repo#pr).
    expect(d.bySession.map((g: { key: string }) => g.key)).toEqual([
      "s2",
      "s1",
    ]);
    expect(d.bySession[0]).toMatchObject({ tasks: 0, prs: 2 });
    expect(d.prs.map((p: { session: string }) => p.session)).toEqual([
      "s2",
      "s2",
    ]);
    expect(d.byRepo[0]).toMatchObject({ key: "org/r", count: 4 });
    expect(d.episodeSummary[0]).toMatchObject({
      repo: "org/r",
      byReasonCode: summary.byReasonCode,
    });
    expect(r.env.truncated).toBeUndefined();
    const prCalls = urls.filter((u) => u.pathname === "/prs");
    expect(prCalls).toHaveLength(2);
    for (const u of prCalls) {
      expect(u.searchParams.get("blocked")).toBe("true");
      expect(u.searchParams.getAll("repo")).toEqual(["org/r"]);
    }
    expect(r.env.notes.join(" ")).not.toContain("no open block episode");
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
    expect(r.env.data.prs[0].session).toBe("s1");
    expect(r.env.data.bySession).toEqual([
      expect.objectContaining({ key: "s1", tasks: 1, prs: 1 }),
    ]);
    const ownerNote =
      "`owner` was applied to tasks only; PRs are not filtered by owner.";
    expect(r.env.notes).toContain(ownerNote);
    const prsCall = urls.find((u) => u.pathname === "/prs");
    expect(prsCall?.searchParams.has("session")).toBe(false);
    expect(prsCall?.searchParams.has("owner")).toBe(false);

    const noOwner = await call({ session: "s1" });
    expect(noOwner.env.notes).not.toContain(ownerNote);
  });

  it("dates a PR block from its open episode, not the stale PR blockedAt", async () => {
    const { call } = await setup((url) => {
      if (url.pathname === "/tasks") return { tasks: [] };
      if (url.pathname === "/prs") {
        return {
          prs: [
            // Re-blocked: stale blockedAt from an old skip auto-block.
            pr(1, "main_red", "2026-10-01T00:00:00Z"),
            // CI-blocked: never had blockedAt written.
            pr(2, null, null),
            // No open episode: falls back to the record.
            pr(3, "needs_decision", "2026-12-05T00:00:00Z"),
          ],
          nextCursor: null,
        };
      }
      if (url.pathname === "/block-episodes") {
        expect(url.searchParams.get("state")).toBe("open");
        return {
          episodes: [
            episode("pr1", "2026-12-10T00:00:00Z"),
            episode("pr2", "2026-12-02T00:00:00Z", "ci_red"),
            { ...episode("t9", "2026-11-01T00:00:00Z"), subjectKind: "task" },
          ],
          nextCursor: null,
        };
      }
      return summary;
    });
    const r = await call({ repo: ["org/r"] });
    const d = r.env.data;
    expect(
      d.prs.map((p: { prNumber: number; blockedAt: string }) => [
        p.prNumber,
        p.blockedAt,
      ]),
    ).toEqual([
      [2, "2026-12-02T00:00:00Z"],
      [3, "2026-12-05T00:00:00Z"],
      [1, "2026-12-10T00:00:00Z"],
    ]);
    expect(d.prs[0].blockedReasonCode).toBe("ci_red");
    expect(r.env.notes.join(" ")).toContain(
      "1 blocked PR(s) have no open block episode",
    );
  });

  it("drops PRs blocked only via a listed task and inherits from an unlisted one", async () => {
    const { call } = await setup((url) => {
      if (url.pathname === "/tasks") {
        if (url.searchParams.get("pr") === "2") {
          return {
            tasks: [
              {
                id: "t2",
                repo: "org/r",
                pr: 2,
                session: "s2",
                status: "blocked",
                blockedReasonCode: "needs_decision",
                blockedAt: "2026-12-02T00:00:00Z",
              },
            ],
          };
        }
        return {
          tasks: [task("t1", "main_red", "2026-12-03T00:00:00Z", { pr: 1 })],
        };
      }
      if (url.pathname === "/prs") {
        return {
          prs: [
            pr(1, null, null, { blocked: false, taskId: "t1" }),
            pr(2, null, null, { blocked: false }),
          ],
          nextCursor: null,
        };
      }
      if (url.pathname === "/block-episodes") {
        throw new Error("no PR is blocked on its own");
      }
      return summary;
    });
    const r = await call({ repo: ["org/r"] });
    expect(r.isError).toBe(false);
    const d = r.env.data;
    expect(d.totals).toEqual({ tasks: 1, prs: 1 });
    expect(d.prs).toEqual([
      expect.objectContaining({
        prNumber: 2,
        session: "s2",
        blockedVia: "task",
        blockedReasonCode: "needs_decision",
        blockedAt: "2026-12-02T00:00:00Z",
      }),
    ]);
    expect(
      d.byReasonCode.find((g: { key: string }) => g.key === "(none)"),
    ).toBeUndefined();
    expect(d.byRepo[0]).toMatchObject({ key: "org/r", count: 2 });
    expect(r.env.notes.join(" ")).toContain("counted once, under the task");
  });

  it("lets a blocked linked task win the repo#pr link over a done one", async () => {
    const { call } = await setup((url) => {
      if (url.pathname === "/tasks") {
        if (url.searchParams.get("pr") === "2") {
          return {
            tasks: [
              {
                id: "tdone",
                repo: "org/r",
                pr: 2,
                session: "s-done",
                status: "done",
                blockedReasonCode: "main_red",
                blockedAt: "2026-12-01T00:00:00Z",
              },
              {
                id: "tblocked",
                repo: "org/r",
                pr: 2,
                session: "s-blocked",
                status: "blocked",
                blockedReasonCode: "needs_decision",
                blockedAt: "2026-12-02T00:00:00Z",
              },
            ],
          };
        }
        return { tasks: [] };
      }
      if (url.pathname === "/prs") {
        return {
          prs: [pr(2, null, null, { blocked: false })],
          nextCursor: null,
        };
      }
      if (url.pathname === "/block-episodes") {
        throw new Error("no PR is blocked on its own");
      }
      return summary;
    });
    const r = await call({ repo: ["org/r"] });
    expect(r.isError).toBe(false);
    expect(r.env.data.prs).toEqual([
      expect.objectContaining({
        prNumber: 2,
        session: "s-blocked",
        blockedVia: "task",
        blockedReasonCode: "needs_decision",
        blockedAt: "2026-12-02T00:00:00Z",
      }),
    ]);
  });

  it("calls the episode summary once per repo with the default 30d window", async () => {
    const { call, urls } = await setup((url) => {
      if (url.pathname === "/tasks") return { tasks: [] };
      if (url.pathname === "/prs") return { prs: [], nextCursor: null };
      return summary;
    });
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
    expect(
      r.env.data.episodeSummary.map((e: { repo: string }) => e.repo),
    ).toEqual(["org/a", "org/b"]);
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
      const { call, urls } = await setup((url) => {
        if (url.pathname === "/tasks") return { tasks: [] };
        if (url.pathname === "/prs") return { prs: [], nextCursor: null };
        return summary;
      });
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

  it("counts HITL and dependency-blocked tasks that state=blocked returns", async () => {
    const { call } = await setup((url) => {
      if (url.pathname === "/tasks") {
        return {
          tasks: [
            task("t1", "main_red", "2026-12-03T00:00:00Z"),
            task("t2", null, null, {
              status: "pending",
              hitl: true,
              blockedBy: [{ type: "hitl" }],
            }),
            task("t3", null, null, {
              status: "in_progress",
              blockedBy: [{ type: "dependency", id: "t0", status: "pending" }],
            }),
          ],
        };
      }
      if (url.pathname === "/prs") return { prs: [], nextCursor: null };
      return summary;
    });
    const r = await call({});
    const d = r.env.data;
    expect(d.totals).toEqual({ tasks: 3, prs: 0 });
    expect(d.tasks.map((t: { id: string }) => t.id)).toEqual([
      "t1",
      "t2",
      "t3",
    ]);
    expect(d.tasks[2]).toMatchObject({
      status: "in_progress",
      blockedBy: [{ type: "dependency", id: "t0", status: "pending" }],
    });
    expect(d.bySession).toEqual([
      expect.objectContaining({ key: "s1", tasks: 3 }),
    ]);
    expect(
      d.byReasonCode.find((g: { key: string }) => g.key === "(none)"),
    ).toMatchObject({ tasks: 2 });
  });

  it("passes the resolved accountId on every upstream call", async () => {
    const { call, urls } = await setup((url) => {
      if (url.pathname === "/metrics/accounts") {
        return { accounts: [{ id: "a1", name: "Acme" }] };
      }
      if (url.pathname === "/tasks") {
        if (url.searchParams.get("pr")) return { tasks: [] };
        if (url.searchParams.get("fields")) {
          return {
            tasks: [{ id: "t1", repo: "org/r", pr: 1 }],
            nextCursor: null,
          };
        }
        return { tasks: [task("t1", "main_red", "2026-12-03T00:00:00Z")] };
      }
      if (url.pathname === "/prs") {
        return {
          prs: [pr(1, "main_red", "2026-12-01T00:00:00Z")],
          nextCursor: null,
        };
      }
      if (url.pathname === "/block-episodes") {
        return {
          episodes: [episode("pr1", "2026-12-01T00:00:00Z")],
          nextCursor: null,
        };
      }
      return summary;
    });
    // Without session: the blocked list, PR pages, per-PR lookups, episodes.
    const r = await call({ account: "acme", repo: ["org/r"] });
    expect(r.isError).toBe(false);
    expect(r.env.filters.account).toEqual({ id: "a1", name: "Acme" });
    // With session: the session task reader too.
    const s = await call({ account: "acme", repo: ["org/r"], session: "s1" });
    expect(s.isError).toBe(false);
    const upstream = urls.filter((u) => u.pathname !== "/metrics/accounts");
    for (const path of [
      "/tasks",
      "/prs",
      "/block-episodes",
      "/block-episodes/summary",
    ]) {
      const calls = upstream.filter((u) => u.pathname === path);
      expect(calls.length).toBeGreaterThan(0);
      for (const u of calls) expect(u.searchParams.get("accountId")).toBe("a1");
    }
    const sessionCall = upstream.find(
      (u) =>
        u.pathname === "/tasks" &&
        u.searchParams.get("session") === "s1" &&
        u.searchParams.has("fields"),
    );
    expect(sessionCall?.searchParams.get("accountId")).toBe("a1");
    const lookupCall = upstream.find(
      (u) => u.pathname === "/tasks" && u.searchParams.has("pr"),
    );
    // t1 carries no pr, so PR 1 is looked up by repo#pr (without session).
    expect(lookupCall?.searchParams.get("accountId")).toBe("a1");
  });

  it("passes owner on the blocked-task call and notes an unavailable owner lookup", async () => {
    const { call, urls } = await setup((url) => {
      if (url.pathname === "/tasks") {
        return { tasks: [], ownerLookup: "unavailable" };
      }
      if (url.pathname === "/prs") return { prs: [], nextCursor: null };
      return summary;
    });
    const r = await call({ owner: "a@b.co" });
    expect(r.isError).toBe(false);
    const blockedCall = urls.find(
      (u) =>
        u.pathname === "/tasks" && u.searchParams.get("state") === "blocked",
    );
    expect(blockedCall?.searchParams.get("owner")).toBe("a@b.co");
    expect(r.env.notes.join(" ")).toContain('could not resolve owner "a@b.co"');

    const ok = await setup((url) => {
      if (url.pathname === "/tasks") return { tasks: [], ownerLookup: "ok" };
      if (url.pathname === "/prs") return { prs: [], nextCursor: null };
      return summary;
    });
    const r2 = await ok.call({ owner: "a@b.co" });
    expect(r2.env.notes.join(" ")).not.toContain("could not resolve owner");
  });

  it("passes session and repo on the blocked-task call", async () => {
    const { call, urls } = await setup((url) => {
      if (url.pathname === "/tasks") return { tasks: [], nextCursor: null };
      if (url.pathname === "/prs") return { prs: [], nextCursor: null };
      return summary;
    });
    const r = await call({ session: "s1", repo: ["org/r"] });
    expect(r.isError).toBe(false);
    const blockedCall = urls.find(
      (u) =>
        u.pathname === "/tasks" && u.searchParams.get("state") === "blocked",
    );
    expect(blockedCall).toBeDefined();
    expect(blockedCall?.searchParams.get("session")).toBe("s1");
    expect(blockedCall?.searchParams.getAll("repo")).toEqual(["org/r"]);
  });

  it("caps per-PR linked-task lookups and notes the rest", async () => {
    const extra = 3;
    const { call, urls } = await setup((url) => {
      if (url.pathname === "/tasks") return { tasks: [] };
      if (url.pathname === "/prs") {
        return {
          prs: Array.from({ length: MAX_TASK_LOOKUPS + extra }, (_, i) =>
            pr(i + 1, "main_red", "2026-12-01T00:00:00Z"),
          ),
          nextCursor: null,
        };
      }
      if (url.pathname === "/block-episodes") {
        return { episodes: [], nextCursor: null };
      }
      return summary;
    });
    const r = await call({ repo: ["org/r"] });
    const lookups = urls.filter(
      (u) => u.pathname === "/tasks" && u.searchParams.has("pr"),
    );
    expect(lookups).toHaveLength(MAX_TASK_LOOKUPS);
    expect(r.env.truncated).toBe(true);
    expect(r.env.notes.join(" ")).toContain(`${extra} more`);
    expect(r.env.data.totals.prs).toBe(MAX_TASK_LOOKUPS + extra);
  });

  it("stops the session task reader at the page cap", async () => {
    let sessionPages = 0;
    const { call } = await setup((url) => {
      if (url.pathname === "/tasks") {
        if (url.searchParams.get("fields")) {
          sessionPages++;
          return {
            tasks: [{ id: `x${sessionPages}`, repo: "org/r", pr: 1 }],
            nextCursor: `c${sessionPages + 1}`,
          };
        }
        return { tasks: [] };
      }
      if (url.pathname === "/prs") return { prs: [], nextCursor: null };
      return summary;
    });
    const r = await call({ session: "s1" });
    expect(sessionPages).toBe(MAX_PAGES);
    expect(r.env.truncated).toBe(true);
    expect(r.env.notes.join(" ")).toContain(
      `Stopped reading the session's tasks after ${MAX_PAGES} pages`,
    );
  });

  it("stops the open-episode reader at the page cap", async () => {
    let episodePages = 0;
    const { call } = await setup((url) => {
      if (url.pathname === "/tasks") {
        return url.searchParams.get("pr")
          ? { tasks: [{ id: "tp1", repo: "org/r", pr: 1, session: "s1" }] }
          : { tasks: [] };
      }
      if (url.pathname === "/prs") {
        return {
          prs: [pr(1, "main_red", "2026-12-01T00:00:00Z")],
          nextCursor: null,
        };
      }
      if (url.pathname === "/block-episodes") {
        episodePages++;
        return { episodes: [], nextCursor: `e${episodePages + 1}` };
      }
      return summary;
    });
    const r = await call({ repo: ["org/r"] });
    expect(episodePages).toBe(MAX_PAGES);
    expect(r.env.truncated).toBe(true);
    expect(r.env.notes.join(" ")).toContain(
      `Stopped reading open block episodes after ${MAX_PAGES} pages`,
    );
  });
});
