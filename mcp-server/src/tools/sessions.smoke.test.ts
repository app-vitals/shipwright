import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../mcp-server.ts";
import { fakeContext } from "../testing.ts";
import type { ToolContext } from "./registry.ts";
import { sessionGet, sessionsList } from "./sessions.ts";

const session = (over: Record<string, unknown>) => ({
  slug: "s",
  accountId: "a1",
  title: "T",
  state: "active",
  waitingSince: null,
  lastActivityAt: "2026-01-01T00:00:00.000Z",
  counts: { total: 2, open: 1, closed: 1 },
  repos: ["org/r"],
  waitingTasks: [],
  documents: [],
  ...over,
});

const SESSIONS = [
  session({ slug: "alpha", accountId: "a1" }),
  session({ slug: "beta", accountId: "a2", state: "waiting" }),
  session({ slug: "shared", accountId: "a1" }),
  session({ slug: "shared", accountId: "a2" }),
];

// Detail-only session whose open-task page has a next cursor.
const PAGING_SESSIONS = [
  session({ slug: "endless", accountId: "a1" }),
  session({ slug: "waits", accountId: "a1" }),
];

interface Opts {
  ownerLookup?: "ok" | "unavailable";
  identity?: ToolContext["identity"];
}

async function setup(opts: Opts = {}) {
  const requests: URL[] = [];
  const fetchImpl = (async (input: string) => {
    const url = new URL(input);
    requests.push(url);
    const json = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), { status });
    if (url.hostname === "metrics.test") {
      return json({
        accounts: [
          { id: "a1", name: "Acme" },
          { id: "a2", name: "Beta Co" },
        ],
      });
    }
    const p = url.pathname;
    if (p === "/sessions") {
      const acct = url.searchParams.get("accountId");
      const state = url.searchParams.get("state");
      let rows = SESSIONS.filter((s) => !acct || s.accountId === acct);
      const q = url.searchParams.get("q");
      if (q) rows = rows.filter((s) => s.slug.includes(q));
      if (state && state !== "all")
        rows = rows.filter((s) => s.state === state);
      // An unresolved owner filters on a no-match id upstream, so nothing matches.
      if (url.searchParams.has("owner") && opts.ownerLookup === "unavailable")
        rows = [];
      // A `cursor=c1` request gets a later page with its own envelope, so the
      // paging pass-through is pinned; every other request keeps the defaults.
      const paged = url.searchParams.get("cursor") === "c1";
      const body: Record<string, unknown> = {
        sessions: rows,
        total: paged ? 40 : rows.length,
        limit: 25,
        nextCursor: paged ? "c2" : null,
      };
      if (url.searchParams.has("owner") && opts.ownerLookup) {
        body.ownerLookup = opts.ownerLookup;
      }
      return json(body);
    }
    if (p.startsWith("/sessions/")) {
      // Like the real store, the slug lookup ignores case.
      const slug = decodeURIComponent(p.split("/")[2] ?? "").toLowerCase();
      const acct = url.searchParams.get("accountId");
      const matches = [...SESSIONS, ...PAGING_SESSIONS].filter(
        (s) => s.slug.toLowerCase() === slug,
      );
      if (matches.length === 0) return json({ error: "nf" }, 404);
      if (!acct && matches.length > 1) {
        return json({ error: "several", accountIds: ["a1", "a2"] }, 422);
      }
      const hit = matches.find((s) => !acct || s.accountId === acct);
      if (!hit) return json({ error: "nf" }, 404);
      return json({
        ...hit,
        taskCounts: { blocked: 1, pending: 1, pr_open: 1, merged: 1 },
        prs: [
          {
            repo: "org/r",
            prNumber: 6,
            state: "merged",
            perfectPr: "perfect",
            strictPerfect: true,
            missedParts: [],
          },
          {
            repo: "org/r",
            prNumber: 7,
            state: "open",
            perfectPr: null,
            strictPerfect: null,
            missedParts: [],
          },
        ],
        waitingTasks: [
          { id: "t-blk", kind: "blocked", title: "Blocked one" },
          { id: "t-hitl", kind: "hitl", title: "Human one" },
        ],
        documents: [
          {
            kind: "spec",
            number: 1,
            path: "p/SPEC-0001.md",
            repo: "org/r",
            updatedAt: "2026-01-01T00:00:00.000Z",
            prState: "merged",
          },
        ],
      });
    }
    if (p === "/tasks") {
      // Like the real store, return only `id` plus the fields named in `?fields=`.
      const fields = (url.searchParams.get("fields") ?? "").split(",");
      const project = (t: Record<string, unknown>) =>
        Object.fromEntries(
          Object.entries(t).filter(([k]) => k === "id" || fields.includes(k)),
        );
      // Like the real store, filter on `session` and `accountId` when given;
      // the off-scope rows below must never reach `session_get`'s output.
      const session = url.searchParams.get("session");
      const acct = url.searchParams.get("accountId");
      const all: Record<string, unknown>[] = [
        {
          id: "t-blk",
          session: "alpha",
          accountId: "a1",
          title: "Blocked one",
          status: "blocked",
          assignee: null,
          hitl: false,
          blockedReason: "waiting on API",
          blockedReasonCode: "needs_decision",
          blockedAt: "2026-01-02T00:00:00.000Z",
          blockedBy: ["t-dep"],
          blockState: "blocked",
          pr: null,
          repo: "org/r",
        },
        {
          id: "t-hitl",
          session: "alpha",
          accountId: "a1",
          title: "Human one",
          status: "pending",
          assignee: "me@x.io",
          hitl: true,
          blockedReason: "rotate key",
          blockedReasonCode: "hitl",
          blockedAt: "2026-01-03T00:00:00.000Z",
          blockedBy: [],
          pr: null,
          repo: "org/r",
        },
        {
          id: "t-wait",
          session: "waits",
          accountId: "a1",
          title: "Queued",
          status: "pending",
          hitl: false,
          blockedBy: [{ type: "dependency", id: "t-pr", status: "pr_open" }],
          blockState: "waiting_on_dependency",
          repo: "org/r",
        },
        {
          id: "t-pr",
          session: "alpha",
          accountId: "a1",
          title: "In review",
          status: "pr_open",
          hitl: false,
          pr: 7,
          repo: "org/r",
          blockedBy: [],
        },
        {
          id: "t-done",
          session: "alpha",
          accountId: "a1",
          title: "Done",
          status: "merged",
          pr: 6,
          repo: "org/r",
          blockedBy: [],
        },
        {
          id: "t-other-session",
          session: "beta",
          accountId: "a1",
          title: "Other session",
          status: "in_progress",
          repo: "org/r",
          blockedBy: [],
        },
        {
          id: "t-other-account",
          session: "alpha",
          accountId: "a2",
          title: "Same slug, other account",
          status: "approved",
          repo: "org/r",
          blockedBy: [],
        },
      ];
      const state = url.searchParams.get("state");
      const closed = new Set([
        "merged",
        "done",
        "deployed",
        "released",
        "cancelled",
      ]);
      const tasks = all.filter(
        (t) =>
          (!session || t.session === session) &&
          (!acct || t.accountId === acct) &&
          (!state || (state === "closed") === closed.has(String(t.status))),
      );
      return json({
        tasks: tasks.map(project),
        total: tasks.length,
        nextCursor: session === "endless" ? "more" : null,
      });
    }
    if (p === "/prs") {
      const slug = url.searchParams.get("session");
      const onePr = (prNumber: number) => ({
        repo: "org/r",
        prNumber,
        state: "open",
        reviewState: "pending",
        blocked: false,
      });
      if (slug === "endless") {
        return json({ prs: [onePr(1)], total: 99, limit: 1, nextCursor: "c1" });
      }
      const prs = [
        {
          repo: "org/r",
          prNumber: 6,
          state: "merged",
          reviewState: "approved",
          blocked: false,
          verdictOutcome: "perfect",
          strictPerfect: true,
          verdictMissedParts: [],
        },
        {
          repo: "org/r",
          prNumber: 7,
          state: "open",
          reviewState: "posted",
          blocked: true,
          blockedReason: "ci red",
          blockedReasonCode: "ci",
          verdictOutcome: "imperfect",
          strictPerfect: false,
          verdictMissedParts: ["x"],
        },
      ];
      return json({
        prs: url.searchParams.get("session") === "alpha" ? prs : [],
        total: 2,
        limit: 50,
        nextCursor: null,
      });
    }
    return json({}, 404);
  }) as unknown as typeof fetch;

  const base = fakeContext(fetchImpl);
  const context: ToolContext = {
    taskStore: base.taskStore,
    metrics: base.metrics,
    now: base.now,
    identity: opts.identity ?? { kind: "user", email: "me@x.io" },
  };
  const server = createMcpServer({
    tools: [sessionsList, sessionGet],
    context,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    const text = r.content[0].text;
    return {
      isError: !!r.isError,
      text,
      json: r.isError ? null : JSON.parse(text),
    };
  };
  return { call, requests };
}

