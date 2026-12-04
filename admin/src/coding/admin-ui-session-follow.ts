/**
 * admin/src/coding/admin-ui-session-follow.ts
 * POST /admin/sessions/:slug/follow and /unfollow (SESH-6.2).
 *
 * Mirrors admin-ui-sessions.ts's shape (a self-contained, injectable
 * route-registration module registered into admin-ui.ts's app), but for
 * the follow/unfollow actions rather than the settings page.
 *
 * Follow enforces session visibility for non-admin members via
 * session-scope.ts's pure visibleAgentIdsFor()/isSessionVisible() helpers;
 * an admin's follow is checked against the session in the selected account
 * (`?account=`). Follow rows are keyed on account + slug, so the same slug in
 * two accounts is two independent follows. Unfollow does not check
 * visibility: removing
 * your own follow state doesn't require re-proving visibility, mirroring the
 * existing POST /admin/settings/notifications/unfollow route in
 * admin-ui-sessions.ts, which also skips the visibility check.
 */

import type { AdminUIEnv } from "@app-vitals/agent-admin/admin-ui";
import type { AgentMemberService } from "@app-vitals/agent-admin/agent-members";
import type { AgentService } from "@app-vitals/agent-admin/agents";
import {
  type CallerScopeResolver,
  memberOnlyCallerScopeResolver,
} from "@app-vitals/agent-admin/caller-scope";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { ACCOUNT_PARAM, ALL_ACCOUNTS } from "./account-selector.ts";
import type { SessionFollowService } from "./session-follow-service.ts";
import {
  accountIdFromCallerScope,
  agentIdScopeFromCallerScope,
  isSessionVisible,
  type SessionForVisibility,
} from "./session-scope.ts";

export interface SessionFollowRoutesDeps {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  sessionFollowService: Pick<SessionFollowService, "follow" | "unfollow">;
  agentMemberService: Pick<AgentMemberService, "listByEmail">;
  /** Account-aware scope resolver (SSP-2.1); defaults to AgentMember-only. */
  callerScopeResolver?: CallerScopeResolver;
  agentService: Pick<AgentService, "listByIds">;
  /**
   * Resolve a session's agentIds/repos for visibility checks. Only consulted
   * on the member path — admins always pass. If absent, members always get
   * 404 on follow (fail-closed — cannot verify visibility without it).
   */
  fetchTaskStoreSession?: (
    slug: string,
    accountId?: string,
  ) => Promise<SessionForVisibility | null>;
}

/**
 * Resolves whether the given non-admin member can see the session at `slug`.
 * Fails closed (returns false) whenever the session can't be confidently
 * resolved as visible — absent fetcher, missing session, or a lookup error.
 */
async function memberCanSeeSession(
  slug: string,
  userEmail: string,
  deps: SessionFollowRoutesDeps,
): Promise<SessionAccess | null> {
  if (!deps.fetchTaskStoreSession) return null;

  const resolver =
    deps.callerScopeResolver ??
    memberOnlyCallerScopeResolver(deps.agentMemberService);
  const callerScope = await resolver(userEmail, false);
  // SSP-6.8: an account user addresses the slug within their own account
  // only — another account's same-slug session is simply not found.
  const isMember =
    callerScope.kind === "scoped" && callerScope.role === "member";
  const accountId = accountIdFromCallerScope(callerScope);
  // A member (ACM-7.8) sees sessions by repo only, within their account,
  // exactly as the sessions list does; a non-member account user is scoped by
  // account alone.
  const accountScoped = accountId !== null && !isMember;

  let session: SessionForVisibility | null;
  try {
    session = await deps.fetchTaskStoreSession(slug, accountId ?? undefined);
  } catch (err) {
    // Fail closed, but leave an operational signal: without this, a task-store
    // outage degrades every member's follow into an indistinguishable 404.
    console.error("[session-follow] fetchTaskStoreSession failed:", err);
    return null;
  }
  if (!session) return null;

  const agentIds = agentIdScopeFromCallerScope(callerScope);
  const agents =
    accountScoped || agentIds === "all" || agentIds.length === 0
      ? []
      : await deps.agentService.listByIds(agentIds);
  const repos = agents.flatMap((agent) => agent.repos ?? []);

  const visible = isSessionVisible(session, {
    agentIds,
    repos,
    accountId,
    ...(isMember ? { repoOnly: true } : {}),
  });
  if (!visible) return null;
  return { accountId: session.accountId ?? accountId ?? undefined };
}

