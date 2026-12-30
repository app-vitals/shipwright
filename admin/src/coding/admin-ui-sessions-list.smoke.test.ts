/**
 * admin/src/coding/admin-ui-sessions-list.smoke.test.ts
 * Smoke tests for GET /admin/sessions (SESH-4.2).
 *
 * Uses app.request() against a minimal Hono<AdminUIEnv> instance with
 * registerSessionsListRoutes() applied directly — no real server, no real
 * DB. agentMemberService/agentService and fetchTaskStoreSessions are
 * injected as plain in-memory doubles (per the "no mock.module()" isolation
 * rule), mirroring admin-ui-sessions.smoke.test.ts's pattern for the
 * sibling settings-routes module.
 */

import { describe, expect, it } from "bun:test";
import type { CallerScopeResolver } from "@app-vitals/agent-admin/auth";
import type { AdminUIEnv } from "@app-vitals/agent-admin/ui";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { agentMemberRow } from "../platform-row-mocks.fixtures.ts";
import {
  registerSessionsListRoutes,
  type Session,
  type SessionsListAgentMemberService,
  type SessionsListAgentService,
  type SessionsListDeps,
} from "./admin-ui-sessions-list.ts";

const DEFAULT_EMAIL = "admin@example.com";

// ─── Test doubles ─────────────────────────────────────────────────────────────