describe("sessions_list", () => {
  it("returns only the named account's sessions and echoes its id and name", async () => {
    const { call, requests } = await setup();
    const r = await call("sessions_list", { account: "acme" });
    expect(r.isError).toBe(false);
    expect(r.json.filters.account).toEqual({ id: "a1", name: "Acme" });
    const slugs = r.json.data.map((s: { slug: string }) => s.slug);
    expect(slugs).toEqual(["alpha", "shared"]);
    expect(r.json.data[0].account).toEqual({ id: "a1", name: "Acme" });
    expect(
      requests
        .filter((u) => u.pathname === "/sessions")
        .every((u) => u.searchParams.get("accountId") === "a1"),
    ).toBe(true);
  });

  it("opens with a count per state for the same filters", async () => {
    const { call } = await setup();
    const r = await call("sessions_list", { account: "Beta Co" });
    expect(r.json.counts).toEqual({ waiting: 1, active: 1, closed: 0 });
  });

  it("owner me sends the signed-in email", async () => {
    const { call, requests } = await setup({ ownerLookup: "ok" });
    const r = await call("sessions_list", { owner: "me" });
    expect(r.isError).toBe(false);
    const list = requests.find((u) => u.pathname === "/sessions");
    expect(list?.searchParams.get("owner")).toBe("me@x.io");
    expect(r.json.filters.owner).toBe("me@x.io");
    expect(r.json.notes).toEqual([]);
  });

  it("owner me with the service identity returns the documented error", async () => {
    const { call, requests } = await setup({ identity: { kind: "service" } });
    const r = await call("sessions_list", { owner: "me" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("service token");
    expect(r.text).toContain("email");
    expect(requests.some((u) => u.pathname === "/sessions")).toBe(false);
  });

  it("an unavailable owner lookup becomes a note that the empty result is not a real answer", async () => {
    const { call } = await setup({ ownerLookup: "unavailable" });
    const r = await call("sessions_list", { owner: "a@x.io" });
    expect(r.isError).toBe(false);
    expect(r.json.data).toEqual([]);
    expect(r.json.counts).toEqual({ waiting: 0, active: 0, closed: 0 });
    expect(r.json.filters.owner).toBe("a@x.io");
    const note = r.json.notes.join(" ");
    expect(note).toContain("owner could not be resolved");
    expect(note).toContain("not a real answer");
  });

  it("sends state, repo and q upstream", async () => {
    const { call, requests } = await setup();
    await call("sessions_list", {
      state: "waiting",
      repo: ["org/r"],
      q: "bet",
    });
    const list = requests.find((u) => u.pathname === "/sessions");
    expect(list?.searchParams.get("state")).toBe("waiting");
    expect(list?.searchParams.getAll("repo")).toEqual(["org/r"]);
    expect(list?.searchParams.get("q")).toBe("bet");
  });

  it("passes cursor and limit upstream and returns the page's nextCursor and total", async () => {
    const { call, requests } = await setup();
    const r = await call("sessions_list", { cursor: "c1", limit: 10 });
    expect(r.isError).toBe(false);
    const list = requests.find(
      (u) => u.pathname === "/sessions" && u.searchParams.has("cursor"),
    );
    expect(list?.searchParams.get("cursor")).toBe("c1");
    expect(list?.searchParams.get("limit")).toBe("10");
    expect(r.json.nextCursor).toBe("c2");
    expect(r.json.total).toBe(40);
  });
});

describe("session_get", () => {
  it("lists blocked and HITL tasks under waiting tasks with reason text and code", async () => {
    const { call, requests } = await setup();
    const r = await call("session_get", { slug: "alpha" });
    expect(r.isError).toBe(false);
    const taskReqs = requests.filter((u) => u.pathname === "/tasks");
    expect(taskReqs.map((u) => u.searchParams.get("state"))).toEqual(["open"]);
    for (const u of taskReqs) {
      expect(u.searchParams.get("session")).toBe("alpha");
      expect(u.searchParams.get("accountId")).toBe("a1");
    }
    const d = r.json.data;
    expect(d.waitingTasks).toEqual([
      expect.objectContaining({
        id: "t-blk",
        kind: "blocked",
        blockedReason: "waiting on API",
        blockedReasonCode: "needs_decision",
      }),
      expect.objectContaining({
        id: "t-hitl",
        kind: "hitl",
        hitl: true,
        blockedReason: "rotate key",
        blockedReasonCode: "hitl",
      }),
    ]);
    expect(d.taskCounts).toEqual({
      blocked: 1,
      pending: 1,
      pr_open: 1,
      merged: 1,
    });
    expect(d.unfinishedTasks.map((t: { id: string }) => t.id)).toEqual([
      "t-blk",
      "t-hitl",
      "t-pr",
    ]);
    expect(d.unfinishedTasks[0]).toMatchObject({
      blockState: "blocked",
      blockedReason: "waiting on API",
      blockedReasonCode: "needs_decision",
      blockedAt: "2026-01-02T00:00:00.000Z",
      blockedBy: ["t-dep"],
    });
    expect(d.documents[0]).toMatchObject({ kind: "spec", number: 1 });
  });

  it("reports a task with an unmet dependency as waiting, not blocked", async () => {
    const { call, requests } = await setup();
    const r = await call("session_get", { slug: "waits" });
    expect(r.isError).toBe(false);
    const task = requests.find((u) => u.pathname === "/tasks");
    expect(task?.searchParams.get("fields")?.split(",")).toContain(
      "blockState",
    );
    expect(r.json.data.unfinishedTasks).toEqual([
      expect.objectContaining({
        id: "t-wait",
        blockState: "waiting_on_dependency",
      }),
    ]);
    expect(sessionGet.description).toContain("waiting is not blocked");
  });

  it("reads PRs with one /prs?session= call and no per-PR lookups", async () => {
    const { call, requests } = await setup();
    await call("session_get", { slug: "alpha" });
    const prReqs = requests.filter((u) => u.pathname === "/prs");
    expect(prReqs).toHaveLength(1);
    expect(prReqs[0]?.searchParams.get("session")).toBe("alpha");
    expect(prReqs[0]?.searchParams.has("prNumber")).toBe(false);
  });

  it("reads PRs by the stored slug when the slug is typed in another case", async () => {
    const { call, requests } = await setup();
    // The fake /prs, like the real one, matches `session` case-sensitively.
    const r = await call("session_get", { slug: "ALPHA" });
    expect(r.isError).toBe(false);
    const prReq = requests.find((u) => u.pathname === "/prs");
    expect(prReq?.searchParams.get("session")).toBe("alpha");
    expect(r.json.data.slug).toBe("alpha");
    expect(r.json.data.prs.map((pr: { number: number }) => pr.number)).toEqual([
      6, 7,
    ]);
  });

  it("scopes the /prs read to the resolved account", async () => {
    const { call, requests } = await setup();
    await call("session_get", { slug: "shared", account: "Beta Co" });
    const prReq = requests.find((u) => u.pathname === "/prs");
    expect(prReq?.searchParams.get("accountId")).toBe("a2");
  });

  it("makes a bounded number of upstream calls and never follows cursors", async () => {
    const { call, requests } = await setup();
    const r = await call("session_get", { slug: "endless" });
    expect(r.isError).toBe(false);
    const data = requests.filter((u) => u.hostname !== "metrics.test");
    expect(data.map((u) => u.pathname).sort()).toEqual([
      "/prs",
      "/sessions/endless",
      "/tasks",
    ]);
    for (const u of data) expect(u.searchParams.has("cursor")).toBe(false);
    expect(r.json.notes.join(" ")).toContain("unfinished tasks are listed");
    expect(r.json.notes.join(" ")).toContain("first 100 PRs");
  });

  it("takes taskCounts from the session read", async () => {
    const { call } = await setup();
    const r = await call("session_get", { slug: "alpha" });
    expect(r.json.data.taskCounts).toEqual({
      blocked: 1,
      pending: 1,
      pr_open: 1,
      merged: 1,
    });
  });

  it("returns PRs with review state and the Perfect PR verdict when merged", async () => {
    const { call } = await setup();
    const r = await call("session_get", { slug: "alpha" });
    const prs = r.json.data.prs;
    expect(prs).toEqual([
      expect.objectContaining({
        number: 6,
        state: "merged",
        reviewState: "approved",
        perfectPr: "perfect",
      }),
      expect.objectContaining({
        number: 7,
        state: "open",
        blocked: true,
        blockedReason: "ci red",
        perfectPr: null,
        strictPerfect: null,
        missedParts: [],
      }),
    ]);
  });

  it("errors listing accounts when the slug is in several and no account is given", async () => {
    const { call } = await setup();
    const r = await call("session_get", { slug: "shared" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Acme");
    expect(r.text).toContain("Beta Co");
  });

  it("resolves an account to disambiguate", async () => {
    const { call, requests } = await setup();
    const r = await call("session_get", { slug: "shared", account: "Beta Co" });
    expect(r.isError).toBe(false);
    expect(r.json.filters.account).toEqual({ id: "a2", name: "Beta Co" });
    expect(
      requests
        .find((u) => u.pathname === "/sessions/shared")
        ?.searchParams.get("accountId"),
    ).toBe("a2");
  });

  it("errors clearly for an unknown slug", async () => {
    const { call } = await setup();
    const r = await call("session_get", { slug: "nope" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("nope");
  });
});
