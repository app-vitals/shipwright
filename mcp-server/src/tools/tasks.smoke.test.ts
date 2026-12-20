import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Envelope } from "../envelope.ts";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import { registry } from "./registry.ts";

type Handler = (url: URL) => unknown;

async function setup(handler: Handler) {
  const urls: URL[] = [];
  const fetchImpl = (async (input: string) => {
    const url = new URL(input);
    urls.push(url);
    const body = handler(url);
    if (body === 404 || body === 400) {
      return new Response("{}", { status: body });
    }
    return new Response(JSON.stringify(body));
  }) as unknown as typeof fetch;
  const server = createMcpServer({
    tools: registry,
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
    return {
      isError: !!r.isError,
      text: r.content[0].text,
      env: (r.isError ? null : JSON.parse(r.content[0].text)) as Envelope<
        Record<string, unknown>[]
      >,
    };
  };
  const taskCalls = () => urls.filter((u) => u.pathname === "/tasks");
  return { call, urls, taskCalls };
}

const task = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Task ${id}`,
  status: "blocked",
  session: "s1",
  repo: "org/r",
  hitl: false,
  updatedAt: "2026-12-01T00:00:00.000Z",
  secretInternal: "x",
  ...extra,
});

describe("tasks_list", () => {
  it("returns a session's blocked tasks and follows nextCursor across pages", async () => {
    const { call, taskCalls } = await setup((url) => {
      const cursor = url.searchParams.get("cursor");
      if (!cursor) {
        return { tasks: [task("a")], total: 2, nextCursor: "c2" };
      }
      return { tasks: [task("b")], total: 2, nextCursor: null };
    });
    const r = await call("tasks_list", { session: "s1", state: "blocked" });
    expect(r.isError).toBe(false);
    expect(r.env.data.map((t) => t.id)).toEqual(["a", "b"]);
    expect(r.env.data[0].secretInternal).toBeUndefined();
    expect(r.env.nextCursor).toBeNull();
    const calls = taskCalls();
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.searchParams.get("session")).toBe("s1");
      expect(c.searchParams.get("state")).toBe("blocked");
    }
    expect(calls[1].searchParams.get("cursor")).toBe("c2");
    expect(r.env.filters).toMatchObject({ session: "s1", state: "blocked" });
  });

  it("forwards blockedReasonCode upstream and passes the total through", async () => {
    const { call, taskCalls } = await setup(() => ({
      tasks: [task("a", { blockedReasonCode: "main_red" })],
      total: 1,
      nextCursor: null,
    }));
    const r = await call("tasks_list", { blockedReasonCode: "main_red" });
    expect(r.env.data.map((t) => t.id)).toEqual(["a"]);
    expect(r.env.total).toBe(1);
    for (const c of taskCalls()) {
      expect(c.searchParams.get("blockedReasonCode")).toBe("main_red");
    }
    expect(r.env.filters).toMatchObject({ blockedReasonCode: "main_red" });
  });

  it("falls back to filtering blockedReasonCode here when an older task store 400s on it", async () => {
    const { call, taskCalls } = await setup((url) => {
      if (url.searchParams.has("blockedReasonCode")) return 400;
      const cursor = url.searchParams.get("cursor");
      if (!cursor) {
        return {
          tasks: [
            task("a", { blockedReasonCode: "main_red" }),
            task("b", { blockedReasonCode: "needs_decision" }),
          ],
          total: 3,
          nextCursor: "c2",
        };
      }
      return {
        tasks: [task("c", { blockedReasonCode: "main_red" })],
        total: 3,
        nextCursor: null,
      };
    });
    const r = await call("tasks_list", { blockedReasonCode: "main_red" });
    expect(r.isError).toBe(false);
    expect(r.env.data.map((t) => t.id)).toEqual(["a", "c"]);
    expect(r.env.total).toBeNull();
    const calls = taskCalls();
    expect(calls).toHaveLength(3);
    expect(calls[0].searchParams.get("blockedReasonCode")).toBe("main_red");
    expect(calls[1].searchParams.has("blockedReasonCode")).toBe(false);
    expect(calls[2].searchParams.has("blockedReasonCode")).toBe(false);
  });

  it("surfaces a 400 that is not about blockedReasonCode", async () => {
    const { call, taskCalls } = await setup(() => 400);
    const r = await call("tasks_list", { session: "s1" });
    expect(r.isError).toBe(true);
    expect(taskCalls()).toHaveLength(1);
  });

  it("forwards blockedReasonCode with state=blocked", async () => {
    const { call, taskCalls } = await setup(() => ({
      tasks: [task("a", { blockedReasonCode: "gate" })],
      total: 1,
      nextCursor: null,
    }));
    const r = await call("tasks_list", {
      state: "blocked",
      blockedReasonCode: "gate",
    });
    expect(r.isError).toBe(false);
    const q = taskCalls()[0].searchParams;
    expect(q.get("state")).toBe("blocked");
    expect(q.get("blockedReasonCode")).toBe("gate");
    expect(r.env.total).toBe(1);
  });

  it("caps matches at limit with a truncated note", async () => {
    const { call } = await setup(() => ({
      tasks: [1, 2, 3, 4].map((n) =>
        task(`t${n}`, { blockedReasonCode: "main_red" }),
      ),
      total: 4,
      nextCursor: null,
    }));
    const r = await call("tasks_list", {
      blockedReasonCode: "main_red",
      limit: 2,
    });
    expect(r.env.data.map((t) => t.id)).toEqual(["t1", "t2"]);
    expect(r.env.truncated).toBe(true);
    expect(r.env.notes.join(" ")).toContain("showing the first 2");
  });

  it("stops at the page cap and hands back a resumable cursor", async () => {
    const { call, taskCalls } = await setup((url) => ({
      tasks: [task("x", { status: "blocked" })],
      nextCursor: `p${taskCallsLen(url)}`,
    }));
    function taskCallsLen(url: URL) {
      return url.searchParams.get("cursor") ?? "start";
    }
    const r = await call("tasks_list", { state: "ready", status: "pending" });
    expect(taskCalls()).toHaveLength(10);
    expect(r.env.data).toEqual([]);
    expect(r.env.truncated).toBe(true);
    expect(r.env.nextCursor).not.toBeNull();
    expect(r.env.notes.join(" ")).toContain("Stopped after 10 pages");
  });

  it("stops a plain paged listing once a page fills limit and hands back the cursor", async () => {
    const { call, taskCalls } = await setup((url) => {
      const cursor = url.searchParams.get("cursor");
      return cursor
        ? { tasks: [task("c"), task("d")], total: 6, nextCursor: "c3" }
        : { tasks: [task("a"), task("b")], total: 6, nextCursor: "c2" };
    });
    const r = await call("tasks_list", { session: "s1", limit: 2 });
    expect(r.isError).toBe(false);
    const calls = taskCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].searchParams.get("limit")).toBe("2");
    expect(calls[0].searchParams.has("cursor")).toBe(false);
    expect(r.env.data.map((t) => t.id)).toEqual(["a", "b"]);
    expect(r.env.nextCursor).toBe("c2");
    expect(r.env.total).toBe(6);
    expect(r.env.truncated).toBeUndefined();
    expect(r.env.notes).toEqual([]);
  });

  it("applies status and updatedSince here for unpaged blocked results", async () => {
    const { call, taskCalls } = await setup(() => ({
      tasks: [
        task("old", { updatedAt: "2026-01-01T00:00:00.000Z" }),
        task("new", { updatedAt: "2026-12-10T00:00:00.000Z" }),
      ],
      nextCursor: null,
    }));
    const r = await call("tasks_list", {
      state: "blocked",
      status: "blocked",
      updatedSince: "2026-12-01T00:00:00.000Z",
    });
    expect(r.env.data.map((t) => t.id)).toEqual(["new"]);
    const q = taskCalls()[0].searchParams;
    expect(q.has("status")).toBe(false);
    expect(q.has("updatedSince")).toBe(false);
  });

  it("applies status here for unpaged ready results", async () => {
    const { call, taskCalls } = await setup(() => ({
      tasks: [
        task("p", { status: "pending" }),
        task("w", { status: "in_progress" }),
      ],
      nextCursor: null,
    }));
    const r = await call("tasks_list", { state: "ready", status: "pending" });
    expect(r.env.data.map((t) => t.id)).toEqual(["p"]);
    const q = taskCalls()[0].searchParams;
    expect(q.get("state")).toBe("ready");
    expect(q.has("status")).toBe(false);
  });

  it("forwards status and updatedSince upstream for paged listings", async () => {
    const { call, taskCalls } = await setup(() => ({
      tasks: [task("a", { status: "pr_open" })],
      nextCursor: null,
    }));
    const r = await call("tasks_list", {
      status: "pr_open",
      updatedSince: "2026-12-01T00:00:00.000Z",
    });
    expect(r.isError).toBe(false);
    const q = taskCalls()[0].searchParams;
    expect(q.get("status")).toBe("pr_open");
    expect(q.get("updatedSince")).toBe("2026-12-01T00:00:00.000Z");
  });

  it("passes the upstream total through for an unfiltered listing", async () => {
    const { call } = await setup(() => ({
      tasks: [task("a")],
      total: 42,
      nextCursor: null,
    }));
    const r = await call("tasks_list", { session: "s1" });
    expect(r.env.total).toBe(42);
  });

  it("sends owner and notes an unavailable owner lookup", async () => {
    const { call, taskCalls } = await setup(() => ({
      tasks: [],
      nextCursor: null,
      ownerLookup: "unavailable",
    }));
    const r = await call("tasks_list", { owner: "a@b.co" });
    expect(taskCalls()[0].searchParams.get("owner")).toBe("a@b.co");
    expect(r.env.notes.join(" ")).toContain("could not resolve owner");
    expect(r.env.notes.join(" ")).toContain("does not mean");
  });

  it("refuses owner me and sends repeated repo params", async () => {
    const { call, taskCalls } = await setup(() => ({
      tasks: [],
      nextCursor: null,
    }));
    const me = await call("tasks_list", { owner: "me" });
    expect(me.isError).toBe(true);
    expect(taskCalls()).toHaveLength(0);
    await call("tasks_list", { repo: ["o/a", "o/b"], hitl: true });
    const q = taskCalls()[0].searchParams;
    expect(q.getAll("repo")).toEqual(["o/a", "o/b"]);
    expect(q.get("hitl")).toBe("true");
  });

  it("sends limit and a caller cursor with state=ready and returns nextCursor", async () => {
    const { call, taskCalls } = await setup(() => ({
      tasks: [
        task("a", { status: "pending" }),
        task("b", { status: "pending" }),
      ],
      total: 5,
      nextCursor: "c3",
    }));
    const r = await call("tasks_list", {
      state: "ready",
      cursor: "c",
      limit: 2,
    });
    expect(r.isError).toBe(false);
    const q = taskCalls()[0].searchParams;
    expect(q.get("state")).toBe("ready");
    expect(q.get("cursor")).toBe("c");
    expect(q.get("limit")).toBe("2");
    expect(taskCalls()).toHaveLength(1);
    expect(r.env.data.map((t) => t.id)).toEqual(["a", "b"]);
    expect(r.env.nextCursor).toBe("c3");
    expect(r.env.total).toBe(5);
  });

  it("resolves account names to accountId", async () => {
    const { call, taskCalls } = await setup((url) =>
      url.pathname === "/metrics/accounts"
        ? { accounts: [{ id: "a1", name: "Acme" }] }
        : { tasks: [], nextCursor: null },
    );
    const r = await call("tasks_list", { account: "acme" });
    expect(taskCalls()[0].searchParams.get("accountId")).toBe("a1");
    expect(r.env.filters.account).toEqual({ id: "a1", name: "Acme" });
  });
});

describe("task_get", () => {
  const fixture = (url: URL): unknown => {
    const p = url.pathname;
    if (p === "/tasks/t1") {
      return task("t1", {
        createdAt: "2026-11-01T00:00:00.000Z",
        pr: 7,
        dependencies: ["t0"],
        blockedBy: [{ type: "dependency", id: "t0", status: "pending" }],
      });
    }
    if (p === "/tasks/missing") return 404;
    if (p === "/tasks/t1/events") {
      return url.searchParams.get("cursor")
        ? {
            events: [
              { at: "2026-11-03", field: "status", newValue: "blocked" },
            ],
            nextCursor: null,
          }
        : {
            events: [
              { at: "2026-11-01", field: "status", newValue: "pending" },
              { at: "2026-11-02", field: "status", newValue: "in_progress" },
            ],
            nextCursor: "e2",
          };
    }
    if (p === "/block-episodes") {
      // Emulates the upstream subject filter; newest first.
      const kind = url.searchParams.get("subjectKind");
      const sid = url.searchParams.get("subjectId");
      const all = [
        { subjectKind: "task", subjectId: "t1", reasonCode: "late" },
        { subjectKind: "task", subjectId: "other", reasonCode: "x" },
        { subjectKind: "pull_request", subjectId: "t1", reasonCode: "y" },
        { subjectKind: "task", subjectId: "t1", reasonCode: "early" },
      ];
      return {
        episodes: all.filter(
          (e) =>
            (!kind || e.subjectKind === kind) && (!sid || e.subjectId === sid),
        ),
        nextCursor: null,
      };
    }
    if (p === "/prs") {
      return {
        prs: [
          { id: "p1", repo: "org/r", prNumber: 7, state: "open", extra: 1 },
        ],
      };
    }
    return {};
  };

  it("returns the task, ordered events, episodes, blockers and PR", async () => {
    const { call, urls } = await setup(fixture);
    const r = await call("task_get", { id: "t1" });
    expect(r.isError).toBe(false);
    const d = r.env.data as unknown as {
      task: Record<string, unknown>;
      events: { at: string }[];
      blockEpisodes: { reasonCode: string }[];
      dependencies: string[];
      blockers: unknown[];
      pullRequest: Record<string, unknown>;
    };
    expect(d.task.id).toBe("t1");
    expect(d.task.blockedBy).toBeUndefined();
    expect(d.events.map((e) => e.at)).toEqual([
      "2026-11-01",
      "2026-11-02",
      "2026-11-03",
    ]);
    expect(d.blockEpisodes.map((e) => e.reasonCode)).toEqual(["early", "late"]);
    expect(d.dependencies).toEqual(["t0"]);
    expect(d.blockers).toEqual([
      { type: "dependency", id: "t0", status: "pending" },
    ]);
    expect(d.pullRequest.prNumber).toBe(7);
    expect(d.pullRequest.extra).toBeUndefined();
    const prs = urls.find((u) => u.pathname === "/prs");
    expect(prs?.searchParams.get("prNumber")).toBe("7");
    const eps = urls.find((u) => u.pathname === "/block-episodes");
    expect(eps?.searchParams.get("subjectKind")).toBe("task");
    expect(eps?.searchParams.get("subjectId")).toBe("t1");
    expect(eps?.searchParams.has("repo")).toBe(false);
    expect(eps?.searchParams.has("from")).toBe(false);
  });

  it("notes that later events are missing when the events cap is hit", async () => {
    let page = 0;
    const { call, urls } = await setup((url) =>
      url.pathname === "/tasks/t1/events"
        ? {
            events: [{ at: `2026-11-${++page}`, field: "status" }],
            nextCursor: `e${page}`,
          }
        : fixture(url),
    );
    const r = await call("task_get", { id: "t1" });
    expect(r.isError).toBe(false);
    const d = r.env.data as unknown as { events: { at: string }[] };
    expect(d.events).toHaveLength(10);
    expect(d.events[0].at).toBe("2026-11-1");
    expect(urls.filter((u) => u.pathname === "/tasks/t1/events")).toHaveLength(
      10,
    );
    const notes = r.env.notes.join(" ");
    expect(notes).toContain("Events stopped after 10 pages (10 events");
    expect(notes).toContain("later ones follow in the task store");
    expect(notes).not.toContain("older ones");
  });

  it("returns a clear error for an unknown task", async () => {
    const { call } = await setup(fixture);
    const r = await call("task_get", { id: "missing" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('No task with id "missing"');
  });
});
