/**
 * admin/src/coding/admin-ui-role-views.smoke.test.ts
 *
 * ACM-7.8 — the Tasks, PRs, Sessions and Queue & Activity views are scoped by
 * role: an admin sees everything, an owner their account (?accountId=), a
 * member only rows in their agents' repos (?repos=). A resolver failure or an
 * empty repo set shows no rows.
 */

import { describe, expect, it } from "bun:test";
import type { CallerScopeResolver } from "@app-vitals/agent-admin/auth";
import { sign } from "hono/jwt";
import {
  type CodingMockDeps,
  createCodingTestApp,
  makeCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";
import type { Session } from "./admin-ui-sessions-list.ts";
import type { PrListItem, TaskItem } from "./admin-ui-work-item-pages.ts";

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const ADMIN = "admin@example.com";
const OWNER = "owner@example.com";
const MEMBER = "member@example.com";
const NO_REPOS = "norepos@example.com";
const BROKEN = "broken@example.com";

const IN = "org/in";
const OUT = "org/out";

const TASKS: (TaskItem & { accountId: string })[] = [
  {
    id: "T-in",
    title: "Task in repo",
    status: "pending",
    repo: IN,
    accountId: "acct",
  },
  {
    id: "T-out",
    title: "Task out of repo",
    status: "pending",
    repo: OUT,
    accountId: "acct",
  },
  {
    id: "T-else",
    title: "Task other account",
    status: "pending",
    repo: IN,
    accountId: "other",
  },
];

const pr = (id: string, repo: string, n: number, accountId: string) =>
  ({
    id,
    repo,
    prNumber: n,
    staged: false,
    state: "open",
    reviewState: "pending",
    patchCycles: 0,
    reviewCycles: 0,
    accountId,
  }) as PrListItem & { accountId: string };
const PRS = [
  pr("pr-in", IN, 11, "acct"),
  pr("pr-out", OUT, 22, "acct"),
  pr("pr-else", IN, 33, "other"),
];

const session = (slug: string, repos: string[], accountId: string) =>
  ({
    slug,
    title: `Title ${slug}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    state: "active",
    waitingSince: null,
    lastActivityAt: null,
    counts: { total: 1, open: 1, closed: 0 },
    agentIds: ["agt-a"],
    repos,
    waitingTasks: [],
    archived: false,
    accountId,
  }) as Session & { accountId: string };
const SESSIONS = [
  session("s-in", [IN], "acct"),
  session("s-out", [OUT], "acct"),
  session("s-else", [IN], "other"),
];
// Session tasks, keyed by session slug.
const SESSION_TASKS: Record<string, TaskItem[]> = {
  "s-in": [
    { id: "S1", title: "S1", status: "pending", repo: IN, session: "s-in" },
  ],
  "s-out": [
    { id: "S2", title: "S2", status: "pending", repo: OUT, session: "s-out" },
  ],
};

const AGENTS = [
  { id: "agt-a", name: "Agent A", repos: [IN] },
  { id: "agt-b", name: "Agent B", repos: [OUT] },
  { id: "agt-c", name: "Agent C", repos: [] },
];

const resolver: CallerScopeResolver = async (email, isAdmin) => {
  if (isAdmin) return { kind: "all" };
  if (email === OWNER)
    return {
      kind: "scoped",
      accountId: "acct",
      agentIds: ["agt-a", "agt-b"],
      role: "owner",
    };
  if (email === MEMBER)
    return { kind: "scoped", accountId: null, agentIds: ["agt-a"] };
  if (email === NO_REPOS)
    return { kind: "scoped", accountId: null, agentIds: ["agt-c"] };
  if (email === BROKEN) throw new Error("resolver down");
  return { kind: "scoped", accountId: null, agentIds: [] };
};

interface Seen {
  tasks: { params: URLSearchParams; accountId?: string }[];
  prs: { params: URLSearchParams; accountId?: string }[];
  sessions: { params: URLSearchParams; accountId?: string }[];
  queueAgentIds: string[][];
  agentRepoLookups: number;
}

function makeApp(opts: { repoLookupFails?: boolean } = {}) {
  const seen: Seen = {
    tasks: [],
    prs: [],
    sessions: [],
    queueAgentIds: [],
    agentRepoLookups: 0,
  };
  // A fake task store honoring ?accountId= and ?repos= like the real one.
  const scoped = <
    T extends {
      accountId: string;
      repo?: string | null;
      assignee?: string | null;
    },
  >(
    rows: T[],
    params: URLSearchParams,
    accountId?: string,
  ) => {
    let out = accountId ? rows.filter((r) => r.accountId === accountId) : rows;
    const repos = params.get("repos");
    if (repos !== null) {
      const allowed = repos.split(",").filter(Boolean);
      out = out.filter((r) => r.repo && allowed.includes(r.repo));
    }
    // Member task reads: assignee in scopeAgentIds OR repo in scopeRepos.
    const scopeRepos = params.get("scopeRepos");
    const scopeAgents = params.get("scopeAgentIds");
    if (scopeRepos !== null || scopeAgents !== null) {
      const repoSet = (scopeRepos ?? "").split(",").filter(Boolean);
      const agentSet = (scopeAgents ?? "").split(",").filter(Boolean);
      out = out.filter(
        (r) =>
          (r.repo && repoSet.includes(r.repo)) ||
          (r.assignee && agentSet.includes(r.assignee)),
      );
    }
    return out;
  };
  const deps = makeCodingMockDeps({
    sessionSecret: SESSION_SECRET,
    callerScopeResolver: resolver,
    agentService: {
      listAll: async () => AGENTS,
      listByIds: async (ids: string[]) => {
        seen.agentRepoLookups++;
        if (opts.repoLookupFails) throw new Error("db down");
        return AGENTS.filter((a) => ids.includes(a.id));
      },
      listOptions: async () => AGENTS,
      searchByName: async () => [],
      getDetail: async (id: string) => AGENTS.find((a) => a.id === id) ?? null,
    },
    agentWorkQueueService: {
      get: async () => null,
      getMany: async (ids: string[]) => {
        seen.queueAgentIds.push(ids);
        return [];
      },
    },
    fetchTaskStoreTasks: async (
      params: URLSearchParams,
      accountId?: string,
    ) => {
      seen.tasks.push({ params, accountId });
      const s = params.get("session");
      const base = s ? (SESSION_TASKS[s] ?? []) : TASKS;
      const rows = scoped(
        base.map((t) => ({ accountId: "acct", ...t })) as (TaskItem & {
          accountId: string;
        })[],
        params,
        accountId,
      );
      return { tasks: rows, total: rows.length, limit: 50 };
    },
    fetchTaskStoreTask: async (
      id: string,
      accountId?: string,
      scope?: { agentIds: string[]; repos: string[] },
    ) =>
      scoped(
        TASKS,
        new URLSearchParams(
          scope
            ? {
                scopeAgentIds: scope.agentIds.join(","),
                scopeRepos: scope.repos.join(","),
              }
            : {},
        ),
        accountId,
      ).find((t) => t.id === id) ?? null,
    fetchTaskStorePrs: async (params: URLSearchParams, accountId?: string) => {
      seen.prs.push({ params, accountId });
      const rows = scoped(PRS, params, accountId);
      return { prs: rows, total: rows.length, limit: 50 };
    },
    fetchTaskStorePrById: async (
      id: string,
      accountId?: string,
      repos?: string[],
    ) =>
      scoped(
        PRS,
        new URLSearchParams(repos ? { repos: repos.join(",") } : {}),
        accountId,
      ).find((p) => p.id === id) ?? null,
    fetchTaskStoreSessions: async (
      params: URLSearchParams,
      accountId?: string,
    ) => {
      seen.sessions.push({ params, accountId });
      const rows = SESSIONS.filter((s) => {
        if (accountId && s.accountId !== accountId) return false;
        const repos = params.get("repos");
        if (repos === null) return true;
        const allowed = repos.split(",").filter(Boolean);
        return s.repos.length > 0 && s.repos.every((r) => allowed.includes(r));
      });
      return { sessions: rows, total: rows.length, limit: 50 };
    },
    fetchTaskStoreSession: async (slug: string) =>
      SESSIONS.find((s) => s.slug === slug) ?? null,
    fetchDistinctTaskValues: async () => ({
      sessions: ["leaky-session"],
      repos: [OUT],
      orgs: ["leaky-org"],
    }),
  } as unknown as Partial<CodingMockDeps>);
  return { app: createCodingTestApp(deps), seen };
}

async function get(
  app: ReturnType<typeof createCodingTestApp>,
  path: string,
  email: string,
): Promise<Response> {
  const cookie = await sign(
    {
      userId: "sub",
      email,
      isAdmin: email === ADMIN,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SESSION_SECRET,
    "HS256",
  );
  return app.request(path, { headers: { Cookie: `admin_session=${cookie}` } });
}

describe("ACM-7.8 Tasks by role", () => {
  it("member sees only in-repo tasks and the store gets scope params", async () => {
    const { app, seen } = makeApp();
    const res = await get(app, "/admin/tasks?view=table", MEMBER);
    const body = await res.text();
    expect(body).toContain("Task in repo");
    expect(body).not.toContain("Task out of repo");
    expect(seen.tasks[0]?.params.get("scopeRepos")).toBe(IN);
    expect(seen.tasks[0]?.params.get("scopeAgentIds")).toBe("agt-a");
    expect(body).not.toContain("leaky-session");
  });

  it("owner sees their account (?accountId=) with no repo narrowing", async () => {
    const { app, seen } = makeApp();
    const body = await (
      await get(app, "/admin/tasks?view=table", OWNER)
    ).text();
    expect(body).toContain("Task in repo");
    expect(body).toContain("Task out of repo");
    expect(body).not.toContain("Task other account");
    expect(seen.tasks[0]?.accountId).toBe("acct");
    expect(seen.tasks[0]?.params.has("repos")).toBe(false);
  });

  it("admin sees all rows, unscoped", async () => {
    const { app, seen } = makeApp();
    const body = await (
      await get(app, "/admin/tasks?view=table", ADMIN)
    ).text();
    expect(body).toContain("Task other account");
    expect(body).toContain("Task out of repo");
    expect(seen.tasks[0]?.accountId).toBeUndefined();
    expect(seen.tasks[0]?.params.has("repos")).toBe(false);
  });

  it("detail: member denied outside their repos, owner and admin allowed", async () => {
    const { app } = makeApp();
    expect((await get(app, "/admin/tasks/T-in", MEMBER)).status).toBe(200);
    expect((await get(app, "/admin/tasks/T-out", MEMBER)).status).toBe(404);
    expect((await get(app, "/admin/tasks/T-out", OWNER)).status).toBe(200);
    expect((await get(app, "/admin/tasks/T-else", OWNER)).status).toBe(404);
    expect((await get(app, "/admin/tasks/T-else", ADMIN)).status).toBe(200);
  });

  it("fails closed: empty repo set and repo-lookup failure show no rows", async () => {
    const { app } = makeApp();
    const none = await (
      await get(app, "/admin/tasks?view=table", NO_REPOS)
    ).text();
    expect(none).not.toContain("Task in repo");
    expect(none).not.toContain("Task out of repo");
    const failing = makeApp({ repoLookupFails: true });
    const failed = await (
      await get(failing.app, "/admin/tasks?view=table", MEMBER)
    ).text();
    expect(failed).not.toContain("Task in repo");
    expect(failing.seen.tasks[0]?.params.get("scopeRepos")).toBe("");
    expect((await get(failing.app, "/admin/tasks/T-in", MEMBER)).status).toBe(
      404,
    );
  });

  it("fails closed when the caller-scope resolver errors", async () => {
    const { app } = makeApp();
    const res = await get(app, "/admin/tasks", BROKEN);
    expect(res.status).toBe(403);
  });
});

describe("ACM-7.8 PRs by role", () => {
  it("member sees only in-repo PRs; owner their account; admin all", async () => {
    const m = makeApp();
    const member = await (await get(m.app, "/admin/prs", MEMBER)).text();
    expect(member).toContain("/admin/prs/pr-in");
    expect(member).not.toContain("/admin/prs/pr-out");
    expect(m.seen.prs[0]?.params.get("repos")).toBe(IN);

    const o = makeApp();
    const owner = await (await get(o.app, "/admin/prs", OWNER)).text();
    expect(owner).toContain("/admin/prs/pr-in");
    expect(owner).toContain("/admin/prs/pr-out");
    expect(owner).not.toContain("/admin/prs/pr-else");
    expect(o.seen.prs[0]?.accountId).toBe("acct");

    const a = makeApp();
    const admin = await (await get(a.app, "/admin/prs", ADMIN)).text();
    expect(admin).toContain("/admin/prs/pr-else");
  });

  it("detail: member denied outside their repos", async () => {
    const { app } = makeApp();
    expect((await get(app, "/admin/prs/pr-in", MEMBER)).status).toBe(200);
    expect((await get(app, "/admin/prs/pr-out", MEMBER)).status).toBe(404);
    expect((await get(app, "/admin/prs/pr-out", OWNER)).status).toBe(200);
    expect((await get(app, "/admin/prs/pr-else", ADMIN)).status).toBe(200);
  });

  it("empty repo set and repo-lookup failure show no PRs", async () => {
    const { app } = makeApp();
    const none = await (await get(app, "/admin/prs", NO_REPOS)).text();
    expect(none).not.toContain("/admin/prs/pr-");
    const failing = makeApp({ repoLookupFails: true });
    const failed = await (await get(failing.app, "/admin/prs", MEMBER)).text();
    expect(failed).not.toContain("/admin/prs/pr-");
    expect((await get(failing.app, "/admin/prs/pr-in", MEMBER)).status).toBe(
      404,
    );
  });
});

describe("ACM-7.8 Sessions by role", () => {
  it("list: member only in-repo sessions, owner account, admin all", async () => {
    const m = makeApp();
    const member = await (await get(m.app, "/admin/sessions", MEMBER)).text();
    expect(member).toContain("Title s-in");
    expect(member).not.toContain("Title s-out");
    expect(m.seen.sessions.at(-1)?.params.get("repos")).toBe(IN);

    const owner = await (
      await get(makeApp().app, "/admin/sessions", OWNER)
    ).text();
    expect(owner).toContain("Title s-in");
    expect(owner).toContain("Title s-out");
    expect(owner).not.toContain("Title s-else");

    const admin = await (
      await get(makeApp().app, "/admin/sessions", ADMIN)
    ).text();
    expect(admin).toContain("Title s-else");
  });

  it("detail: member denied a session outside their repos", async () => {
    const { app } = makeApp();
    expect((await get(app, "/admin/sessions/s-in", MEMBER)).status).toBe(200);
    expect((await get(app, "/admin/sessions/s-out", MEMBER)).status).toBe(404);
    expect((await get(app, "/admin/sessions/s-out", OWNER)).status).toBe(200);
    expect((await get(app, "/admin/sessions/s-out", ADMIN)).status).toBe(200);
  });

  it("repo-lookup failure shows no sessions", async () => {
    const failing = makeApp({ repoLookupFails: true });
    const res = await get(failing.app, "/admin/sessions", MEMBER);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("Title s-in");
    expect(
      (await get(failing.app, "/admin/sessions/s-in", MEMBER)).status,
    ).toBe(404);
  });
});

describe("ACM-7.8 Queue & Activity by role", () => {
  it("merged view is limited to the caller's agent scope", async () => {
    const m = makeApp();
    expect((await get(m.app, "/admin/queue-activity", MEMBER)).status).toBe(
      200,
    );
    expect(m.seen.queueAgentIds.at(-1)).toEqual(["agt-a"]);

    const o = makeApp();
    await get(o.app, "/admin/queue-activity", OWNER);
    expect(o.seen.queueAgentIds.at(-1)?.sort()).toEqual(["agt-a", "agt-b"]);

    const a = makeApp();
    await get(a.app, "/admin/queue-activity", ADMIN);
    expect(a.seen.queueAgentIds.at(-1)?.sort()).toEqual([
      "agt-a",
      "agt-b",
      "agt-c",
    ]);
  });

  it("per-agent route: member denied another agent, allowed their own", async () => {
    const { app } = makeApp();
    expect(
      (await get(app, "/admin/agents/agt-a/queue-activity", MEMBER)).status,
    ).toBe(200);
    expect(
      (await get(app, "/admin/agents/agt-b/queue-activity", MEMBER)).status,
    ).toBe(404);
    expect(
      (await get(app, "/admin/agents/agt-b/queue-activity", OWNER)).status,
    ).toBe(200);
    expect(
      (await get(app, "/admin/agents/agt-b/queue-activity", ADMIN)).status,
    ).toBe(200);
  });
});
