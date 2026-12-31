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

  it("sends the read scope on single task and PR reads", async () => {
    const { calls, fetchers } = make();
    await fetchers.fetchTaskStoreTask("T-1", accountScope("acct-a"), {
      agentIds: ["a1", "a2"],
      repos: ["org/r"],
    });
    await fetchers.fetchTaskStorePrById("pr-1", accountScope("acct-a"), [
      "org/r",
    ]);
    expect(calls[0]?.url.searchParams.get("scopeAgentIds")).toBe("a1,a2");
    expect(calls[0]?.url.searchParams.get("scopeRepos")).toBe("org/r");
    expect(calls[1]?.url.searchParams.get("scopeRepos")).toBe("org/r");
    expect(calls[1]?.url.searchParams.has("scopeAgentIds")).toBe(false);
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

describe("getAdherenceFacts (GET /adherence-facts walk)", () => {
  const taskRow = (id: string) => ({
    id,
    repo: "org/r",
    pr: 3,
    ciGateResult: "passed",
    checks: [{ status: "ran_passed", checkName: "lint", at: "2026-01-01" }],
  });
  const prRow = (n: number) => ({
    id: `pr-${n}`,
    repo: "org/r",
    prNumber: n,
    state: "open",
    gateEvents: [
      {
        id: "g1",
        field: "gate",
        method: "recordGate",
        newValue: "{}",
        at: "2026-01-02",
      },
    ],
  });

  it("flattens a tasks page and a prs page into the facts shape, narrowed to the account", async () => {
    const { calls, fetchers } = make((url) =>
      url.searchParams.get("cursor") === "c1"
        ? Response.json({
            phase: "prs",
            tasks: [],
            prs: [prRow(3)],
            nextCursor: null,
          })
        : Response.json({
            phase: "tasks",
            tasks: [taskRow("T-1")],
            prs: [],
            nextCursor: "c1",
          }),
    );
    const facts = await fetchers.getAdherenceFacts(
      { since: "2026-01-01T00:00:00.000Z" },
      accountScope("acct-1"),
    );
    expect(calls.map((c) => c.url.pathname)).toEqual([
      "/adherence-facts",
      "/adherence-facts",
    ]);
    for (const c of calls) {
      expect(c.method).toBe("GET");
      expect(c.auth).toBe("Bearer admin-tok");
      expect(c.url.searchParams.get("accountId")).toBe("acct-1");
      expect(c.url.searchParams.get("since")).toBe("2026-01-01T00:00:00.000Z");
      expect(c.url.searchParams.get("limit")).toBe(
        String(ADHERENCE_FACTS_PAGE_LIMIT),
      );
    }
    expect(calls[0]?.url.searchParams.has("cursor")).toBe(false);
    expect(calls[1]?.url.searchParams.get("cursor")).toBe("c1");
    expect(facts).toEqual({
      tasks: [
        { id: "T-1", repo: "org/r", pr: 3, ciGateResult: "passed" },
      ] as never,
      prs: [{ id: "pr-3", repo: "org/r", prNumber: 3, state: "open" }] as never,
      checks: [{ taskId: "T-1", status: "ran_passed", checkName: "lint" }],
      gateEvents: [
        {
          repo: "org/r",
          prNumber: 3,
          field: "gate",
          method: "recordGate",
          newValue: "{}",
          at: "2026-01-02",
        },
      ],
      taskGateEvents: [],
      taskClosingEvents: [],
      prClosingEvents: [],
      prRunFacts: [],
    });
  });

  it("keeps each PR row's run facts, keyed by repo and number, and leaves absent fields absent", async () => {
    const write = {
      method: "claim",
      at: "2026-01-02",
      claimPhase: "patch",
      commitChanged: false,
      ciFailureChanged: false,
    };
    const { fetchers } = make(() =>
      Response.json({
        phase: "prs",
        tasks: [],
        prs: [
          {
            ...prRow(3),
            lifecycleEvents: [write],
            resolvedFindings: [{ at: "2026-01-03" }],
            privateScanStatuses: ["clean"],
          },
          // Measured, nothing recorded: empty, not absent.
          {
            ...prRow(4),
            lifecycleEvents: [],
            resolvedFindings: [],
            privateScanStatuses: [],
          },
          // A task store that predates the fields.
          prRow(5),
        ],
        nextCursor: null,
      }),
    );
    const facts = await fetchers.getAdherenceFacts({}, ALL_ACCOUNTS);
    expect(facts.prRunFacts).toStrictEqual([
      {
        repo: "org/r",
        prNumber: 3,
        lifecycleEvents: [write] as never,
        resolvedFindings: [{ at: "2026-01-03" }],
        privateScanStatuses: ["clean"],
      },
      {
        repo: "org/r",
        prNumber: 4,
        lifecycleEvents: [],
        resolvedFindings: [],
        privateScanStatuses: [],
      },
    ]);
    expect(facts.prs.map((p) => Object.keys(p).sort())).toEqual(
      Array(3).fill(["id", "prNumber", "repo", "state"]),
    );
  });

  it("with no window start sends no since and no accountId", async () => {
    const { calls, fetchers } = make(() =>
      Response.json({ tasks: [], prs: [], nextCursor: null }),
    );
    await fetchers.getAdherenceFacts({}, ALL_ACCOUNTS);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.searchParams.has("since")).toBe(false);
    expect(calls[0]?.url.searchParams.has("accountId")).toBe(false);
  });

  it("sends prRefs comma-joined on every page, and none when not given", async () => {
    const { calls, fetchers } = make((url) =>
      Response.json({
        tasks: [],
        prs: [],
        nextCursor: url.searchParams.has("cursor") ? null : "c1",
      }),
    );
    await fetchers.getAdherenceFacts(
      { prRefs: ["org/r#3", "org/r#4"] },
      ALL_ACCOUNTS,
    );
    expect(calls.map((c) => c.url.searchParams.get("prRefs"))).toEqual([
      "org/r#3,org/r#4",
      "org/r#3,org/r#4",
    ]);
    calls.length = 0;
    await fetchers.getAdherenceFacts({}, ALL_ACCOUNTS);
    expect(calls[0]?.url.searchParams.has("prRefs")).toBe(false);
  });

  it("follows nextCursor to the end with no page cap", async () => {
    const pages = 40;
    const { calls, fetchers } = make((url) => {
      const page = Number(url.searchParams.get("cursor") ?? "0");
      return Response.json({
        tasks: [taskRow(`T-${page}`)],
        prs: [],
        nextCursor: page + 1 < pages ? String(page + 1) : null,
      });
    });
    const facts = await fetchers.getAdherenceFacts({}, ALL_ACCOUNTS);
    expect(calls).toHaveLength(pages);
    expect(facts.tasks).toHaveLength(pages);
    expect(facts.checks).toHaveLength(pages);
    expect("truncated" in facts).toBe(false);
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