function fakeHtml(content: string, opts?: { status?: number }): Response {
  return new Response(content, {
    status: opts?.status ?? 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function makeFakeRequireAuth(): MiddlewareHandler<AdminUIEnv> {
  return async (c, next) => {
    c.set("userEmail", c.req.header("x-test-user-email") ?? DEFAULT_EMAIL);
    c.set("isAdmin", c.req.header("x-test-is-admin") !== "false");
    // Stands in for the platform's per-request timezone middleware.
    const tz = c.req.header("x-test-timezone");
    if (tz) c.set("timezone", tz);
    await next();
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    slug: "session-1",
    title: "Session One",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    archivedAt: null,
    archivedBy: null,
    state: "active",
    waitingSince: null,
    lastActivityAt: "2026-01-02T00:00:00.000Z",
    counts: { total: 2, open: 1, closed: 1 },
    agentIds: ["agent-a"],
    repos: ["org/repo-a"],
    waitingTasks: [],
    archived: false,
    ...overrides,
  };
}

function makeMemberService(
  memberships: Array<{ agentId: string }> = [],
): SessionsListAgentMemberService {
  return {
    listByEmail: async () =>
      memberships.map((m, i) =>
        agentMemberRow({
          id: `member-${i}`,
          agentId: m.agentId,
          email: DEFAULT_EMAIL,
          createdAt: new Date("2024-01-01"),
        }),
      ),
  };
}

function makeAgentService(
  agents: Array<{ id: string; name?: string; repos?: string[] }> = [],
): SessionsListAgentService {
  // Name defaults to something distinct from the id (`<id>-name`) so a test
  // asserting the Agents column shows the *name* rather than the raw id
  // can't accidentally pass because the two strings happen to be equal.
  return {
    listByIds: async (ids: string[]) =>
      agents
        .filter((a) => ids.includes(a.id))
        .map((a) => ({
          id: a.id,
          name: a.name ?? `${a.id}-name`,
          slackId: null,
          selfHosted: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          repos: a.repos ?? [],
        })),
    listOptions: async () =>
      agents.map((a) => ({ id: a.id, name: a.name ?? `${a.id}-name` })),
    // Real case-insensitive substring match, mirroring AgentService.searchByName
    // (agents.ts), so tests exercising the agent-name filter can assert on
    // genuine fuzzy/partial-match and zero-match behavior rather than a
    // fixed/stubbed return value.
    searchByName: async (query: string) => {
      const q = query.toLowerCase();
      return agents
        .filter((a) => (a.name ?? `${a.id}-name`).toLowerCase().includes(q))
        .map((a) => ({
          id: a.id,
          name: a.name ?? `${a.id}-name`,
          slackId: null,
          selfHosted: false,
          specialty: "coding",
          createdAt: new Date("2024-01-01"),
          updatedAt: new Date("2024-01-01"),
          repos: a.repos ?? [],
        }));
    },
  };
}

function buildApp(overrides: Partial<SessionsListDeps> = {}): Hono<AdminUIEnv> {
  const app = new Hono<AdminUIEnv>();
  const deps: SessionsListDeps = {
    requireAuth: makeFakeRequireAuth(),
    agentMemberService: makeMemberService(),
    agentService: makeAgentService(),
    html: fakeHtml,
    ...overrides,
  };
  registerSessionsListRoutes(app, deps);
  return app;
}

// ─── AC1: admin sees all three sections, waiting sorted oldest-first ────────

describe("GET /admin/sessions — admin view", () => {
  it("renders Waiting/Active/Closed sections with sessions bucketed by state", async () => {
    const sessions = [
      makeSession({
        slug: "s-waiting",
        title: "Waiting session",
        state: "waiting",
        waitingSince: "2026-01-01T00:00:00.000Z",
      }),
      makeSession({
        slug: "s-active",
        title: "Active session",
        state: "active",
      }),
      makeSession({
        slug: "s-closed",
        title: "Closed session",
        state: "closed",
      }),
    ];
    const app = buildApp({
      fetchTaskStoreSessions: async (params) => {
        expect(params.get("state")).toBe("all");
        return { sessions, total: sessions.length, limit: 50 };
      },
    });
    const res = await app.request("/admin/sessions");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Waiting session");
    expect(html).toContain("Active session");
    expect(html).toContain("Closed session");
    expect(html).toContain("Waiting on you");
    expect(html).toContain("Active");
    expect(html).toContain("Closed");
  });

  it("requests sort=waitingSince by default so waiting sessions come back oldest-first", async () => {
    const captured: { sort: string | null } = { sort: null };
    const app = buildApp({
      fetchTaskStoreSessions: async (params) => {
        captured.sort = params.get("sort");
        return { sessions: [], total: 0, limit: 50 };
      },
    });
    const res = await app.request("/admin/sessions");
    expect(res.status).toBe(200);
    expect(captured.sort).toBe("waitingSince");
  });

  it("offers a 'Created (newest first)' sort option and forwards sort=createdAt, selected and kept in pagination links", async () => {
    const captured: { sort: string | null } = { sort: null };
    const sessions = Array.from({ length: 3 }, (_, i) =>
      makeSession({ slug: `s-${i}`, title: `Session ${i}` }),
    );
    const app = buildApp({
      fetchTaskStoreSessions: async (params) => {
        captured.sort = params.get("sort");
        return { sessions, total: sessions.length, limit: 1 };
      },
    });
    const res = await app.request("/admin/sessions?sort=createdAt&limit=1");
    expect(res.status).toBe(200);
    expect(captured.sort).toBe("createdAt");
    const html = await res.text();
    expect(html).toContain("Created (newest first)");
    expect(html).toContain('<option value="createdAt" selected>');
    expect(html).toContain("sort=createdAt");
  });

  it("falls back to waitingSince for unknown sort values", async () => {
    const captured: { sort: string | null } = { sort: null };
    const app = buildApp({
      fetchTaskStoreSessions: async (params) => {
        captured.sort = params.get("sort");
        return { sessions: [], total: 0, limit: 50 };
      },
    });
    await app.request("/admin/sessions?sort=bogus");
    expect(captured.sort).toBe("waitingSince");
  });

  it("excludes archived sessions from the default (non-archived) view", async () => {
    const sessions = [
      makeSession({
        slug: "s-archived",
        title: "Archived session",
        state: "closed",
        archivedAt: "2026-01-05T00:00:00.000Z",
      }),
    ];
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();
    expect(html).not.toContain("Archived session");
  });

  it("?archived=true requests state=archived and renders only archived sessions", async () => {
    const captured: { state: string | null } = { state: null };
    const sessions = [
      makeSession({
        slug: "s-archived",
        title: "Archived session",
        archivedAt: "2026-01-05T00:00:00.000Z",
      }),
    ];
    const app = buildApp({
      fetchTaskStoreSessions: async (params) => {
        captured.state = params.get("state");
        return { sessions, total: sessions.length, limit: 50 };
      },
    });
    const res = await app.request("/admin/sessions?archived=true");
    expect(res.status).toBe(200);
    expect(captured.state).toBe("archived");
    const html = await res.text();
    expect(html).toContain("Archived session");
  });
});

// ─── AC2: member scoping ─────────────────────────────────────────────────────

describe("GET /admin/sessions — member scoping", () => {
  it("a member of agent A only sees sessions whose repos are all in A's repos (ACM-7.8)", async () => {
    const sessions = [
      makeSession({
        slug: "s-mine",
        title: "My session",
        agentIds: ["agent-a"],
        repos: ["org/repo-a"],
      }),
      makeSession({
        slug: "s-repo-mine",
        title: "My repo session",
        agentIds: [],
        repos: ["org/repo-a"],
      }),
      makeSession({
        slug: "s-assigned-only",
        title: "Assigned without repo",
        agentIds: ["agent-a"],
        repos: [],
      }),
      makeSession({
        slug: "s-not-mine",
        title: "Not my session",
        agentIds: ["agent-b"],
        repos: ["org/repo-b"],
      }),
    ];
    const app = buildApp({
      agentMemberService: makeMemberService([{ agentId: "agent-a" }]),
      agentService: makeAgentService([
        { id: "agent-a", repos: ["org/repo-a"] },
      ]),
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions", {
      headers: {
        "x-test-is-admin": "false",
        "x-test-user-email": "member@example.com",
      },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("My session");
    expect(html).toContain("My repo session");
    expect(html).not.toContain("Not my session");
    expect(html).not.toContain("Assigned without repo");
  });

  // total/limit/offset come back from the task store BEFORE the client-side
  // member filter runs, so the summary must not claim they describe the
  // rendered rows.
  it("labels the pagination summary with the true visible count for a scoped member", async () => {
    const sessions = [
      makeSession({
        slug: "s-mine",
        title: "My session",
        agentIds: ["agent-a"],
        repos: ["org/repo-a"],
      }),
      makeSession({
        slug: "s-not-mine",
        title: "Not my session",
        agentIds: ["agent-b"],
        repos: ["org/repo-b"],
      }),
    ];
    const app = buildApp({
      agentMemberService: makeMemberService([{ agentId: "agent-a" }]),
      agentService: makeAgentService([
        { id: "agent-a", repos: ["org/repo-a"] },
      ]),
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: 120,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions", {
      headers: {
        "x-test-is-admin": "false",
        "x-test-user-email": "member@example.com",
      },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    // One of the two fetched rows survived the scope filter.
    expect(html).toContain("1 visible of 120 matching");
    expect(html).toContain('role="tooltip"');
    expect(html).toContain("Only sessions you have access to are listed");
    // …and never the bare pre-filter count, which would imply 50 visible rows.
    expect(html).not.toContain(">120 shown<");
    expect(html).not.toContain(">1 shown of 120<");
  });

  it("keeps the plain range summary for an admin (no client-side filtering)", async () => {
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions: [makeSession({ slug: "s-1", title: "Some session" })],
        total: 120,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();
    expect(html).toContain(">1 shown of 120<");
    expect(html).not.toContain("visible of");
  });

  it("a member with zero memberships renders an empty page, no error", async () => {
    const sessions = [makeSession({ slug: "s-1", title: "Some session" })];
    let fetchCalled = false;
    const app = buildApp({
      agentMemberService: makeMemberService([]),
      fetchTaskStoreSessions: async () => {
        fetchCalled = true;
        return { sessions, total: sessions.length, limit: 50 };
      },
    });
    const res = await app.request("/admin/sessions", {
      headers: {
        "x-test-is-admin": "false",
        "x-test-user-email": "nobody@example.com",
      },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("Some session");
    // Zero-membership scope resolves without ever needing to call the task store.
    expect(fetchCalled).toBe(false);
  });
});

// ─── Degraded mode ───────────────────────────────────────────────────────────

describe("GET /admin/sessions — degraded mode", () => {
  it("renders a degraded banner when fetchTaskStoreSessions is not configured", async () => {
    const app = buildApp({ fetchTaskStoreSessions: undefined });
    const res = await app.request("/admin/sessions");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Task store unavailable");
  });

  it("renders a degraded banner when fetchTaskStoreSessions throws", async () => {
    const app = buildApp({
      fetchTaskStoreSessions: async () => {
        throw new Error("boom");
      },
    });
    const res = await app.request("/admin/sessions");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Task store unavailable");
  });
});

// ─── Follow removed (SFR-1.1) ───────────────────────────────────────────────

describe("GET /admin/sessions — no Follow button", () => {
  it("renders no per-row Follow button, handler script or actions column", async () => {
    const sessions = [makeSession({ slug: "s-1", title: "Some session" })];
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 50,
      }),
    });
    const html = await (await app.request("/admin/sessions")).text();
    expect(html).toContain("Some session");
    expect(html).not.toContain("session-follow-btn");
    expect(html).not.toContain("data-following");
    expect(html).not.toContain("/follow");
    expect(html).not.toContain(">Follow<");
  });

  it("POST /admin/sessions/:slug/follow and /unfollow are not routed", async () => {
    const app = buildApp();
    for (const action of ["follow", "unfollow"]) {
      const res = await app.request(`/admin/sessions/s-1/${action}`, {
        method: "POST",
      });
      expect(res.status).toBe(404);
    }
  });

  it("the Settings notifications page is not routed (404 for GET and POST)", async () => {
    const app = buildApp();
    for (const method of ["GET", "POST"]) {
      for (const path of [
        "/admin/settings/notifications",
        "/admin/settings/notifications/unfollow",
      ]) {
        const res = await app.request(path, { method });
        expect(res.status, `${method} ${path}`).toBe(404);
      }
    }
  });
});

// ─── SPT-1.2 AC1: Pacific timezone ──────────────────────────────────────────

describe("GET /admin/sessions — timezone", () => {
  it("renders Waiting since / Last activity in the configured timezone rather than server-local time", async () => {
    // 09:00 UTC lands on a different calendar hour in America/Los_Angeles
    // (01:00 PST, UTC-8) — a real, observable difference rather than an
    // assertion that merely re-implements the production code.
    const utcTimestamp = "2026-01-01T09:00:00.000Z";
    const sessions = [
      makeSession({
        slug: "s-tz",
        title: "TZ session",
        state: "waiting",
        waitingSince: utcTimestamp,
        lastActivityAt: utcTimestamp,
      }),
    ];
    const app = buildApp({
      timezone: "America/Los_Angeles",
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();

    const pacific = new Date(utcTimestamp).toLocaleString(undefined, {
      timeZone: "America/Los_Angeles",
    });
    const utc = new Date(utcTimestamp).toLocaleString(undefined, {
      timeZone: "UTC",
    });
    expect(pacific).not.toBe(utc);
    expect(html).toContain(pacific);
    expect(html).not.toContain(utc);
  });
});

// ─── SPT-1.2 AC2: agent name resolution ─────────────────────────────────────

describe("GET /admin/sessions — agent names", () => {
  it("resolves agent ids to names in the Agents column, falling back to the raw id when unmatched", async () => {
    const sessions = [
      makeSession({
        slug: "s-agents",
        title: "Agents session",
        agentIds: ["agent-a", "agent-unknown"],
      }),
    ];
    const app = buildApp({
      agentService: makeAgentService([{ id: "agent-a", name: "Agent Alpha" }]),
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();
    expect(html).toContain("Agent Alpha");
    // Unmatched id falls back to the raw id.
    expect(html).toContain("agent-unknown");
    // The matched id's raw form should not leak into the rendered badge.
    expect(html).not.toContain(">agent-a<");
  });
});

// ─── SPT-1.2 AC3: merged Session/Slug column ────────────────────────────────

describe("GET /admin/sessions — merged Session/Slug column", () => {
  // SSP-6.8 added an Account column for platform admins (this suite's
  // default caller), so the admin view has 8 columns (Owner added in PLU-5.1) — still no Slug <th>.
  it("has no separate Slug <th> (8 columns for an admin, incl. Account)", async () => {
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions: [],
        total: 0,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();
    expect(html).not.toContain("<th>Slug</th>");
    expect(html).toContain("<th>Account</th>");
    // Waiting section carries the extra Status column; Active/Closed do not.
    expect(html.match(/colspan="9"/g)?.length).toBe(1);
    expect(html.match(/colspan="8"/g)?.length).toBe(2);
    expect(html).not.toContain('colspan="10"');
  });

  it("renders the Status badge only in the Waiting section", async () => {
    const mk = (
      slug: string,
      state: "waiting" | "active",
      kinds: Array<"hitl" | "blocked" | "pr_blocked">,
    ) => ({
      ...makeSession({ slug }),
      state,
      waitingTasks: kinds.map((kind, i) => ({ id: `${slug}-${i}`, kind })),
    });
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions: [
          mk("only-hitl", "waiting", ["hitl"]),
          mk("only-blocked", "waiting", ["blocked"]),
          mk("mixed", "waiting", ["hitl", "pr_blocked"]),
          mk("busy", "active", []),
        ],
        total: 4,
        limit: 50,
      }),
    });
    const html = await (await app.request("/admin/sessions")).text();
    expect(html.match(/<th>Status/g)?.length).toBe(1);
    expect(html.match(/badge-purple">HITL</g)?.length).toBe(1);
    expect(html.match(/badge-red">Blocked</g)?.length).toBe(2);
  });

  it("shows the slug underneath the title only when it differs from the title", async () => {
    const sessions = [
      makeSession({
        slug: "slug-one",
        title: "Custom Title",
        state: "active",
      }),
      makeSession({
        slug: "slug-two",
        title: null,
        state: "active",
      }),
    ];
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();
    // title != slug: the slug renders separately as its own text node
    // (the title link's own text is "Custom Title", not the slug).
    expect(html).toContain(">slug-one<");
    // no title (title falls back to slug): the slug is the title link's
    // own text — it must not additionally render a second, separate slug
    // row underneath (that would just duplicate it).
    const slugTwoTextNodeCount = (html.match(/>slug-two</g) ?? []).length;
    expect(slugTwoTextNodeCount).toBe(1);
  });
});

// ─── SPT-1.2 AC4: Org+Repo+Agent filter autocomplete ────────────────────────

describe("GET /admin/sessions — filter autocomplete", () => {
  it("renders Org/Repo multiselects and an Agent datalist when fetchDistinctTaskValues is configured", async () => {
    const app = buildApp({
      fetchDistinctTaskValues: async () => ({
        sessions: [],
        repos: ["org/repo-a"],
        orgs: ["org"],
      }),
      agentService: makeAgentService([{ id: "agent-a", name: "Agent Alpha" }]),
      fetchTaskStoreSessions: async () => ({
        sessions: [],
        total: 0,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();
    expect(html).toContain('name="org" multiple');
    expect(html).toContain('name="repo" multiple');
    expect(html).toContain('<option value="org/repo-a">org/repo-a</option>');
    expect(html).toContain('<option value="org">org</option>');
    expect(html).toContain('list="agents-list"');
    expect(html).toContain('<datalist id="agents-list">');
    expect(html).toContain('<option value="Agent Alpha">');
  });

  it("still renders working filter fields (no datalist, no crash) when fetchDistinctTaskValues is absent — degraded-mode parity with the Tasks page", async () => {
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions: [],
        total: 0,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('name="org" multiple');
    expect(html).toContain('name="repo" multiple');
    expect(html).not.toContain("agents-list");
  });
});

// ─── SPT-1.2 AC5: org filter forwarding ─────────────────────────────────────

describe("GET /admin/sessions — org filter forwarding", () => {
  it("forwards repeated org= query values through to the task-store /sessions fetch", async () => {
    const captured: { org: string[] } = { org: [] };
    const app = buildApp({
      fetchTaskStoreSessions: async (params) => {
        captured.org = params.getAll("org");
        return { sessions: [], total: 0, limit: 50 };
      },
    });
    const res = await app.request("/admin/sessions?org=my-org&org=other-org");
    expect(res.status).toBe(200);
    expect(captured.org).toEqual(["my-org", "other-org"]);
  });
});

// ─── Agent-name filter resolves to ids, sent server-side as any-of agentId ───
//
// The Agent filter's <input> + datalist suggest agent *names*
// (agentService.listOptions()), but GET /sessions only matches real agent
// *ids*. The route resolves the name to matching ids via
// agentService.searchByName() and forwards them as repeatable `agentId`
// params, so the task-store filters, totals and pages (no widened fetch, no
// local cursor).

describe("GET /admin/sessions — agent name filter (server-side)", () => {
  it("?agent=<name> forwards the matching ids as agentId params, never the raw name", async () => {
    const seen: URLSearchParams[] = [];
    const app = buildApp({
      agentService: makeAgentService([
        { id: "agent-alpha", name: "Test Alpha" },
        { id: "agent-beta", name: "Test Beta" },
        { id: "agent-gamma", name: "Gamma Only" },
      ]),
      fetchTaskStoreSessions: async (params) => {
        seen.push(params);
        return {
          sessions: [
            makeSession({
              slug: "s-alpha",
              title: "Alpha session",
              agentIds: ["agent-alpha"],
            }),
          ],
          total: 1,
          limit: 50,
        };
      },
    });
    const res = await app.request("/admin/sessions?agent=Test");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Alpha session");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.getAll("agentId").sort()).toEqual([
      "agent-alpha",
      "agent-beta",
    ]);
  });

  it("renders the server's rows and total as-is (no local re-filtering or cap)", async () => {
    const app = buildApp({
      agentService: makeAgentService([{ id: "agent-a", name: "Agent A" }]),
      fetchTaskStoreSessions: async () => ({
        sessions: [makeSession({ slug: "s-1", title: "Only row" })],
        total: 1234,
        limit: 50,
        nextCursor: "c-next",
      }),
    });
    const html = await (
      await app.request("/admin/sessions?agent=Agent")
    ).text();
    expect(html).toContain("Only row");
    expect(html).toContain("1 shown of 1234");
    expect(html).toContain("cursor=c-next");
  });

  it("an agent-name filter with zero matches shows an empty list without fetching or widening", async () => {
    let fetched = 0;
    const app = buildApp({
      agentService: makeAgentService([
        { id: "agent-alpha", name: "Agent Alpha" },
      ]),
      fetchTaskStoreSessions: async () => {
        fetched++;
        return { sessions: [], total: 0, limit: 50 };
      },
    });
    const res = await app.request("/admin/sessions?agent=no-such-agent-name");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(fetched).toBe(0);
    expect(html).toContain("No sessions.");
  });

  it("forwards limit and cursor unchanged (no 500-row widening) when the agent filter is active", async () => {
    const seen: URLSearchParams[] = [];
    const app = buildApp({
      agentService: makeAgentService([
        { id: "agent-match", name: "Match Agent" },
      ]),
      fetchTaskStoreSessions: async (params) => {
        seen.push(params);
        return {
          sessions: [makeSession({ slug: "s-2", title: "Match session 2" })],
          total: 5,
          limit: 2,
          nextCursor: "c-next",
        };
      },
    });
    const html = await (
      await app.request("/admin/sessions?agent=Match&limit=2&cursor=c2&prev=c1")
    ).text();
    expect(seen[0]?.get("limit")).toBe("2");
    expect(seen[0]?.get("cursor")).toBe("c2");
    expect(seen[0]?.getAll("agentId")).toEqual(["agent-match"]);
    expect(html).toContain("1 shown of 5");
    expect(html).toContain("← Prev");
    expect(html).toContain("cursor=c-next&prev=c1.c2");
  });

  it("pages by cursor: forwards cursor (never offset) and renders first/middle/last Prev/Next", async () => {
    const seen: URLSearchParams[] = [];
    const app = buildApp({
      fetchTaskStoreSessions: async (params) => {
        seen.push(params);
        return {
          sessions: [makeSession({ slug: "s-1", title: "Some session" })],
          total: 120,
          limit: 50,
          nextCursor: params.get("cursor") === "c3" ? null : "c-next",
        };
      },
    });
    const get = async (qs: string) =>
      (await app.request(`/admin/sessions${qs}`)).text();

    const first = await get("");
    expect(seen.at(-1)?.has("cursor")).toBe(false);
    expect(first).toContain("cursor=c-next");
    expect(first).not.toContain("← Prev");

    const middle = await get("?cursor=c2&prev=c1");
    expect(seen.at(-1)?.get("cursor")).toBe("c2");
    expect(middle).toContain("← Prev");
    expect(middle).toContain("cursor=c-next&prev=c1.c2");

    const last = await get("?cursor=c3&prev=c1.c2");
    expect(last).toContain("← Prev");
    expect(last).toContain("cursor=c2&prev=c1");
    expect(last).not.toContain("Next →");

    for (const p of seen) expect(p.has("offset")).toBe(false);
  });
});

describe("GET /admin/sessions — full-width page (AWT-1.1)", () => {
  it("wraps the page in the shared vos-page-wide class", async () => {
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions: [],
        total: 0,
        limit: 50,
      }),
    });
    const html = await (await app.request("/admin/sessions")).text();
    expect(html).toMatch(/<div class="vos-page[^"]*vos-page-wide[^"]*">/);
  });
});

// ─── PLU-5.1 / ACM-3.3: owner column, Mine / All switch by ownerId ──────────

describe("GET /admin/sessions — owner view (ownerId)", () => {
  const ME = "me@example.com";
  const ME_ID = "mem_me";
  const OTHER_ID = "mem_other";
  const mineSession = makeSession({
    slug: "mine-1",
    title: "Mine One",
    owner: ME,
    ownerId: ME_ID,
  });
  const otherSession = makeSession({
    slug: "other-1",
    title: "Other One",
    owner: "stale-legacy@example.com",
    ownerId: OTHER_ID,
  });
  const ghostSession = makeSession({
    slug: "ghost-1",
    title: "Ghost One",
    ownerId: "mem_ghost",
  });
  const all = [mineSession, otherSession];

  const directory: Record<string, string> = {
    [ME_ID]: ME,
    [OTHER_ID]: "other@example.com",
  };

  /** Fake platform lookup that records every batch call. */
  function makeLookup() {
    const resolveCalls: string[][] = [];
    const lookup = {
      async resolveMany(ids: string[]) {
        resolveCalls.push(ids);
        return {
          principals: ids
            .filter((id) => directory[id])
            .map((id) => ({ id, type: "user", email: directory[id] })),
          notFound: ids.filter((id) => !directory[id]),
        };
      },
      async findIdByEmail(email: string) {
        const hit = Object.entries(directory).find(([, e]) => e === email);
        return hit ? { id: hit[0] } : null;
      },
    };
    return { lookup, resolveCalls };
  }

  /** Honours ?ownerId= like the real GET /sessions. */
  function ownerAwareFetch(
    calls: URLSearchParams[] = [],
    rowsIn: Session[] = all,
  ) {
    return async (params: URLSearchParams) => {
      calls.push(params);
      const ownerId = params.get("ownerId");
      const rows = ownerId
        ? rowsIn.filter((s) => s.ownerId === ownerId)
        : rowsIn;
      return { sessions: rows, total: rows.length, limit: 50 };
    };
  }

  const headers = { "x-test-user-email": ME };

  it("?owner=<ownerId> filters by ownerId and labels the badge with the email", async () => {
    const { lookup } = makeLookup();
    const calls: URLSearchParams[] = [];
    const app = buildApp({
      principalLookup: lookup,
      fetchTaskStoreSessions: ownerAwareFetch(calls),
    });
    const html = await (
      await app.request(`/admin/sessions?owner=${OTHER_ID}`, { headers })
    ).text();
    expect(calls.at(-1)?.get("ownerId")).toBe(OTHER_ID);
    expect(calls.at(-1)?.has("owner")).toBe(false);
    expect(html).toContain("Other One");
    expect(html).not.toContain("Mine One");
    expect(html).toContain("Owner: other@example.com");
  });

  it("maps a legacy ?owner=<email> bookmark to the member id", async () => {
    const { lookup } = makeLookup();
    const calls: URLSearchParams[] = [];
    const app = buildApp({
      principalLookup: lookup,
      fetchTaskStoreSessions: ownerAwareFetch(calls),
    });
    await app.request("/admin/sessions?owner=other@example.com", { headers });
    expect(calls.at(-1)?.get("ownerId")).toBe(OTHER_ID);
  });

  it("defaults to Mine (by member id) when the signed-in user owns sessions", async () => {
    const { lookup } = makeLookup();
    const calls: URLSearchParams[] = [];
    const app = buildApp({
      principalLookup: lookup,
      fetchTaskStoreSessions: ownerAwareFetch(calls),
    });
    const html = await (
      await app.request("/admin/sessions", { headers })
    ).text();
    expect(calls[0].get("ownerId")).toBe(ME_ID); // the probe
    expect(html).toContain("Mine One");
    expect(html).not.toContain("Other One");
    expect(html).toMatch(
      /class="btn btn-primary"[^>]*aria-current="true">Mine</,
    );
    expect(html).toContain(`owner=${ME_ID}`);
  });

  it("defaults to All when the user owns nothing", async () => {
    const { lookup } = makeLookup();
    const app = buildApp({
      principalLookup: lookup,
      fetchTaskStoreSessions: ownerAwareFetch(),
    });
    const html = await (
      await app.request("/admin/sessions", {
        headers: { "x-test-user-email": "nobody@example.com" },
      })
    ).text();
    expect(html).toContain("Mine One");
    expect(html).toContain("Other One");
    expect(html).toMatch(
      /class="btn btn-primary"[^>]*aria-current="true">All</,
    );
  });

  it("?owner=all shows everything even for an owner, and probes nothing", async () => {
    const { lookup } = makeLookup();
    const calls: URLSearchParams[] = [];
    const app = buildApp({
      principalLookup: lookup,
      fetchTaskStoreSessions: ownerAwareFetch(calls),
    });
    const html = await (
      await app.request("/admin/sessions?owner=all", { headers })
    ).text();
    expect(html).toContain("Mine One");
    expect(html).toContain("Other One");
    expect(calls.length).toBe(1);
    expect(calls[0].get("ownerId")).toBeNull();
  });

  it("falls back to All when the ownership probe fails", async () => {
    const { lookup } = makeLookup();
    let n = 0;
    const app = buildApp({
      principalLookup: lookup,
      fetchTaskStoreSessions: async () => {
        if (n++ === 0) throw new Error("boom");
        return { sessions: all, total: 2, limit: 50 };
      },
    });
    const res = await app.request("/admin/sessions", { headers });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Other One");
  });

  it("without a principal lookup Mine is unavailable and the page defaults to All", async () => {
    const app = buildApp({ fetchTaskStoreSessions: ownerAwareFetch() });
    const html = await (
      await app.request("/admin/sessions", { headers })
    ).text();
    expect(html).toContain("Other One");
    expect(html).not.toContain(">Mine<");
    expect(html).toContain("unknown owner");
  });

  it("renders the Owner column as emails from ONE batch lookup per page", async () => {
    const { lookup, resolveCalls } = makeLookup();
    const app = buildApp({
      principalLookup: lookup,
      fetchTaskStoreSessions: ownerAwareFetch(
        [],
        [mineSession, otherSession, { ...mineSession, slug: "mine-2" }],
      ),
    });
    const html = await (
      await app.request("/admin/sessions?owner=all", { headers })
    ).text();
    expect(html).toContain("<th>Owner</th>");
    expect(html).toContain("other@example.com");
    // The resolved email wins over the stale legacy `owner` column value.
    expect(html).not.toContain("stale-legacy@example.com");
    expect(html).not.toContain("<th>Documents</th>");
    expect(html).not.toContain("unmerged");
    expect(resolveCalls).toHaveLength(1);
    expect([...resolveCalls[0]].sort()).toEqual([ME_ID, OTHER_ID]);
  });

  it("renders 'unknown owner' for an ownerId the lookup cannot resolve", async () => {
    const { lookup } = makeLookup();
    const app = buildApp({
      principalLookup: lookup,
      fetchTaskStoreSessions: ownerAwareFetch([], [ghostSession]),
    });
    const html = await (
      await app.request("/admin/sessions?owner=all", { headers })
    ).text();
    expect(html).toContain("Ghost One");
    expect(html).toContain("unknown owner");
    expect(html).not.toContain("mem_ghost");
  });

  it("survives a failing lookup: rows render 'unknown owner', no 500", async () => {
    const app = buildApp({
      principalLookup: {
        resolveMany: async () => {
          throw new Error("down");
        },
        findIdByEmail: async () => ({ id: ME_ID }),
      },
      fetchTaskStoreSessions: ownerAwareFetch(),
    });
    const res = await app.request("/admin/sessions?owner=all", { headers });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("unknown owner");
  });

  it("keeps the owner view in the filter form and pagination links", async () => {
    const { lookup } = makeLookup();
    const app = buildApp({
      principalLookup: lookup,
      fetchTaskStoreSessions: ownerAwareFetch(),
    });
    const html = await (
      await app.request("/admin/sessions?owner=all", { headers })
    ).text();
    expect(html).toContain('<input type="hidden" name="owner" value="all" />');
  });
});

// ─── Per-user timezone ──────────────────────────────────────────────────────

describe("GET /admin/sessions — per-user timezone", () => {
  const waiting = makeSession({
    slug: "s-tz",
    title: "Timezone session",
    state: "waiting",
    waitingSince: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-01T00:00:00.000Z",
  });
  const fetchTaskStoreSessions = async () => ({
    sessions: [waiting],
    total: 1,
    limit: 50,
  });

  it("renders times in the requesting user's saved timezone", async () => {
    const app = buildApp({
      fetchTaskStoreSessions,
      timezone: "America/Los_Angeles",
    });
    const res = await app.request("/admin/sessions", {
      headers: { "x-test-timezone": "Asia/Tokyo" },
    });
    const html = await res.text();
    // 2026-01-01T00:00Z is 09:00 on Jan 1 in Tokyo.
    expect(html).toContain("1/1/2026, 9:00:00 AM");
    expect(html).not.toContain("12/31/2025");
  });

  it("falls back to the deployment default when the platform provides none", async () => {
    const app = buildApp({
      fetchTaskStoreSessions,
      timezone: "America/Los_Angeles",
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();
    // 2026-01-01T00:00Z is 4:00 PM on Dec 31 in Los Angeles.
    expect(html).toContain("12/31/2025, 4:00:00 PM");
  });
});

// ─── account-consistency-2.4: account scoping with a shared repo string ─────

describe("GET /admin/sessions — account scoping (account-consistency-2.4)", () => {
  const ACCOUNTS = [
    { id: "acct-a", name: "Acct A" },
    { id: "acct-b", name: "Acct B" },
  ];
  const SESSIONS = [
    makeSession({
      slug: "s-a",
      title: "Session in A",
      repos: ["org/shared"],
      accountId: "acct-a",
    }),
    makeSession({
      slug: "s-b",
      title: "Session in B",
      repos: ["org/shared"],
      accountId: "acct-b",
    }),
  ];
  const memberResolver: CallerScopeResolver = async () => ({
    kind: "scoped",
    accountId: "acct-a",
    agentIds: ["agent-a"],
    role: "member",
  });

  function build() {
    const seen: Array<{ accountId?: string; params: URLSearchParams }> = [];
    const app = buildApp({
      callerScopeResolver: memberResolver,
      agentService: makeAgentService([
        { id: "agent-a", repos: ["org/shared"] },
      ]),
      listAccounts: async () => ACCOUNTS,
      fetchTaskStoreSessions: async (params, accountId) => {
        seen.push({ accountId, params });
        // A store that ignores account (worst case) must still not leak.
        return { sessions: SESSIONS, total: SESSIONS.length, limit: 50 };
      },
    });
    return { app, seen };
  }

  it("a member never sees another account's session sharing a repo, and never fetches unscoped", async () => {
    const { app, seen } = build();
    const res = await app.request("/admin/sessions", {
      headers: { "x-test-is-admin": "false" },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Session in A");
    expect(html).not.toContain("Session in B");
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) {
      expect(call.accountId).toBe("acct-a");
      expect(call.params.get("repos")).toBe("org/shared");
    }
    expect(html).not.toContain('data-testid="account-selector"');
  });

  it("a member asking for another account gets 403", async () => {
    const { app } = build();
    const res = await app.request("/admin/sessions?account=acct-b", {
      headers: { "x-test-is-admin": "false" },
    });
    expect(res.status).toBe(403);
  });

  it("an admin filters by ?account=, carried through links and forms (selector lives in the navbar)", async () => {
    const { app, seen } = build();
    const res = await app.request("/admin/sessions?account=acct-b&q=x");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('data-testid="account-selector"');
    expect(html).toContain("account=acct-b");
    expect(seen.every((s) => s.accountId === "acct-b")).toBe(true);
  });

  it("an admin with no selection fetches every account; unknown account is 400", async () => {
    const { app, seen } = build();
    const res = await app.request("/admin/sessions");
    expect(res.status).toBe(200);
    expect(seen.every((s) => s.accountId === undefined)).toBe(true);
    expect((await app.request("/admin/sessions?account=nope")).status).toBe(
      400,
    );
  });
});

// ─── Column order: key columns first ────────────────────────────────────────

type RenderedSection = {
  label: string;
  headers: string[];
  /** Help-tip ids inside each <th>, aligned with `headers`. */
  headerTips: string[][];
  rows: string[][];
};

function cellText(inner: string): string {
  return inner
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Header label is the text before the help-tip markup inside the <th>.
function headerLabel(inner: string): string {
  return (inner.split("<")[0] ?? "").trim();
}

// Splits the page into its sections and reads each one's header labels and
// body cells, so assertions can check order and that body cells line up with
// their headers.
function renderedSections(html: string): RenderedSection[] {
  return html
    .split('<div class="card" style="margin-bottom:16px">')
    .slice(1)
    .map((chunk) => {
      const title = /card-title[^>]*>([\s\S]*?)<\/div>/.exec(chunk)?.[1] ?? "";
      const label = cellText(title).replace(/\s*\(\d+\).*$/, "");
      const thead = /<thead>([\s\S]*?)<\/thead>/.exec(chunk)?.[1] ?? "";
      const cells = [...thead.matchAll(/<th>([\s\S]*?)<\/th>/g)].map(
        (m) => m[1] ?? "",
      );
      const headers = cells.map(headerLabel);
      const headerTips = cells.map((cell) =>
        [...cell.matchAll(/ id="(help-[^"]+)"/g)].map((m) => m[1] ?? ""),
      );
      const tbody = /<tbody>([\s\S]*?)<\/tbody>/.exec(chunk)?.[1] ?? "";
      const rows = [...tbody.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((r) =>
        [...(r[1] ?? "").matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) =>
          cellText(c[1] ?? ""),
        ),
      );
      return { label, headers, headerTips, rows };
    });
}

function sectionNamed(html: string, label: string): RenderedSection {
  const found = renderedSections(html).find((s) => s.label === label);
  if (!found) throw new Error(`no "${label}" section rendered`);
  return found;
}

// Asserts every cell against the header above it, so a column that moved
// without its cells (or the reverse) fails here. Each column has a distinct
// value so two swapped cells cannot both pass.
function expectCellsMatchHeaders(section: RenderedSection) {
  const expected: Record<string, RegExp> = {
    Session: /^Key session/,
    "Open/Total": /^1\/2$/,
    Status: /HITL/,
    Account: /^acct-a$/,
    Owner: /^owner-marker$/,
    Agents: /^agent-a(-name)?$/,
    Repos: /^org\/repo-a$/,
    "Waiting since": section.label === "Waiting on you" ? /2024/ : /^—$/,
    "Last activity": /2025/,
  };
  expect(section.rows.length).toBeGreaterThan(0);
  for (const row of section.rows) {
    expect(row).toHaveLength(section.headers.length);
    section.headers.forEach((header, i) => {
      expect(row[i]).toMatch(expected[header] as RegExp);
    });
  }
}

const COLUMN_TIPS: Record<string, string> = {
  "Open/Total": "help-sessions-open-total",
  Status: "help-sessions-waiting-status",
  "Waiting since": "help-sessions-waiting-since",
};

// Each column tip must sit in its own <th>, and no other header may carry one.
function expectTipsUnderOwnHeaders(section: RenderedSection) {
  expect(section.headerTips).toEqual(
    section.headers.map((h) => (COLUMN_TIPS[h] ? [COLUMN_TIPS[h]] : [])),
  );
}

// Column tips render only in the page's first section.
function expectNoHeaderTips(section: RenderedSection) {
  expect(section.headerTips.flat()).toEqual([]);
}

const KEY_CELLS: Partial<Session> = {
  accountId: "acct-a",
  owner: "owner-marker",
  lastActivityAt: "2025-06-15T12:00:00.000Z",
};
const KEY_WAITING = makeSession({
  slug: "key-waiting",
  title: "Key session waiting",
  state: "waiting",
  waitingSince: "2024-06-15T12:00:00.000Z",
  waitingTasks: [{ id: "t-1", kind: "hitl" }],
  ...KEY_CELLS,
});
const KEY_ACTIVE = makeSession({
  slug: "key-active",
  title: "Key session active",
  state: "active",
  ...KEY_CELLS,
});
const KEY_CLOSED = makeSession({
  slug: "key-closed",
  title: "Key session closed",
  state: "closed",
  ...KEY_CELLS,
});

describe("GET /admin/sessions — key columns first", () => {
  const ADMIN_WAITING = [
    "Session",
    "Open/Total",
    "Status",
    "Account",
    "Owner",
    "Agents",
    "Repos",
    "Waiting since",
    "Last activity",
  ];
  const ADMIN_OTHER = [
    "Session",
    "Open/Total",
    "Account",
    "Owner",
    "Agents",
    "Repos",
    "Waiting since",
    "Last activity",
  ];
  const MEMBER_WAITING = ADMIN_WAITING.filter((h) => h !== "Account");
  const MEMBER_OTHER = ADMIN_OTHER.filter((h) => h !== "Account");

  const allSessions = [KEY_WAITING, KEY_ACTIVE, KEY_CLOSED];

  it("admin: Waiting section starts Session, Open/Total, Status, then Account", async () => {
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions: allSessions,
        total: allSessions.length,
        limit: 50,
      }),
    });
    const html = await (await app.request("/admin/sessions")).text();
    const waiting = sectionNamed(html, "Waiting on you");
    expect(waiting.headers).toEqual(ADMIN_WAITING);
    expect(waiting.headers.slice(0, 3)).toEqual([
      "Session",
      "Open/Total",
      "Status",
    ]);
    expectCellsMatchHeaders(waiting);
    expectTipsUnderOwnHeaders(waiting);
  });

  it("admin: Active and Closed start Session, Open/Total, then Account", async () => {
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions: allSessions,
        total: allSessions.length,
        limit: 50,
      }),
    });
    const html = await (await app.request("/admin/sessions")).text();
    for (const label of ["Active", "Closed"]) {
      const section = sectionNamed(html, label);
      expect(section.headers).toEqual(ADMIN_OTHER);
      expect(section.headers.slice(0, 2)).toEqual(["Session", "Open/Total"]);
      expectCellsMatchHeaders(section);
      expectNoHeaderTips(section);
    }
  });

  it("member: Waiting section starts Session, Open/Total, Status, with no Account column", async () => {
    const memberSessions = allSessions.map((s) => ({
      ...s,
      agentIds: ["agent-a"],
      repos: ["org/repo-a"],
    }));
    const app = buildApp({
      agentMemberService: makeMemberService([{ agentId: "agent-a" }]),
      agentService: makeAgentService([
        { id: "agent-a", repos: ["org/repo-a"] },
      ]),
      fetchTaskStoreSessions: async () => ({
        sessions: memberSessions,
        total: memberSessions.length,
        limit: 50,
      }),
    });
    const html = await (
      await app.request("/admin/sessions", {
        headers: {
          "x-test-is-admin": "false",
          "x-test-user-email": "member@example.com",
        },
      })
    ).text();
    const waiting = sectionNamed(html, "Waiting on you");
    expect(waiting.headers).toEqual(MEMBER_WAITING);
    expect(waiting.headers.slice(0, 3)).toEqual([
      "Session",
      "Open/Total",
      "Status",
    ]);
    expect(html).not.toContain("<th>Account</th>");
    expectCellsMatchHeaders(waiting);
    expectTipsUnderOwnHeaders(waiting);
  });

  it("member: Active and Closed start Session, Open/Total with no Account column", async () => {
    const memberSessions = [KEY_ACTIVE, KEY_CLOSED].map((s) => ({
      ...s,
      agentIds: ["agent-a"],
      repos: ["org/repo-a"],
    }));
    const app = buildApp({
      agentMemberService: makeMemberService([{ agentId: "agent-a" }]),
      agentService: makeAgentService([
        { id: "agent-a", repos: ["org/repo-a"] },
      ]),
      fetchTaskStoreSessions: async () => ({
        sessions: memberSessions,
        total: memberSessions.length,
        limit: 50,
      }),
    });
    const html = await (
      await app.request("/admin/sessions", {
        headers: {
          "x-test-is-admin": "false",
          "x-test-user-email": "member@example.com",
        },
      })
    ).text();
    for (const label of ["Active", "Closed"]) {
      const section = sectionNamed(html, label);
      expect(section.headers).toEqual(MEMBER_OTHER);
      expect(section.headers.slice(0, 2)).toEqual(["Session", "Open/Total"]);
      expectCellsMatchHeaders(section);
      expectNoHeaderTips(section);
    }
    expect(html).not.toContain("<th>Account</th>");
  });

  const archivedSessions = () => [
    {
      ...KEY_CLOSED,
      archived: true,
      archivedAt: "2025-07-01T00:00:00.000Z",
      agentIds: ["agent-a"],
      repos: ["org/repo-a"],
    },
  ];

  it("admin: Archived view keeps each column tip under its own header", async () => {
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions: archivedSessions(),
        total: 1,
        limit: 50,
      }),
    });
    const html = await (
      await app.request("/admin/sessions?archived=true")
    ).text();
    const archived = sectionNamed(html, "Archived");
    expect(archived.headers).toEqual(ADMIN_OTHER);
    expectTipsUnderOwnHeaders(archived);
  });

  it("member: Archived view keeps each column tip under its own header", async () => {
    const app = buildApp({
      agentMemberService: makeMemberService([{ agentId: "agent-a" }]),
      agentService: makeAgentService([
        { id: "agent-a", repos: ["org/repo-a"] },
      ]),
      fetchTaskStoreSessions: async () => ({
        sessions: archivedSessions(),
        total: 1,
        limit: 50,
      }),
    });
    const html = await (
      await app.request("/admin/sessions?archived=true", {
        headers: {
          "x-test-is-admin": "false",
          "x-test-user-email": "member@example.com",
        },
      })
    ).text();
    const archived = sectionNamed(html, "Archived");
    expect(archived.headers).toEqual(MEMBER_OTHER);
    expectTipsUnderOwnHeaders(archived);
  });
});