/** What a caller may follow: the account its follow row is keyed under. */
interface SessionAccess {
  accountId: string | undefined;
}

/**
 * An admin sees every account, so the follow is keyed on the account the
 * admin selected (`?account=`), confirmed against the session itself: a
 * session that does not exist in that account is a 404. Without a session
 * fetcher the selection alone keys the row.
 */
async function adminSessionAccess(
  slug: string,
  selectedAccountId: string | undefined,
  deps: SessionFollowRoutesDeps,
): Promise<SessionAccess | null> {
  if (!deps.fetchTaskStoreSession) return { accountId: selectedAccountId };
  let session: SessionForVisibility | null;
  try {
    session = await deps.fetchTaskStoreSession(slug, selectedAccountId);
  } catch (err) {
    console.error("[session-follow] fetchTaskStoreSession failed:", err);
    return null;
  }
  if (!session) return null;
  return { accountId: session.accountId ?? selectedAccountId };
}

/**
 * The account an admin's unfollow is keyed on. A selected account keys it
 * directly. With "all accounts" (no selection) the session's own account is
 * resolved, the same way follow keys the row, so the unfollow removes the
 * follow the admin made; an unfollow without an account only removes the
 * legacy account-less row. Never fails: a session that cannot be resolved
 * falls back to that legacy-only unfollow.
 */
async function adminUnfollowAccount(
  slug: string,
  selectedAccountId: string | undefined,
  deps: SessionFollowRoutesDeps,
): Promise<string | undefined> {
  if (selectedAccountId) return selectedAccountId;
  return (await adminSessionAccess(slug, undefined, deps))?.accountId;
}

/** The page's selected account: `?accountId=` (detail/list links) or `?account=`. */
function requestedAccount(c: Context): string | undefined {
  return c.req.query("accountId") ?? c.req.query(ACCOUNT_PARAM);
}

/** The `?account=` selection; the "all accounts" sentinel selects none. */
function selectedAccount(raw: string | undefined): string | undefined {
  return raw && raw !== ALL_ACCOUNTS ? raw : undefined;
}

async function callerAccountId(
  userEmail: string,
  deps: SessionFollowRoutesDeps,
): Promise<string | undefined> {
  const resolver =
    deps.callerScopeResolver ??
    memberOnlyCallerScopeResolver(deps.agentMemberService);
  return (
    accountIdFromCallerScope(await resolver(userEmail, false)) ?? undefined
  );
}

/**
 * Registers POST /admin/sessions/:slug/follow and /unfollow onto the given
 * app. Called from admin-ui.ts's createAdminUIApp() alongside its other
 * route-registration blocks.
 */
export function registerSessionFollowRoutes(
  app: Hono<AdminUIEnv>,
  deps: SessionFollowRoutesDeps,
): void {
  app.post("/admin/sessions/:slug/follow", deps.requireAuth, async (c) => {
    const slug = c.req.param("slug");
    const userEmail = c.var.userEmail;

    const access = c.var.isAdmin
      ? await adminSessionAccess(
          slug,
          selectedAccount(requestedAccount(c)),
          deps,
        )
      : await memberCanSeeSession(slug, userEmail, deps);
    if (!access) return new Response("Not Found", { status: 404 });

    await deps.sessionFollowService.follow(userEmail, slug, access.accountId);
    return c.json({ sessionSlug: slug, following: true }, 200);
  });

  app.post("/admin/sessions/:slug/unfollow", deps.requireAuth, async (c) => {
    const slug = c.req.param("slug");
    const userEmail = c.var.userEmail;

    // Removing your own follow needs no visibility proof, but it is still
    // keyed on account + slug so another account's same-slug follow stays.
    const accountId = c.var.isAdmin
      ? await adminUnfollowAccount(
          slug,
          selectedAccount(requestedAccount(c)),
          deps,
        )
      : await callerAccountId(userEmail, deps);
    await deps.sessionFollowService.unfollow(userEmail, slug, accountId);
    return c.json({ sessionSlug: slug, following: false }, 200);
  });
}
