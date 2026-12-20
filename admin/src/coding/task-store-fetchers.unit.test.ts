/**
 * admin/src/coding/task-store-fetchers.unit.test.ts
 *
 * SSP-6.8 — the admin UI's task-store fetchers use the single admin token and
 * narrow to one account by forwarding `?accountId=` (admin tokens honor it;
 * agent tokens ignore it). Driven through an injected fetch double that
 * records each request, so no global is touched.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS, accountScope } from "./account-scope.ts";
import {
  AccountChoiceRequiredError,
  ADHERENCE_FACTS_MAX_PAGES,
  ADHERENCE_FACTS_PAGE_LIMIT,
  createTaskStoreFetchers,
  withTaskScope,
} from "./task-store-fetchers.ts";

interface Recorded {
  url: URL;
  method: string;
  auth: string | null;
  body?: string;
}

function recordingFetch(
  respond: (url: URL) => Response = () =>
    new Response(JSON.stringify({}), { status: 200 }),
) {
  const calls: Recorded[] = [];
  const fetchFn = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(String(input));
    calls.push({
      url,
      method: init?.method ?? "GET",
      auth: new Headers(init?.headers).get("Authorization"),
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    return respond(url);
  };
  return { calls, fetchFn };
}

function make(respond?: (url: URL) => Response) {
  const rec = recordingFetch(respond);
  const fetchers = createTaskStoreFetchers({
    url: "http://task-store.test",
    adminToken: "admin-tok",
    fetch: rec.fetchFn,
  });
  return { ...rec, fetchers };
}

describe("createTaskStoreFetchers — accountId forwarding (SSP-6.8)", () => {
  it("omits accountId entirely when none is given (admin: every account)", async () => {
    const { calls, fetchers } = make();
    await fetchers.fetchTaskStoreTasks(
      new URLSearchParams({ limit: "5" }),
      ALL_ACCOUNTS,
    );
    expect(calls[0]?.url.pathname).toBe("/tasks");
    expect(calls[0]?.url.searchParams.get("limit")).toBe("5");
    expect(calls[0]?.url.searchParams.has("accountId")).toBe(false);
    expect(calls[0]?.auth).toBe("Bearer admin-tok");
  });

  it("forwards ?accountId= on every list fetcher without mutating the caller's params", async () => {
    const { calls, fetchers } = make();
    const params = new URLSearchParams({ repo: "org/r" });
    await fetchers.fetchTaskStoreTasks(params, accountScope("acct-a"));
    await fetchers.fetchTaskStorePrs(params, accountScope("acct-a"));
    await fetchers.fetchVerificationChecks(params, accountScope("acct-a"));
    await fetchers.fetchTaskStoreSessions(params, accountScope("acct-a"));
    await fetchers.fetchDistinctTaskValues(accountScope("acct-a"));
    expect(calls.map((c) => c.url.pathname)).toEqual([
      "/tasks",
      "/prs",
      "/verification-checks",
      "/sessions",
      "/tasks/distinct",
    ]);
    for (const call of calls) {
      expect(call.url.searchParams.get("accountId")).toBe("acct-a");
    }
    expect(calls[0]?.url.searchParams.get("repo")).toBe("org/r");
    expect(params.has("accountId")).toBe(false);
  });

  it("forwards ?accountId= on by-id fetchers, release and session patch", async () => {
    const { calls, fetchers } = make();
    await fetchers.fetchTaskStoreTask("T-1", accountScope("acct-a"));
    await fetchers.releaseTask("T-1", accountScope("acct-a"));
    await fetchers.fetchTaskStorePrById("pr-1", accountScope("acct-a"));
    await fetchers.fetchTaskStoreSession("my slug", accountScope("acct-a"));
    await fetchers.patchTaskStoreSession(
      "my slug",
      { owner: "me@example.com" },
      accountScope("acct-a"),
    );
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "GET /tasks/T-1",
      "POST /tasks/T-1/release",
      "GET /prs/pr-1",
      "GET /sessions/my%20slug",
      "PATCH /sessions/my%20slug",
    ]);
    for (const call of calls) {
      expect(call.url.searchParams.get("accountId")).toBe("acct-a");
    }
    expect(calls[4]?.body).toBe(JSON.stringify({ owner: "me@example.com" }));
  });

  it("percent-encodes by-id path segments so #, ? and / cannot truncate the accountId query", async () => {
    const { calls, fetchers } = make();
    for (const id of ["B-1#", "B-1?x=1", "B/../admin"]) {
      await fetchers.fetchTaskStoreTask(id, accountScope("acct-a"));
      await fetchers.releaseTask(id, accountScope("acct-a"));
      await fetchers.fetchTaskStorePrById(id, accountScope("acct-a"));
    }
    expect(calls).toHaveLength(9);
    for (const call of calls) {
      expect(call.url.hash).toBe("");
      expect(call.url.searchParams.get("accountId")).toBe("acct-a");
      expect(call.url.searchParams.has("x")).toBe(false);
    }
    expect(calls[0]?.url.pathname).toBe("/tasks/B-1%23");
    expect(calls[3]?.url.pathname).toBe("/tasks/B-1%3Fx%3D1");
    expect(calls[6]?.url.pathname).toBe("/tasks/B%2F..%2Fadmin");
  });

  it("maps a 404 on by-id reads and the session patch to null", async () => {
    const { fetchers } = make(() => new Response("{}", { status: 404 }));
    expect(
      await fetchers.fetchTaskStoreTask("T-x", accountScope("acct-a")),
    ).toBeNull();
    expect(
      await fetchers.fetchTaskStorePrById("pr-x", accountScope("acct-a")),
    ).toBeNull();
    expect(
      await fetchers.fetchTaskStoreSession("s", accountScope("acct-a")),
    ).toBeNull();
    expect(
      await fetchers.patchTaskStoreSession(
        "s",
        { owner: "t" },
        accountScope("acct-a"),
      ),
    ).toBeNull();
  });

  it("createTask POSTs JSON to /tasks and patchTask PATCHes /tasks/:id, both account-scoped", async () => {
    const { calls, fetchers } = make(() => new Response("{}"));
    await fetchers.createTask(
      { title: "t", kind: "idea" },
      accountScope("acct-a"),
    );
    await fetchers.patchTask(
      "T-1",
      { kind: "initiative" },
      accountScope("acct-a"),
    );
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "POST /tasks",
      "PATCH /tasks/T-1",
    ]);
    for (const call of calls) {
      expect(call.url.searchParams.get("accountId")).toBe("acct-a");
    }
    expect(calls[0]?.body).toBe(JSON.stringify({ title: "t", kind: "idea" }));
    expect(calls[1]?.body).toBe(JSON.stringify({ kind: "initiative" }));
  });

  it("patchTask maps 404 to null; createTask/patchTask throw on other failures", async () => {
    const nf = make(() => new Response("{}", { status: 404 }));
    expect(
      await nf.fetchers.patchTask("T-x", { kind: "prd" }, ALL_ACCOUNTS),
    ).toBeNull();
    const bad = make(() => new Response("{}", { status: 400 }));
    await expect(
      bad.fetchers.createTask({ title: "t" }, ALL_ACCOUNTS),
    ).rejects.toThrow("400");
    await expect(
      bad.fetchers.patchTask("T-1", {}, ALL_ACCOUNTS),
    ).rejects.toThrow("400");
  });

  it("createTask turns a task-store 'choose an account' answer into AccountChoiceRequiredError (multi-account-3.2)", async () => {
    for (const status of [422, 503]) {
      const { fetchers } = make(() =>
        Response.json(
          {
            error: "repos resolve to more than one account",
            reason: status === 422 ? "multiple_accounts" : "lookup_failed",
            accountIds: ["acme-a", "acme-b"],
          },
          { status },
        ),
      );
      const err = await fetchers
        .createTask({ title: "t", repo: "org/repo-a" }, ALL_ACCOUNTS)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AccountChoiceRequiredError);
      expect((err as AccountChoiceRequiredError).accountIds).toEqual([
        "acme-a",
        "acme-b",
      ]);
      expect((err as AccountChoiceRequiredError).message).toContain(
        "more than one account",
      );
    }
  });

  it("throws on non-404 failures", async () => {
    const { fetchers } = make(() => new Response("{}", { status: 500 }));
    await expect(
      fetchers.fetchTaskStoreTasks(new URLSearchParams(), ALL_ACCOUNTS),
    ).rejects.toThrow("500");
    await expect(fetchers.releaseTask("T-1", ALL_ACCOUNTS)).rejects.toThrow(
      "500",
    );
  });
});

describe("createTaskStoreFetchers — adherence lookups (DTA-6.1)", () => {
  it("getTask GETs /tasks/:id and returns the body", async () => {
    const task = {
      repo: "app-vitals/shipwright",
      startedAt: "t0",
      pr: 7,
      prCreatedAt: "t1",
      mergedAt: null,
      deployedAt: null,
      ciFixAttempts: 2,
    };
    const { calls, fetchers } = make(() => new Response(JSON.stringify(task)));
    expect(await fetchers.getTask("DTA-6.1", accountScope("acct-a"))).toEqual(
      task,
    );
    expect(calls[0]?.url.pathname).toBe("/tasks/DTA-6.1");
    expect(calls[0]?.url.searchParams.get("accountId")).toBe("acct-a");
  });

  it("getPrByNumber queries /prs by repo + prNumber and returns the first row", async () => {
    const pr = { state: "open", commitsCiFix: 2 };
    const { calls, fetchers } = make(
      () => new Response(JSON.stringify({ prs: [pr], total: 1 })),
    );
    expect(await fetchers.getPrByNumber("org/r", 42, ALL_ACCOUNTS)).toEqual(
      pr as never,
    );
    expect(calls[0]?.url.pathname).toBe("/prs");
    expect(calls[0]?.url.searchParams.get("repo")).toBe("org/r");
    expect(calls[0]?.url.searchParams.get("prNumber")).toBe("42");
  });

  it("getVerificationChecks GETs /verification-checks?taskId= and unwraps checks", async () => {
    const checks = [{ checkName: "lint", status: "ran_passed" }];
    const { calls, fetchers } = make(
      () => new Response(JSON.stringify({ checks, total: 1 })),
    );
    expect(
      await fetchers.getVerificationChecks("DTA-6.1", ALL_ACCOUNTS),
    ).toEqual(checks);
    expect(calls[0]?.url.pathname).toBe("/verification-checks");
    expect(calls[0]?.url.searchParams.get("taskId")).toBe("DTA-6.1");
  });

  it("getTaskEvents / getPrEvents page /events by nextCursor, oldest first", async () => {
    const { calls, fetchers } = make((url) =>
      url.searchParams.get("cursor")
        ? new Response(
            JSON.stringify({ events: [{ field: "b" }], nextCursor: null }),
          )
        : new Response(
            JSON.stringify({ events: [{ field: "a" }], nextCursor: "c1" }),
          ),
    );
    expect(
      (await fetchers.getTaskEvents("T-1", ALL_ACCOUNTS)).map((e) => e.field),
    ).toEqual(["a", "b"]);
    expect(calls[0]?.url.pathname).toBe("/tasks/T-1/events");
    expect(calls[1]?.url.searchParams.get("cursor")).toBe("c1");
    await fetchers.getPrEvents("pr-1", ALL_ACCOUNTS);
    expect(calls[2]?.url.pathname).toBe("/prs/pr-1/events");
  });

  it("maps a missing task / PR to null", async () => {
    const missingTask = make(() => new Response("{}", { status: 404 }));
    expect(await missingTask.fetchers.getTask("T-x", ALL_ACCOUNTS)).toBeNull();
    const noPr = make(
      () => new Response(JSON.stringify({ prs: [], total: 0 })),
    );
    expect(
      await noPr.fetchers.getPrByNumber("org/r", 1, ALL_ACCOUNTS),
    ).toBeNull();
  });

  it("throws on non-404 failures", async () => {
    const { fetchers } = make(() => new Response("{}", { status: 500 }));
    await expect(fetchers.getTask("T-1", ALL_ACCOUNTS)).rejects.toThrow("500");
    await expect(
      fetchers.getPrByNumber("org/r", 1, ALL_ACCOUNTS),
    ).rejects.toThrow("500");
    await expect(
      fetchers.getVerificationChecks("T-1", ALL_ACCOUNTS),
    ).rejects.toThrow("500");
  });
});

describe("getAdherenceFacts (bulk adherence reads)", () => {
  const listKey: Record<string, string> = {
    "/tasks": "tasks",
    "/prs": "prs",
    "/verification-checks": "checks",
    "/gate-events": "events",
  };

  it("reads tasks, PRs and checks for the window in one request each, narrowed to the account", async () => {
    const { calls, fetchers } = make((url) => {
      const key = listKey[url.pathname] as string;
      const row =
        key === "tasks"
          ? { id: "T-1", repo: "org/r", pr: 3 }
          : key === "prs"
            ? { id: "pr-1", repo: "org/r", prNumber: 3 }
            : key === "events"
              ? { repo: "org/r", prNumber: 3, field: "gate", newValue: "{}" }
              : { taskId: "T-1", status: "ran_passed" };
      return Response.json({ [key]: [row], nextCursor: null });
    });
    const facts = await fetchers.getAdherenceFacts(
      { since: "2026-01-01T00:00:00.000Z" },
      accountScope("acct-1"),
    );
    expect(calls.map((c) => c.url.pathname).sort()).toEqual([
      "/gate-events",
      "/prs",
      "/tasks",
      "/verification-checks",
    ]);
    for (const c of calls) {
      expect(c.method).toBe("GET");
      expect(c.auth).toBe("Bearer admin-tok");
      expect(c.url.searchParams.get("accountId")).toBe("acct-1");
      expect(c.url.searchParams.get("limit")).toBe(
        String(ADHERENCE_FACTS_PAGE_LIMIT),
      );
    }
    const by = (p: string) => calls.find((c) => c.url.pathname === p)?.url;
    expect(by("/tasks")?.searchParams.get("updatedSince")).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    expect(by("/prs")?.searchParams.get("updatedSince")).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    // The skip-reason scoring reads the blocked reason off the projected task.
    const taskFields = (by("/tasks")?.searchParams.get("fields") ?? "").split(
      ",",
    );
    expect(taskFields).toContain("blockedReason");
    expect(taskFields).toContain("blockedReasonCode");
    expect(by("/verification-checks")?.searchParams.get("since")).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    expect(by("/gate-events")?.searchParams.get("since")).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    expect(facts).toEqual({
      tasks: [{ id: "T-1", repo: "org/r", pr: 3 }] as never,
      prs: [{ id: "pr-1", repo: "org/r", prNumber: 3 }] as never,
      checks: [{ taskId: "T-1", status: "ran_passed" }],
      gateEvents: [
        { repo: "org/r", prNumber: 3, field: "gate", newValue: "{}" },
      ] as never,
      truncated: false,
    });
  });

  it("with no window start reads everything: no updatedSince, checks since the epoch, no accountId", async () => {
    const { calls, fetchers } = make((url) =>
      Response.json({ [listKey[url.pathname] as string]: [] }),
    );
    await fetchers.getAdherenceFacts({}, ALL_ACCOUNTS);
    const by = (p: string) => calls.find((c) => c.url.pathname === p)?.url;
    expect(by("/tasks")?.searchParams.has("updatedSince")).toBe(false);
    expect(by("/prs")?.searchParams.has("updatedSince")).toBe(false);
    expect(by("/verification-checks")?.searchParams.get("since")).toBe(
      new Date(0).toISOString(),
    );
    for (const c of calls)
      expect(c.url.searchParams.has("accountId")).toBe(false);
  });

  it("follows nextCursor and stops at the page cap, flagging truncation", async () => {
    const { calls, fetchers } = make((url) => {
      const key = listKey[url.pathname] as string;
      const page = Number(url.searchParams.get("cursor") ?? "0");
      const more = url.pathname === "/tasks" || page < 1;
      return Response.json({
        [key]: [{ id: `${key}-${page}` }],
        nextCursor: more ? String(page + 1) : null,
      });
    });
    const facts = await fetchers.getAdherenceFacts(
      { since: "2026-01-01" },
      ALL_ACCOUNTS,
    );
    const count = (p: string) =>
      calls.filter((c) => c.url.pathname === p).length;
    expect(count("/tasks")).toBe(ADHERENCE_FACTS_MAX_PAGES);
    expect(count("/prs")).toBe(2);
    expect(count("/verification-checks")).toBe(2);
    expect(facts.tasks).toHaveLength(ADHERENCE_FACTS_MAX_PAGES);
    expect(facts.prs.map((p) => (p as { id: string }).id)).toEqual([
      "prs-0",
      "prs-1",
    ]);
    expect(facts.truncated).toBe(true);
  });

  it("makes the same number of requests whatever the data, one gate-events read per page", async () => {
    const { calls, fetchers } = make((url) =>
      Response.json({ [listKey[url.pathname] as string]: [] }),
    );
    await fetchers.getAdherenceFacts({ since: "2026-01-01" }, ALL_ACCOUNTS);
    expect(calls).toHaveLength(4);
  });

  it("returns the facts without gate events when the route is missing (404)", async () => {
    const { fetchers } = make((url) =>
      url.pathname === "/gate-events"
        ? new Response("{}", { status: 404 })
        : Response.json({
            [listKey[url.pathname] as string]: [{ id: "x" }],
            nextCursor: null,
          }),
    );
    const facts = await fetchers.getAdherenceFacts({}, ALL_ACCOUNTS);
    expect(facts.gateEvents).toEqual([]);
    expect(facts.tasks).toHaveLength(1);
    expect(facts.truncated).toBe(false);
  });

  it("returns the facts without gate events when that read fails", async () => {
    const { fetchers } = make((url) =>
      url.pathname === "/gate-events"
        ? new Response("{}", { status: 503 })
        : Response.json({
            [listKey[url.pathname] as string]: [],
            nextCursor: null,
          }),
    );
    expect(
      (await fetchers.getAdherenceFacts({}, ALL_ACCOUNTS)).gateEvents,
    ).toEqual([]);
  });

  it("flags truncation when the gate-events read hits the page cap", async () => {
    const { calls, fetchers } = make((url) => {
      const key = listKey[url.pathname] as string;
      const page = Number(url.searchParams.get("cursor") ?? "0");
      return Response.json({
        [key]: [],
        nextCursor: url.pathname === "/gate-events" ? String(page + 1) : null,
      });
    });
    const facts = await fetchers.getAdherenceFacts({}, ALL_ACCOUNTS);
    expect(calls.filter((c) => c.url.pathname === "/gate-events")).toHaveLength(
      ADHERENCE_FACTS_MAX_PAGES,
    );
    expect(facts.truncated).toBe(true);
  });

  it("throws on a failed read", async () => {
    const { fetchers } = make(() => new Response("{}", { status: 503 }));
    await expect(fetchers.getAdherenceFacts({}, ALL_ACCOUNTS)).rejects.toThrow(
      "503",
    );
  });
});

describe("withTaskScope (MPV-1.1)", () => {
  it("sets comma-joined scope params without mutating the input", () => {
    const base = new URLSearchParams({ limit: "5" });
    const next = withTaskScope(base, { agentIds: ["a", "b"], repos: ["o/r"] });
    expect(next.get("scopeAgentIds")).toBe("a,b");
    expect(next.get("scopeRepos")).toBe("o/r");
    expect(next.get("limit")).toBe("5");
    expect(base.has("scopeAgentIds")).toBe(false);
  });

  it("keeps an empty scope explicit so it never degrades to unscoped", () => {
    const next = withTaskScope(new URLSearchParams(), {
      agentIds: [],
      repos: [],
    });
    expect(next.has("scopeAgentIds")).toBe(true);
    expect(next.has("scopeRepos")).toBe(true);
    expect(next.toString()).toBe("scopeAgentIds=&scopeRepos=");
  });
});
