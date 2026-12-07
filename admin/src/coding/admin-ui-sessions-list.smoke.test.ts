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
import type { AdminUIEnv } from "@app-vitals/agent-admin/admin-ui";
import type { CallerScopeResolver } from "@app-vitals/agent-admin/caller-scope";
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
import type { SessionFollowService } from "./session-follow-service.ts";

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

/**
 * Test double for the narrow `Pick<SessionFollowService, "listByUser">`
 * slice SessionsListDeps depends on. Returns one SessionFollowRow per given
 * slug — id/muted/timestamps are unused by the sessions-list route, only
 * `sessionSlug` (matched against each row's `session.slug`) matters.
 */
function makeFollowService(
  followedSlugs: Array<string | { slug: string; accountId: string }> = [],
): Pick<SessionFollowService, "listByUser"> {
  return {
    listByUser: async () =>
      followedSlugs.map((followed, i) => ({
        id: `follow-${i}`,
        userEmail: DEFAULT_EMAIL,
        sessionSlug: typeof followed === "string" ? followed : followed.slug,
        ...(typeof followed === "string"
          ? {}
          : { accountId: followed.accountId }),
        muted: false,
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
      })),
  };
}

function buildApp(overrides: Partial<SessionsListDeps> = {}): Hono<AdminUIEnv> {
  const app = new Hono<AdminUIEnv>();
  const deps: SessionsListDeps = {
    requireAuth: makeFakeRequireAuth(),
    agentMemberService: makeMemberService(),
    agentService: makeAgentService(),
    sessionFollowService: makeFollowService(),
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

// ─── Follow/Unfollow toggle (FLW-1.1) ───────────────────────────────────────
//
// Live per-row Follow button wired to SessionFollowService.listByUser(),
// called once per page render (buildApp() injects a plain in-memory double —
// no real DB). Replaces the old disabled follow-toggle-stub button + its
// "renders a Follow toggle stub per row" test, which only asserted stub text.

describe("GET /admin/sessions — row actions", () => {
  it("renders each row's Follow button enabled, with data-slug set to that row's slug", async () => {
    const sessions = [makeSession({ slug: "s-1", title: "Some session" })];
    const app = buildApp({
      sessionFollowService: makeFollowService([]),
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();
    // Exact button markup: no `disabled` attribute, correct data-slug, and
    // enabled label "Follow" — not the old disabled follow-toggle-stub.
    expect(html).toContain(
      '<button type="button" class="btn btn-secondary session-follow-btn" style="font-size:11px;padding:3px 10px" data-slug="s-1" data-following="false">Follow</button>',
    );
    expect(html).not.toContain("follow-toggle-stub");
  });

  it("keys follow state on account + slug when two accounts share a slug", async () => {
    const fetchTaskStoreSessions = async () => ({
      sessions: [
        makeSession({
          slug: "shared",
          title: "Session A",
          accountId: "acct-a",
        }),
        makeSession({
          slug: "shared",
          title: "Session B",
          accountId: "acct-b",
        }),
      ],
      total: 2,
      limit: 50,
    });
    const app = buildApp({
      fetchTaskStoreSessions,
      sessionFollowService: makeFollowService([
        { slug: "shared", accountId: "acct-a" },
      ]),
    });

    const html = await (await app.request("/admin/sessions")).text();

    expect(html).toContain(
      'data-slug="shared" data-account-id="acct-a" data-following="true"',
    );
    expect(html).toContain(
      'data-slug="shared" data-account-id="acct-b" data-following="false"',
    );
  });

  it('renders data-following="true" and label "Following" for a session the user already follows', async () => {
    const sessions = [
      makeSession({ slug: "s-followed", title: "Followed session" }),
    ];
    const app = buildApp({
      sessionFollowService: makeFollowService(["s-followed"]),
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();
    expect(html).toContain('data-slug="s-followed" data-following="true"');
    expect(html).toContain(">Following</button>");
  });

  it('renders data-following="false" and label "Follow" for a session the user does not follow', async () => {
    const sessions = [
      makeSession({ slug: "s-not-followed", title: "Unfollowed session" }),
    ];
    const app = buildApp({
      sessionFollowService: makeFollowService(["some-other-slug"]),
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();
    expect(html).toContain('data-slug="s-not-followed" data-following="false"');
    expect(html).toContain(">Follow</button>");
  });

  it('fails open to "not following" when listByUser() rejects, still rendering the page', async () => {
    const sessions = [
      makeSession({ slug: "s-waiting", title: "Waiting session" }),
      makeSession({
        slug: "s-active",
        title: "Active session",
        state: "active",
      }),
    ];
    const app = buildApp({
      sessionFollowService: {
        listByUser: async () => {
          throw new Error("follow store unavailable");
        },
      },
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    // The page still renders — a follow-state lookup failure is button display
    // state, not a reason to 500 the whole list.
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Waiting session");
    expect(html).toContain("Active session");
    // Every button falls back to the "not following" state.
    expect(html).toContain('data-slug="s-waiting" data-following="false"');
    expect(html).toContain('data-slug="s-active" data-following="false"');
    expect(html).not.toContain('data-following="true"');
  });

  it("renders a single delegated click handler for .session-follow-btn, posting to /admin/sessions/{slug}/{follow|unfollow}", async () => {
    const sessions = [makeSession({ slug: "s-1", title: "Some session" })];
    const app = buildApp({
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 50,
      }),
    });
    const res = await app.request("/admin/sessions");
    const html = await res.text();
    expect(html).toContain("classList.contains('session-follow-btn')");
    expect(html).toContain(
      "'/admin/sessions/' + encodeURIComponent(slug) + '/' + action",
    );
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
  // default caller), so the admin view has 9 columns (Owner added in PLU-5.1) — still no Slug <th>.
  it("has no separate Slug <th> (9 columns for an admin, incl. Account)", async () => {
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
    expect(html.match(/colspan="11"/g)?.length).toBe(1);
    expect(html.match(/colspan="10"/g)?.length).toBe(2);
    expect(html).not.toContain('colspan="12"');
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

// ─── SLF-1.1: agent-name filter resolves to ids, not forwarded as agentId ───
//
// The Agent filter's <input> + datalist suggest agent *names*
// (agentService.listOptions()), but the task-store's GET /sessions only
// matches real agent *ids* (rollup.agentIds). Forwarding the typed name
// straight through as `agentId` always returned zero sessions. The fix
// resolves the name to matching ids via agentService.searchByName() first
// (shared with the Tasks page via resolveAgentNameFilterAndPaginate in
// admin-ui-pages.ts) and filters sessions client-side by agentIds membership.

describe("GET /admin/sessions — agent name filter (SLF-1.1)", () => {
  it("?agent=<name> returns only sessions whose agentIds resolve via searchByName, and never forwards the raw name as agentId", async () => {
    const sessions = [
      makeSession({
        slug: "s-alpha",
        title: "Alpha session",
        agentIds: ["agent-alpha"],
      }),
      makeSession({
        slug: "s-beta",
        title: "Beta session",
        agentIds: ["agent-beta"],
      }),
      makeSession({ slug: "s-none", title: "No agent session", agentIds: [] }),
    ];
    let capturedAgentId: string | null | undefined;
    const app = buildApp({
      agentService: makeAgentService([
        { id: "agent-alpha", name: "Agent Alpha" },
        { id: "agent-beta", name: "Agent Beta" },
      ]),
      fetchTaskStoreSessions: async (params) => {
        capturedAgentId = params.get("agentId");
        return { sessions, total: sessions.length, limit: 500 };
      },
    });
    const res = await app.request("/admin/sessions?agent=Alpha");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Alpha session");
    expect(html).not.toContain("Beta session");
    expect(html).not.toContain("No agent session");
    // The route must never forward the raw typed name as agentId — the
    // task-store only understands real agent ids, not display names.
    expect(capturedAgentId).toBeNull();
  });

  it("multiple fuzzy-matching agents are combined with OR semantics", async () => {
    const sessions = [
      makeSession({
        slug: "s-alpha",
        title: "Alpha session",
        agentIds: ["agent-alpha"],
      }),
      makeSession({
        slug: "s-beta",
        title: "Beta session",
        agentIds: ["agent-beta"],
      }),
      makeSession({
        slug: "s-gamma",
        title: "Gamma session",
        agentIds: ["agent-gamma"],
      }),
    ];
    const app = buildApp({
      agentService: makeAgentService([
        { id: "agent-alpha", name: "Test Alpha" },
        { id: "agent-beta", name: "Test Beta" },
        { id: "agent-gamma", name: "Gamma Only" },
      ]),
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 500,
      }),
    });
    const res = await app.request("/admin/sessions?agent=Test");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Alpha session");
    expect(html).toContain("Beta session");
    expect(html).not.toContain("Gamma session");
  });

  it("an agent-name filter with zero matches returns an empty session list, not a full/unfiltered list or a 500", async () => {
    const sessions = [
      makeSession({
        slug: "s-alpha",
        title: "Alpha session",
        agentIds: ["agent-alpha"],
      }),
    ];
    const app = buildApp({
      agentService: makeAgentService([
        { id: "agent-alpha", name: "Agent Alpha" },
      ]),
      fetchTaskStoreSessions: async () => ({
        sessions,
        total: sessions.length,
        limit: 500,
      }),
    });
    const res = await app.request("/admin/sessions?agent=no-such-agent-name");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("Alpha session");
    expect(html).toContain("No sessions.");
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

  it("keeps Prev/Next cursor paging correct when the agent filter is active", async () => {
    const sessions = Array.from({ length: 5 }, (_, i) =>
      makeSession({
        slug: `s-${i}`,
        title: `Match session ${i}`,
        state: "active",
        agentIds: ["agent-match"],
      }),
    );
    const app = buildApp({
      agentService: makeAgentService([
        { id: "agent-match", name: "Match Agent" },
      ]),
      fetchTaskStoreSessions: async (params) => {
        // The route must widen to a large page (mirroring the Tasks page's
        // 500) rather than forwarding the caller's own small limit and the
        // local index cursor, since filtering happens client-side after this
        // fetch.
        expect(params.get("limit")).toBe("500");
        expect(params.get("cursor")).toBeNull();
        expect(params.get("offset")).toBeNull();
        return { sessions, total: sessions.length, limit: 500 };
      },
    });
    const res = await app.request(
      "/admin/sessions?agent=Match&limit=2&cursor=2",
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Match session 2");
    expect(html).toContain("Match session 3");
    expect(html).not.toContain("Match session 0");
    expect(html).not.toContain("Match session 1");
    expect(html).not.toContain("Match session 4");
    // 5 total matches, 2nd page of a 2-per-page window: Prev back to the
    // first page (no cursor) and Next to index 4 with the stack carrying 2.
    expect(html).toContain("2 shown of 5");
    expect(html).toContain("← Prev");
    expect(html).toContain("cursor=4&prev=2");
    expect(html).not.toContain("offset=");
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

  it("an admin filters by account via the selector, carried through links and forms", async () => {
    const { app, seen } = build();
    const res = await app.request("/admin/sessions?account=acct-b&q=x");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-testid="account-selector"');
    expect(html).toContain('<option value="acct-b" selected>Acct B</option>');
    expect(html).toContain('name="account" value="acct-b"');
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
