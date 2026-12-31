/**
 * resolveVisibilityScope (account-consistency-2.4): a member's repo-only scope
 * is bound to their account, so a same-named repo in another account never
 * widens it.
 */

import { describe, expect, it, test } from "bun:test";
import type { CallerScopeResolver } from "@app-vitals/agent-admin/auth";
import {
  renderSessionsListPage,
  resolveVisibilityScope,
  type Session,
  type SessionsListAgentService,
  waitingStatusBadge,
} from "./admin-ui-sessions-list.ts";
import { isSessionVisible } from "./session-scope.ts";

const agentService = {
  listByIds: async () => [{ id: "agt-a", name: "A", repos: ["org/shared"] }],
} as unknown as SessionsListAgentService;

const resolver =
  (role: "owner" | "member"): CallerScopeResolver =>
  async () => ({
    kind: "scoped",
    accountId: "acct-a",
    agentIds: ["agt-a"],
    role,
  });

describe("resolveVisibilityScope", () => {
  it("binds a member's repo-only scope to their account", async () => {
    const scope = await resolveVisibilityScope(
      false,
      "m@example.com",
      resolver("member"),
      agentService,
    );
    expect(scope).toEqual({
      agentIds: ["agt-a"],
      repos: ["org/shared"],
      repoOnly: true,
      accountId: "acct-a",
    });
    // Same repo string, different account: hidden.
    expect(
      isSessionVisible(
        { agentIds: [], repos: ["org/shared"], accountId: "acct-b" },
        scope,
      ),
    ).toBe(false);
    expect(
      isSessionVisible(
        { agentIds: [], repos: ["org/shared"], accountId: "acct-a" },
        scope,
      ),
    ).toBe(true);
  });

  it("keeps an owner account-wide (no repoOnly)", async () => {
    const scope = await resolveVisibilityScope(
      false,
      "o@example.com",
      resolver("owner"),
      agentService,
    );
    expect(scope.accountId).toBe("acct-a");
    expect(scope.repoOnly).toBeUndefined();
  });
});

describe("resolveVisibilityScope — every caller shape", () => {
  const resolve = (
    isAdmin: boolean,
    scope: Awaited<ReturnType<CallerScopeResolver>>,
  ) =>
    resolveVisibilityScope(
      isAdmin,
      "u@example.com",
      async () => scope,
      agentService,
    );

  it("gives an admin every session without consulting the resolver", async () => {
    const scope = await resolveVisibilityScope(
      true,
      "a@example.com",
      async () => {
        throw new Error("must not be called");
      },
      agentService,
    );
    expect(scope).toEqual({ agentIds: "all", repos: [] });
  });

  it("keeps a role-less account caller account-wide", async () => {
    expect(
      await resolve(false, {
        kind: "scoped",
        accountId: "acct-a",
        agentIds: ["agt-a"],
      }),
    ).toEqual({ agentIds: ["agt-a"], repos: [], accountId: "acct-a" });
  });

  it("gives a caller with no account the agent/repo rule", async () => {
    expect(
      await resolve(false, {
        kind: "scoped",
        accountId: null,
        agentIds: ["agt-a"],
      }),
    ).toEqual({ agentIds: ["agt-a"], repos: ["org/shared"], repoOnly: true });
  });

  it("gives an 'all' resolver scope on a non-admin nothing", async () => {
    expect(await resolve(false, { kind: "all" })).toEqual({
      agentIds: [],
      repos: [],
    });
  });
});

describe("renderSessionsListPage — help tooltips (admin-ui-tooltips-6.1)", () => {
  const session = (slug: string, state: Session["state"]): Session => ({
    slug,
    title: slug,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    archivedAt: null,
    state,
    waitingSince: null,
    lastActivityAt: null,
    counts: { total: 2, open: 1, closed: 1 },
    agentIds: [],
    repos: [],
    waitingTasks: [],
    archived: false,
  });
  const filters = (archived: boolean) => ({
    repo: [],
    org: [],
    sort: "waitingSince" as const,
    archived,
    ownerView: { mode: "all" as const },
  });
  const render = (archived: boolean) =>
    renderSessionsListPage(
      [session("a", "waiting"), session("b", "active"), session("c", "closed")],
      filters(archived),
      false,
      "u@example.com",
      {},
      undefined,
      undefined,
      undefined,
      false,
      "user-1",
    );
  const count = (html: string, id: string) =>
    html.split(`id="help-${id}"`).length - 1;

  test.each([
    "sessions-overview",
    "sessions-section-waiting",
    "sessions-section-active",
    "sessions-section-closed",
    "sessions-open-total",
    "sessions-waiting-since",
    "sessions-waiting-status",
    "sessions-owner-view",
    "sessions-archived",
  ])("%s tooltip appears exactly once", (id) => {
    expect(count(render(false), id)).toBe(1);
  });

  test("archived view renders the archived and column tips once", () => {
    const html = render(true);
    for (const id of [
      "sessions-overview",
      "sessions-archived",
      "sessions-open-total",
      "sessions-waiting-since",
    ]) {
      expect(count(html, id)).toBe(1);
    }
    expect(count(html, "sessions-section-waiting")).toBe(0);
  });

  test("the overview tooltip sits in the page title and links to its docs section", () => {
    const html = render(false);
    const title =
      html.match(/<h1 class="page-title">[\s\S]*?<\/h1>/)?.[0] ?? "";
    expect(title).toContain('id="help-sessions-overview"');
    expect(title).toContain("admin-console-glossary/#sessions-overview");
  });
});

describe("waitingStatusBadge", () => {
  const w = (...kinds: Array<"hitl" | "blocked" | "pr_blocked">) =>
    kinds.map((kind, i) => ({ id: `t${i}`, kind }));
  test("hitl-only → HITL", () => {
    expect(waitingStatusBadge(w("hitl"))).toContain('badge-purple">HITL');
  });
  test("blocked-only → Blocked", () => {
    expect(waitingStatusBadge(w("blocked"))).toContain('badge-red">Blocked');
  });
  test("pr_blocked-only → Blocked", () => {
    expect(waitingStatusBadge(w("pr_blocked"))).toContain('badge-red">Blocked');
  });
  test("mixed → Blocked wins", () => {
    const html = waitingStatusBadge(w("hitl", "blocked"));
    expect(html).toContain("Blocked");
    expect(html).not.toContain("HITL");
  });
});
