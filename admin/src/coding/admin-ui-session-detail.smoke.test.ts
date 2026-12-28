/**
 * admin/src/coding/admin-ui-session-detail.smoke.test.ts
 * Smoke tests for the coding extension's session detail route (admin-ui-coding.ts),
 * composed with the platform admin UI as startAdmin() does. Relocated from
 * admin-ui.smoke.test.ts (AEP-3.2).
 *
 * Uses app.request() — no real server, no real DB.
 */

import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  AGENT_ID,
  makeSessionCookie,
  SESSION_SECRET,
} from "@app-vitals/agent-admin/testing";
import { agentMemberRow } from "../platform-row-mocks.fixtures.ts";
import {
  createCodingTestApp,
  makeCodingMockDeps,
} from "./admin-ui-coding.fixtures.ts";
import type { PrListItem } from "./admin-ui-work-item-pages.ts";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";
import { uiTaskStoreFetchers } from "./task-store-ui-fetchers.ts";

// ─── Session detail page (ASV-1.1) ──────────────────────────────────────────

/** Agent service whose AGENT_ID owns the fixtures' repo (ACM-7.8 repo scope). */
function repoAgentService() {
  return {
    listAll: async () => [],
    listByIds: async () => [
      {
        id: AGENT_ID,
        name: "Test Agent",
        slackId: null,
        selfHosted: false,
        specialty: "coding",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-01"),
        repos: ["example-org/example-repo"],
      },
    ],
    searchByName: async () => [],
    listOptions: async () => [],
    create: async () => {
      throw new Error("not used");
    },
    delete: async () => {},
    getDetail: async () => {
      throw new Error("not used");
    },
    updateFields: async () => {
      throw new Error("not used");
    },
  };
}

describe("admin UI — session detail page", () => {
  let cookie: string;

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  it("GET /admin/sessions/:id renders stat cards + task table grouped by ready/in_progress/blocked/closed", async () => {
    const mockTasks = [
      {
        id: "task-1",
        title: "Build auth module",
        status: "pending",
        state: "ready" as const,
        session: "session-abc",
        repo: "example-org/example-repo",
        layer: "Backend",
        hours: 2,
        assignee: null,
        claimedBy: null,
      },
      {
        id: "task-2",
        title: "Ship the feature",
        status: "done",
        state: "closed" as const,
        session: "session-abc",
        repo: "example-org/example-repo",
        layer: "Frontend",
        hours: 3,
        assignee: null,
        claimedBy: null,
      },
    ];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async (params) => {
          expect(params.get("session")).toBe("session-abc");
          return {
            tasks: mockTasks,
            total: mockTasks.length,
            limit: 500,
          };
        },
      }),
    );
    const res = await app.request("/admin/sessions/session-abc", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Build auth module");
    expect(html).toContain("Ship the feature");
    // Ready/in_progress/blocked/closed grouping present — task-1 is pending
    // with no blockedBy entries (ready), task-2 is done (closed).
    expect(html).toMatch(/1[^0-9]*ready/i);
    expect(html).toMatch(/1[^0-9]*closed/i);
    expect(html).toContain("Ready (1)");
    expect(html).toContain("Closed (1)");
    // Status column
    expect(html).toContain("Status");
  });

  it("GET /admin/sessions/:id renders a sensible empty state for a session with no tasks", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: [],
          total: 0,
          limit: 500,
        }),
      }),
    );
    const res = await app.request("/admin/sessions/empty-session", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.toLowerCase()).toContain("no tasks");
  });

  it("GET /admin/sessions/:id requests sort=desc from the task store", async () => {
    const capturedParams: URLSearchParams[] = [];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async (params) => {
          capturedParams.push(params);
          return { tasks: [], total: 0, limit: 500 };
        },
      }),
    );
    const res = await app.request("/admin/sessions/session-abc", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    expect(capturedParams.length).toBe(1);
    expect(capturedParams[0].get("sort")).toBe("desc");
  });

  it("GET /admin/sessions/:id?from=<valid task list URL> round-trips into the ← Tasks back link", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: [],
          total: 0,
          limit: 500,
        }),
      }),
    );
    const from = "/admin/tasks?status=in_progress&page=2";
    const res = await app.request(
      `/admin/sessions/session-abc?from=${encodeURIComponent(from)}`,
      { headers: { Cookie: `admin_session=${cookie}` } },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(
      `<a href="${from.replace(/&/g, "&amp;")}" style="color:var(--vos-text-muted, #6b7280);font-size:13px;text-decoration:none">← Tasks</a>`,
    );
  });

  it("GET /admin/sessions/:id?from=<valid task detail URL> round-trips into the ← Tasks back link", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: [],
          total: 0,
          limit: 500,
        }),
      }),
    );
    const from = "/admin/tasks/task-42";
    const res = await app.request(
      `/admin/sessions/session-abc?from=${encodeURIComponent(from)}`,
      { headers: { Cookie: `admin_session=${cookie}` } },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(
      `<a href="${from}" style="color:var(--vos-text-muted, #6b7280);font-size:13px;text-decoration:none">← Tasks</a>`,
    );
  });

  it.each([
    ["https://evil.com", "absolute URL"],
    ["//evil.com", "protocol-relative URL"],
    ["javascript:alert(1)", "javascript: URI"],
    ["/admin/other", "different admin path"],
  ])(
    "GET /admin/sessions/:id?from=<malicious %s (%s)> falls back to /admin/tasks",
    async (maliciousFrom) => {
      const app = createCodingTestApp(
        makeCodingMockDeps({
          fetchTaskStoreTasks: async () => ({
            tasks: [],
            total: 0,
            limit: 500,
          }),
        }),
      );
      const res = await app.request(
        `/admin/sessions/session-abc?from=${encodeURIComponent(maliciousFrom)}`,
        { headers: { Cookie: `admin_session=${cookie}` } },
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(
        `<a href="/admin/tasks" style="color:var(--vos-text-muted, #6b7280);font-size:13px;text-decoration:none">← Tasks</a>`,
      );
      expect(html).not.toContain(maliciousFrom);
    },
  );

  // ─── Needs-you panel + header state badge (SESH-5.1) ──────────────────────

  it("a waiting session (blocked task) shows the Needs-you panel with Blocked badge + reason + since + task link", async () => {
    const mockTasks = [
      {
        id: "task-blocked",
        title: "Stuck task",
        status: "blocked",
        session: "session-waiting",
        repo: "example-org/example-repo",
        assignee: null,
        claimedBy: null,
        blockedReason: "Needs a human decision",
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
    ];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreSession: async () =>
          ({
            agentIds: [],
            repos: [],
            state: "waiting",
            waitingSince: "2026-09-01T00:00:00.000Z",
            waitingTasks: [
              { id: "task-blocked", kind: "blocked", title: "Stuck task" },
            ],
          }) as never,
        fetchTaskStoreTasks: async () => ({
          tasks: mockTasks,
          total: mockTasks.length,
          limit: 500,
        }),
      }),
    );
    const res = await app.request("/admin/sessions/session-waiting", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Needs you");
    expect(html).toContain("Blocked");
    expect(html).toContain("Needs a human decision");
    expect(html).toContain("2026-09-01T00:00:00.000Z");
    expect(html).toContain('href="/admin/tasks/task-blocked"');
    expect(html).toContain("/shipwright:unblock task-blocked");
    expect(html).toContain('data-copy="/shipwright:unblock task-blocked"');
    // Header state badge
    expect(html).toContain("Waiting");
    expect(html).toContain("Waiting since");
  });

  it("a waiting session (hitl task, no unmet dependency) shows the Needs-you panel with HITL badge + fixed hint", async () => {
    const mockTasks = [
      {
        id: "task-hitl",
        title: "Needs a human",
        status: "in_progress",
        session: "session-hitl-waiting",
        repo: "example-org/example-repo",
        assignee: null,
        claimedBy: null,
        hitl: true,
        updatedAt: "2026-09-02T00:00:00.000Z",
      },
    ];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreSession: async () =>
          ({
            agentIds: [],
            repos: [],
            state: "waiting",
            waitingSince: "2026-09-02T00:00:00.000Z",
            waitingTasks: [
              { id: "task-hitl", kind: "hitl", title: "Needs a human" },
            ],
          }) as never,
        fetchTaskStoreTasks: async () => ({
          tasks: mockTasks,
          total: mockTasks.length,
          limit: 500,
        }),
      }),
    );
    const res = await app.request("/admin/sessions/session-hitl-waiting", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Needs you");
    expect(html).toContain("HITL");
    expect(html).toContain("Needs human via /shipwright:hitl");
    expect(html).toContain("/shipwright:hitl task-hitl");
  });

  it("a waiting session (pr_blocked task) shows the Needs-you panel with PR blocked badge + the PR's blockedReason + a PR link", async () => {
    const PR_BLOCKED: PrListItem = {
      id: "pr-block-1",
      repo: "example-org/example-repo",
      prNumber: 55,
      staged: false,
      state: "open",
      reviewState: "in_review",
      patchCycles: 0,
      reviewCycles: 0,
      blocked: true,
      blockedReason: "CI failing",
    };
    const mockTasks = [
      {
        id: "task-pr-blocked",
        title: "PR is blocked",
        status: "pr_open",
        session: "session-pr-blocked",
        repo: "example-org/example-repo",
        assignee: null,
        claimedBy: null,
        pr: 55,
        prUrl: "https://github.com/example-org/example-repo/pull/55",
        updatedAt: "2026-09-03T00:00:00.000Z",
      },
    ];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreSession: async () =>
          ({
            agentIds: [],
            repos: [],
            state: "waiting",
            waitingSince: "2026-09-03T00:00:00.000Z",
            waitingTasks: [
              {
                id: "task-pr-blocked",
                kind: "pr_blocked",
                title: "PR is blocked",
              },
            ],
          }) as never,
        fetchTaskStoreTasks: async () => ({
          tasks: mockTasks,
          total: mockTasks.length,
          limit: 500,
        }),
        fetchTaskStorePrs: async () => ({
          prs: [PR_BLOCKED],
          total: 1,
          limit: 50,
        }),
      }),
    );
    const res = await app.request("/admin/sessions/session-pr-blocked", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Needs you");
    expect(html).toContain("PR blocked");
    expect(html).toContain("CI failing");
    expect(html).toContain(
      'href="https://github.com/example-org/example-repo/pull/55"',
    );
    expect(html).toContain("/shipwright:unblock task-pr-blocked");
  });

  it("a non-waiting session (all active/closed) shows no Needs-you panel and no Waiting header state", async () => {
    const mockTasks = [
      {
        id: "task-active",
        title: "In progress work",
        status: "in_progress",
        session: "session-active",
        repo: "example-org/example-repo",
        assignee: null,
        claimedBy: null,
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
      {
        id: "task-done",
        title: "Finished work",
        status: "done",
        session: "session-active",
        repo: "example-org/example-repo",
        assignee: null,
        claimedBy: null,
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
    ];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: mockTasks,
          total: mockTasks.length,
          limit: 500,
        }),
      }),
    );
    const res = await app.request("/admin/sessions/session-active", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("Needs you");
    expect(html).not.toContain("Waiting since");
  });

  it("renders the task-store's state and rollup as served, deriving nothing locally", async () => {
    // Deliberately contradicts what the raw fields imply (status "blocked" and
    // a pending task with no blockers): the page must show what the task-store
    // said, not recompute it.
    const mockTasks = [
      {
        id: "task-a",
        title: "Looks blocked",
        status: "blocked",
        state: "ready" as const,
        session: "session-served",
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
      {
        id: "task-b",
        title: "Looks ready",
        status: "pending",
        state: "blocked" as const,
        session: "session-served",
        updatedAt: "2026-09-01T00:00:00.000Z",
      },
    ];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: mockTasks,
          total: mockTasks.length,
          limit: 500,
        }),
        fetchTaskStoreSession: async () =>
          ({
            agentIds: [],
            repos: [],
            state: "active",
            waitingSince: null,
            waitingTasks: [],
          }) as never,
      }),
    );
    const res = await app.request("/admin/sessions/session-served", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Ready (1)");
    expect(html).toContain("Blocked (1)");
    expect(html).toContain(">Active<");
    expect(html).not.toContain("Needs you");
  });

  it("GET /admin/sessions/:id unauthenticated redirects to /admin/login", async () => {
    const app = createCodingTestApp(makeCodingMockDeps());
    const res = await app.request("/admin/sessions/session-abc", {
      headers: { "Sec-Fetch-Mode": "navigate" },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(
      `/admin/login?returnTo=${encodeURIComponent("/admin/sessions/session-abc")}`,
    );
  });

  it("unauthenticated non-navigation request to /admin/sessions/session-abc returns 401 signed_out", async () => {
    const app = createCodingTestApp(makeCodingMockDeps());
    const res = await app.request("/admin/sessions/session-abc");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "signed_out" });
  });

  it("GET /admin/sessions/:id degrades gracefully when fetchTaskStoreTasks is not configured", async () => {
    const app = createCodingTestApp(makeCodingMockDeps({}));
    const res = await app.request("/admin/sessions/session-abc", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Task store unavailable");
  });

  // ─── Flash banner + removed admin actions at the route (SAR-1.1) ──────────
  //
  // The GET route's query-param-to-notice mapping is route-level glue, so it
  // is covered here. Archive/unarchive/rename controls no longer exist.

  it("GET /admin/sessions/:id?success=assigned renders the success flash banner", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: [],
          total: 0,
          limit: 500,
        }),
      }),
    );
    const res = await app.request(
      "/admin/sessions/session-abc?success=assigned",
      {
        headers: { Cookie: `admin_session=${cookie}` },
      },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('class="alert alert-success"');
    expect(html).toContain("Session assigned to you.");
  });

  it("GET /admin/sessions/:id?error=assign_failed renders the error flash banner", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: [],
          total: 0,
          limit: 500,
        }),
      }),
    );
    const res = await app.request(
      "/admin/sessions/session-abc?error=assign_failed",
      { headers: { Cookie: `admin_session=${cookie}` } },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('class="alert alert-error"');
    expect(html).toContain("Failed to assign the session to you.");
  });

  it("GET /admin/sessions/:id as admin renders no archive/unarchive/rename controls", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: [],
          total: 0,
          limit: 500,
        }),
      }),
    );
    const res = await app.request("/admin/sessions/session-abc", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("/admin/sessions/session-abc/archive");
    expect(html).not.toContain("/admin/sessions/session-abc/unarchive");
    expect(html).not.toContain("/admin/sessions/session-abc/rename");
    expect(html).not.toContain("Admin actions");
  });

  it("GET /admin/sessions/:id as a visible member never renders the archive/unarchive/rename controls", async () => {
    const memberEmail = "member-no-admin-actions@example.com";
    const memberCookie = await makeSessionCookie(
      SESSION_SECRET,
      "google-sub-member-no-admin-actions",
      memberEmail,
      false,
    );
    const mockTasks = [
      {
        id: "task-1",
        title: "Build auth module",
        status: "pending",
        session: "session-member-visible",
        repo: "example-org/example-repo",
        assignee: AGENT_ID,
        claimedBy: null,
      },
    ];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        agentMemberService: {
          listByEmail: async (email: string) =>
            email === memberEmail
              ? [
                  agentMemberRow({
                    id: "m1",
                    agentId: AGENT_ID,
                    email: memberEmail,
                    createdAt: new Date("2024-01-01"),
                  }),
                ]
              : [],
          exists: async () => false,
          add: async () =>
            agentMemberRow({
              id: "m1",
              agentId: AGENT_ID,
              email: memberEmail,
              createdAt: new Date(),
            }),
          remove: async () => {},
          listByAgentId: async () => [],
        },
        agentService: repoAgentService(),
        fetchTaskStoreTasks: async () => ({
          tasks: mockTasks,
          total: mockTasks.length,
          limit: 500,
        }),
      }),
    );
    const res = await app.request("/admin/sessions/session-member-visible", {
      headers: { Cookie: `admin_session=${memberCookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain(
      "/admin/sessions/session-member-visible/archive",
    );
    expect(html).not.toContain(
      "/admin/sessions/session-member-visible/unarchive",
    );
    expect(html).not.toContain("/admin/sessions/session-member-visible/rename");
  });

  // SESH-4.2: the flat `if (!isAdmin) 403` gate is replaced by a
  // session-scope.ts-based visibility check derived from the session's own
  // tasks (assignee/claimedBy → agentIds, repo → repos). This is an
  // intentional behavior change, not a regression — a member can now reach
  // a session detail page they're scoped to see, and is 404'd (not 403'd)
  // on one they aren't.
  describe("GET /admin/sessions/:id — member scope gate (SESH-4.2)", () => {
    const MEMBER_EMAIL = "member@example.com";

    it("a member sees a session detail page when one of its tasks is assigned to their agent", async () => {
      const memberCookie = await makeSessionCookie(
        SESSION_SECRET,
        "google-sub-member",
        MEMBER_EMAIL,
        false,
      );
      const mockTasks = [
        {
          id: "task-1",
          title: "Build auth module",
          status: "pending",
          session: "session-visible",
          repo: "example-org/example-repo",
          assignee: AGENT_ID,
          claimedBy: null,
        },
      ];
      const app = createCodingTestApp(
        makeCodingMockDeps({
          agentMemberService: {
            listByEmail: async (email: string) =>
              email === MEMBER_EMAIL
                ? [
                    agentMemberRow({
                      id: "m1",
                      agentId: AGENT_ID,
                      email: MEMBER_EMAIL,
                      createdAt: new Date("2024-01-01"),
                    }),
                  ]
                : [],
            exists: async () => false,
            add: async () =>
              agentMemberRow({
                id: "m1",
                agentId: AGENT_ID,
                email: MEMBER_EMAIL,
                createdAt: new Date(),
              }),
            remove: async () => {},
            listByAgentId: async () => [],
          },
          agentService: repoAgentService(),
          fetchTaskStoreTasks: async () => ({
            tasks: mockTasks,
            total: mockTasks.length,
            limit: 500,
          }),
        }),
      );
      const res = await app.request("/admin/sessions/session-visible", {
        headers: { Cookie: `admin_session=${memberCookie}` },
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Build auth module");
    });

    it("a member does not see out-of-scope tasks on a session with mixed-repo tasks", async () => {
      const memberCookie = await makeSessionCookie(
        SESSION_SECRET,
        "google-sub-member",
        MEMBER_EMAIL,
        false,
      );
      const mockTasks = [
        {
          id: "task-in",
          title: "In scope task",
          status: "pending",
          session: "session-mixed",
          repo: "example-org/example-repo",
          assignee: AGENT_ID,
          claimedBy: null,
        },
        {
          id: "task-out",
          title: "Secret out of scope task",
          status: "pending",
          session: "session-mixed",
          repo: "other-org/other-repo",
          assignee: null,
          claimedBy: null,
        },
      ];
      const seen: string[] = [];
      const app = createCodingTestApp(
        makeCodingMockDeps({
          agentMemberService: {
            listByEmail: async (email: string) =>
              email === MEMBER_EMAIL
                ? [
                    agentMemberRow({
                      id: "m1",
                      agentId: AGENT_ID,
                      email: MEMBER_EMAIL,
                      createdAt: new Date("2024-01-01"),
                    }),
                  ]
                : [],
            exists: async () => false,
            add: async () =>
              agentMemberRow({
                id: "m1",
                agentId: AGENT_ID,
                email: MEMBER_EMAIL,
                createdAt: new Date(),
              }),
            remove: async () => {},
            listByAgentId: async () => [],
          },
          agentService: repoAgentService(),
          fetchTaskStoreTasks: async (params: URLSearchParams) => {
            seen.push(params.get("repos") ?? "");
            // The task store applies the repo scope; the page no longer re-filters.
            const repos = (params.get("repos") ?? "")
              .split(",")
              .filter(Boolean);
            const scoped = repos.length
              ? mockTasks.filter((t) => repos.includes(t.repo))
              : mockTasks;
            return { tasks: scoped, total: scoped.length, limit: 500 };
          },
        }),
      );
      const res = await app.request("/admin/sessions/session-mixed", {
        headers: { Cookie: `admin_session=${memberCookie}` },
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("In scope task");
      expect(html).not.toContain("Secret out of scope task");
      expect(seen[0]).toContain("example-org/example-repo");
    });

    it("a member never sees the rollup's waiting entries for out-of-scope tasks", async () => {
      const memberCookie = await makeSessionCookie(
        SESSION_SECRET,
        "google-sub-member",
        MEMBER_EMAIL,
        false,
      );
      const inScope = {
        id: "task-in",
        title: "In scope task",
        status: "pending",
        state: "ready" as const,
        session: "session-mixed",
        repo: "example-org/example-repo",
        assignee: AGENT_ID,
        claimedBy: null,
      };
      const memberDeps = {
        agentMemberService: {
          listByEmail: async (email: string) =>
            email === MEMBER_EMAIL
              ? [
                  agentMemberRow({
                    id: "m1",
                    agentId: AGENT_ID,
                    email: MEMBER_EMAIL,
                    createdAt: new Date("2024-01-01"),
                  }),
                ]
              : [],
          exists: async () => false,
          add: async () =>
            agentMemberRow({
              id: "m1",
              agentId: AGENT_ID,
              email: MEMBER_EMAIL,
              createdAt: new Date(),
            }),
          remove: async () => {},
          listByAgentId: async () => [],
        },
        agentService: repoAgentService(),
      };

      // Only the out-of-scope task is waiting: no panel, no Waiting badge.
      const onlyOut = createCodingTestApp(
        makeCodingMockDeps({
          ...memberDeps,
          fetchTaskStoreSession: async () =>
            ({
              agentIds: [],
              repos: ["example-org/example-repo", "other-org/other-repo"],
              state: "waiting",
              waitingSince: "2026-09-01T00:00:00.000Z",
              waitingTasks: [
                {
                  id: "task-out",
                  kind: "hitl",
                  title: "Secret out of scope task",
                },
              ],
            }) as never,
          fetchTaskStoreTasks: async () => ({
            tasks: [inScope],
            total: 1,
            limit: 500,
          }),
        }),
      );
      const res = await onlyOut.request("/admin/sessions/session-mixed", {
        headers: { Cookie: `admin_session=${memberCookie}` },
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("In scope task");
      expect(html).not.toContain("Secret out of scope task");
      expect(html).not.toContain("task-out");
      expect(html).not.toContain("Needs you");
      expect(html).not.toContain("Waiting since");
      expect(html).not.toContain(">Waiting<");
      expect(html).not.toContain("other-org/other-repo");

      // Mixed: the in-scope waiting entry still renders, the other doesn't.
      const mixed = createCodingTestApp(
        makeCodingMockDeps({
          ...memberDeps,
          fetchTaskStoreSession: async () =>
            ({
              agentIds: [],
              repos: [],
              state: "waiting",
              waitingSince: "2026-09-01T00:00:00.000Z",
              waitingTasks: [
                { id: "task-in", kind: "hitl", title: "In scope task" },
                {
                  id: "task-out",
                  kind: "blocked",
                  title: "Secret out of scope task",
                },
              ],
            }) as never,
          fetchTaskStoreTasks: async () => ({
            tasks: [inScope],
            total: 1,
            limit: 500,
          }),
        }),
      );
      const res2 = await mixed.request("/admin/sessions/session-mixed", {
        headers: { Cookie: `admin_session=${memberCookie}` },
      });
      expect(res2.status).toBe(200);
      const html2 = await res2.text();
      expect(html2).toContain("Needs you");
      expect(html2).toContain("/shipwright:hitl");
      expect(html2).not.toContain("Secret out of scope task");
      expect(html2).not.toContain("/shipwright:unblock task-out");
      expect(html2).not.toContain("Waiting since");
    });

    it("a member sees totals scoped to their visible tasks, not the whole session's", async () => {
      const memberCookie = await makeSessionCookie(
        SESSION_SECRET,
        "google-sub-member",
        MEMBER_EMAIL,
        false,
      );
      const inScope = {
        id: "task-in",
        title: "In scope task",
        status: "pending",
        state: "ready" as const,
        session: "session-mixed",
        repo: "example-org/example-repo",
        assignee: AGENT_ID,
        claimedBy: null,
        hours: 2,
        layer: "Backend",
      };
      const app = createCodingTestApp(
        makeCodingMockDeps({
          agentMemberService: {
            listByEmail: async (email: string) =>
              email === MEMBER_EMAIL
                ? [
                    agentMemberRow({
                      id: "m1",
                      agentId: AGENT_ID,
                      email: MEMBER_EMAIL,
                      createdAt: new Date("2024-01-01"),
                    }),
                  ]
                : [],
            exists: async () => false,
            add: async () =>
              agentMemberRow({
                id: "m1",
                agentId: AGENT_ID,
                email: MEMBER_EMAIL,
                createdAt: new Date(),
              }),
            remove: async () => {},
            listByAgentId: async () => [],
          },
          agentService: repoAgentService(),
          fetchTaskStoreSession: async () =>
            ({
              agentIds: [],
              repos: [],
              totalHours: 987,
              distinctLayers: 654,
              waitingTasks: [],
            }) as never,
          fetchTaskStoreTasks: async () => ({
            tasks: [inScope],
            total: 1,
            limit: 500,
          }),
        }),
      );
      const res = await app.request("/admin/sessions/session-mixed", {
        headers: { Cookie: `admin_session=${memberCookie}` },
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      // whole-session rollup numbers must not leak to a member
      expect(html).not.toContain(">987<");
      expect(html).not.toContain(">654<");
      // visible-task totals: 2 hours, 1 layer
      expect(html).toContain(">2<");
      expect(html).toContain(">1<");
    });

    it("a member gets 404 (not 403) on a session none of whose tasks belong to their agent or repos", async () => {
      const memberCookie = await makeSessionCookie(
        SESSION_SECRET,
        "google-sub-member",
        MEMBER_EMAIL,
        false,
      );
      const mockTasks = [
        {
          id: "task-1",
          title: "Someone else's task",
          status: "pending",
          session: "session-hidden",
          repo: "other-org/other-repo",
          assignee: "agent-other",
          claimedBy: null,
        },
      ];
      const app = createCodingTestApp(
        makeCodingMockDeps({
          agentMemberService: {
            listByEmail: async (email: string) =>
              email === MEMBER_EMAIL
                ? [
                    agentMemberRow({
                      id: "m1",
                      agentId: AGENT_ID,
                      email: MEMBER_EMAIL,
                      createdAt: new Date("2024-01-01"),
                    }),
                  ]
                : [],
            exists: async () => false,
            add: async () =>
              agentMemberRow({
                id: "m1",
                agentId: AGENT_ID,
                email: MEMBER_EMAIL,
                createdAt: new Date(),
              }),
            remove: async () => {},
            listByAgentId: async () => [],
          },
          agentService: {
            listAll: async () => [],
            listByIds: async () => [
              {
                id: AGENT_ID,
                name: "Test Agent",
                slackId: null,
                selfHosted: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                repos: ["example-org/example-repo"],
              },
            ],
            searchByName: async () => [],
            listOptions: async () => [],
            create: async () => {
              throw new Error("not used");
            },
            delete: async () => {},
            getDetail: async () => {
              throw new Error("not used");
            },
            updateFields: async () => {
              throw new Error("not used");
            },
          },
          fetchTaskStoreTasks: async () => ({
            tasks: mockTasks,
            total: mockTasks.length,
            limit: 500,
          }),
        }),
      );
      const res = await app.request("/admin/sessions/session-hidden", {
        headers: { Cookie: `admin_session=${memberCookie}` },
      });
      expect(res.status).toBe(404);
    });

    it("a member with zero memberships gets 404 on any session", async () => {
      const outsiderCookie = await makeSessionCookie(
        SESSION_SECRET,
        "google-sub-outsider",
        "outsider@example.com",
        false,
      );
      const mockTasks = [
        {
          id: "task-1",
          title: "Some task",
          status: "pending",
          session: "session-abc",
          repo: "example-org/example-repo",
          assignee: AGENT_ID,
          claimedBy: null,
        },
      ];
      const app = createCodingTestApp(
        makeCodingMockDeps({
          fetchTaskStoreTasks: async () => ({
            tasks: mockTasks,
            total: mockTasks.length,
            limit: 500,
          }),
        }),
      );
      const res = await app.request("/admin/sessions/session-abc", {
        headers: { Cookie: `admin_session=${outsiderCookie}` },
      });
      expect(res.status).toBe(404);
    });

    it("admin still sees any session detail page regardless of scope", async () => {
      const mockTasks = [
        {
          id: "task-1",
          title: "Some task",
          status: "pending",
          session: "session-abc",
          repo: "example-org/example-repo",
          assignee: "agent-other",
          claimedBy: null,
        },
      ];
      const app = createCodingTestApp(
        makeCodingMockDeps({
          fetchTaskStoreTasks: async () => ({
            tasks: mockTasks,
            total: mockTasks.length,
            limit: 500,
          }),
        }),
      );
      const res = await app.request("/admin/sessions/session-abc", {
        headers: { Cookie: `admin_session=${cookie}` },
      });
      expect(res.status).toBe(200);
    });

    // The derived agentIds must follow the task-store rollup's precedence
    // (`claimedBy ?? assignee` — one id per task, claimedBy wins), not the
    // union of both fields: after a reassignment the old assignee's members
    // must lose access, matching what the list page hides.
    it("a reassigned task (claimedBy wins over assignee) 404s the old assignee's member", async () => {
      const memberCookie = await makeSessionCookie(
        SESSION_SECRET,
        "google-sub-member",
        MEMBER_EMAIL,
        false,
      );
      const mockTasks = [
        {
          id: "task-1",
          title: "Reassigned task",
          status: "pending",
          session: "session-reassigned",
          repo: "other-org/other-repo",
          // AGENT_ID was the original assignee; the task has since been
          // claimed by a different agent, so the rollup reports only
          // "agent-other".
          assignee: AGENT_ID,
          claimedBy: "agent-other",
        },
      ];
      const app = createCodingTestApp(
        makeCodingMockDeps({
          agentMemberService: {
            listByEmail: async (email: string) =>
              email === MEMBER_EMAIL
                ? [
                    agentMemberRow({
                      id: "m1",
                      agentId: AGENT_ID,
                      email: MEMBER_EMAIL,
                      createdAt: new Date("2024-01-01"),
                    }),
                  ]
                : [],
            exists: async () => false,
            add: async () =>
              agentMemberRow({
                id: "m1",
                agentId: AGENT_ID,
                email: MEMBER_EMAIL,
                createdAt: new Date(),
              }),
            remove: async () => {},
            listByAgentId: async () => [],
          },
          agentService: {
            listAll: async () => [],
            listByIds: async () => [
              {
                id: AGENT_ID,
                name: "Test Agent",
                slackId: null,
                selfHosted: false,
                specialty: "coding",
                createdAt: new Date("2024-01-01"),
                updatedAt: new Date("2024-01-01"),
                repos: ["example-org/example-repo"],
              },
            ],
            searchByName: async () => [],
            listOptions: async () => [],
            create: async () => {
              throw new Error("not used");
            },
            delete: async () => {},
            getDetail: async () => {
              throw new Error("not used");
            },
            updateFields: async () => {
              throw new Error("not used");
            },
          },
          fetchTaskStoreTasks: async () => ({
            tasks: mockTasks,
            total: mockTasks.length,
            limit: 500,
          }),
        }),
      );
      const res = await app.request("/admin/sessions/session-reassigned", {
        headers: { Cookie: `admin_session=${memberCookie}` },
      });
      expect(res.status).toBe(404);
    });

    // Degraded mode: tasks can't be fetched, so scope can't be verified
    // either way. Like every other degraded-mode route, render 200 with the
    // "unavailable" banner rather than 404ing legitimate members.
    it("degrades to 200 + banner for a member (not 404) when fetchTaskStoreTasks is absent", async () => {
      const memberCookie = await makeSessionCookie(
        SESSION_SECRET,
        "google-sub-member",
        MEMBER_EMAIL,
        false,
      );
      const app = createCodingTestApp(makeCodingMockDeps({}));
      const res = await app.request("/admin/sessions/session-abc", {
        headers: { Cookie: `admin_session=${memberCookie}` },
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Task store unavailable");
    });

    it("degrades to 200 + banner for a member (not 404) when fetchTaskStoreTasks throws", async () => {
      const memberCookie = await makeSessionCookie(
        SESSION_SECRET,
        "google-sub-member",
        MEMBER_EMAIL,
        false,
      );
      const app = createCodingTestApp(
        makeCodingMockDeps({
          agentMemberService: {
            listByEmail: async () => [
              agentMemberRow({
                id: "m1",
                agentId: AGENT_ID,
                email: MEMBER_EMAIL,
                createdAt: new Date("2024-01-01"),
              }),
            ],
            exists: async () => false,
            add: async () => {
              throw new Error("not used");
            },
            remove: async () => {},
            listByAgentId: async () => [],
          },
          agentService: repoAgentService(),
          fetchTaskStoreTasks: async () => {
            throw new Error("task store down");
          },
        }),
      );
      const res = await app.request("/admin/sessions/session-abc", {
        headers: { Cookie: `admin_session=${memberCookie}` },
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Task store unavailable");
    });
  });

  // AC4/AC5: full round-trip — tasks list (with filters/page) → Session Detail
  // → back link returns to the exact originating list URL.
  it("round-trip: tasks list → Session Detail → back link returns to the originating list view", async () => {
    const mockTasks = [
      {
        id: "task-1",
        title: "Build auth module",
        status: "in_progress",
        session: "session-abc",
        repo: "example-org/example-repo",
        assignee: null,
        claimedBy: null,
      },
    ];
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: mockTasks,
          total: mockTasks.length,
          limit: 50,
        }),
      }),
    );
    const listRes = await app.request(
      "/admin/tasks?status=in_progress&owner=all",
      {
        headers: { Cookie: `admin_session=${cookie}` },
      },
    );
    expect(listRes.status).toBe(200);
    const listHtml = await listRes.text();
    const match = listHtml.match(
      /<a href="(\/admin\/sessions\/session-abc\?from=[^"]+)"/,
    );
    expect(match).not.toBeNull();
    const sessionHref = (match as RegExpMatchArray)[1].replace(/&amp;/g, "&");

    const sessionRes = await app.request(sessionHref, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(sessionRes.status).toBe(200);
    const sessionHtml = await sessionRes.text();
    expect(sessionHtml).toContain(
      `<a href="/admin/tasks?status=in_progress&amp;owner=all" style="color:var(--vos-text-muted, #6b7280);font-size:13px;text-decoration:none">← Tasks</a>`,
    );
  });

  // AC4/AC5: full round-trip — Task Detail → Session Detail → back link
  // returns to the originating task detail page.
  it("round-trip: Task Detail → Session Detail → back link returns to the originating task detail page", async () => {
    const mockTask = {
      id: "task-42",
      title: "Build the thing",
      status: "in_progress",
      session: "session-abc",
      repo: "org/repo",
    };
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTask: async (id: string) =>
          id === "task-42" ? mockTask : null,
        fetchTaskStoreTasks: async () => ({
          tasks: [],
          total: 0,
          limit: 500,
        }),
      }),
    );
    const taskRes = await app.request("/admin/tasks/task-42", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(taskRes.status).toBe(200);
    const taskHtml = await taskRes.text();
    const match = taskHtml.match(
      /<a href="(\/admin\/sessions\/session-abc\?from=[^"]+)"/,
    );
    expect(match).not.toBeNull();
    const sessionHref = (match as RegExpMatchArray)[1].replace(/&amp;/g, "&");

    const sessionRes = await app.request(sessionHref, {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(sessionRes.status).toBe(200);
    const sessionHtml = await sessionRes.text();
    expect(sessionHtml).toContain(
      `<a href="/admin/tasks/task-42" style="color:var(--vos-text-muted, #6b7280);font-size:13px;text-decoration:none">← Tasks</a>`,
    );
  });

  // ─── Follow removed (SFR-1.1) ──────────────────────────────────────────────

  it("renders no Follow button or follow script", async () => {
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: [],
          total: 0,
          limit: 500,
        }),
      }),
    );
    const res = await app.request("/admin/sessions/session-abc", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("session-follow-btn");
    expect(html).not.toContain("data-following");
    expect(html).not.toContain(">Follow<");
  });

  it("POST follow/unfollow routes no longer exist (404)", async () => {
    const app = createCodingTestApp(makeCodingMockDeps());
    for (const action of ["follow", "unfollow"]) {
      const res = await app.request(`/admin/sessions/session-abc/${action}`, {
        method: "POST",
        headers: { Cookie: `admin_session=${cookie}` },
      });
      expect(res.status).toBe(404);
    }
  });
});

// ─── Documents, owner and repos (PLU-5.1) ───────────────────────────────────

describe("admin UI — session detail documents block", () => {
  let cookie: string;
  const fetched: string[] = [];

  beforeAll(async () => {
    cookie = await makeSessionCookie();
  });

  afterEach(() => {
    fetched.length = 0;
  });

  const baseDoc = {
    kind: "spec" as const,
    number: 1,
    repo: "org/home",
    path: "planning/s/SPEC-0001.md",
    prUrl: null,
    prState: null as "open" | "merged" | "closed" | null,
  };

  function appWithSession(session: Record<string, unknown> | null) {
    return createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: [],
          total: 0,
          limit: 500,
        }),
        fetchTaskStoreSession: async () => session as never,
      }),
    );
  }

  it("renders owner, repos and a working link per merged and unmerged document, without calling GitHub", async () => {
    // Real task-store fetcher over an injected recording fetch: every
    // outbound URL is captured without touching globalThis.fetch.
    const session = {
      agentIds: [],
      repos: ["org/target"],
      owner: "dev@example.com",
      homeRepo: "org/home",
      documents: [
        { ...baseDoc, prState: "merged" as const },
        {
          ...baseDoc,
          path: "planning/s/SPEC-0002.md",
          prState: "open" as const,
          prUrl: "https://github.com/org/home/pull/9",
        },
        {
          ...baseDoc,
          kind: "plan",
          path: "planning/s/PLAN.md",
          prState: "closed" as const,
          prUrl: "https://github.com/org/home/pull/10",
        },
      ],
    };
    const fetchers = createTaskStoreFetchers({
      url: "http://task-store.test",
      adminToken: "t",
      fetch: async (input) => {
        fetched.push(String(input));
        return new Response(JSON.stringify(session), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    const app = createCodingTestApp(
      makeCodingMockDeps({
        fetchTaskStoreTasks: async () => ({
          tasks: [],
          total: 0,
          limit: 500,
        }),
        fetchTaskStoreSession:
          uiTaskStoreFetchers(fetchers).fetchTaskStoreSession,
      }),
    );
    const res = await app.request("/admin/sessions/s", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="session-documents"');
    expect(html).toContain(
      'href="https://github.com/org/home/blob/main/planning/s/SPEC-0001.md"',
    );
    expect(html).toContain('href="https://github.com/org/home/pull/9"');
    expect(html).not.toContain("pull/10");
    expect(html).toMatch(
      /<tr><th>Kind[\s\S]*?<\/th><th>Path<\/th><th>PR status[\s\S]*?<\/th><\/tr>/,
    );
    expect(html).toContain("merged</span>");
    expect(html).toContain("closed</span>");
    expect(html).toContain("Owner: <strong>dev@example.com</strong>");
    expect(html).toContain("org/target");
    expect(html).toContain("org/home");
    expect(fetched.length).toBeGreaterThan(0);
    expect(fetched.every((u) => u.startsWith("http://task-store.test/"))).toBe(
      true,
    );
    expect(fetched.filter((u) => u.includes("github.com"))).toEqual([]);
  });

  it("escapes document fields", async () => {
    const app = appWithSession({
      agentIds: [],
      repos: [],
      owner: "<b>x</b>@example.com",
      homeRepo: null,
      documents: [{ ...baseDoc, path: "a/<script>.md" }],
    });
    const res = await app.request("/admin/sessions/s", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    const html = await res.text();
    expect(html).not.toContain("<script>.md");
    expect(html).not.toContain("<b>x</b>");
  });

  it("renders without a Documents block when the session has none", async () => {
    const app = appWithSession({
      agentIds: [],
      repos: [],
      owner: null,
      homeRepo: null,
      documents: [],
    });
    const res = await app.request("/admin/sessions/s", {
      headers: { Cookie: `admin_session=${cookie}` },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("session-documents");
    expect(html).not.toContain("session-ownership");
  });

  it("renders without a Documents block when the session record is missing or fails", async () => {
    for (const fetcher of [
      async () => null,
      async () => {
        throw new Error("boom");
      },
    ]) {
      const app = createCodingTestApp(
        makeCodingMockDeps({
          fetchTaskStoreTasks: async () => ({
            tasks: [],
            total: 0,
            limit: 500,
          }),
          fetchTaskStoreSession: fetcher as never,
        }),
      );
      const res = await app.request("/admin/sessions/s", {
        headers: { Cookie: `admin_session=${cookie}` },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain("session-documents");
    }
  });
});
