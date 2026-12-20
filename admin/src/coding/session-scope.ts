/**
 * admin/src/coding/session-scope.ts
 *
 * Pure, no-I/O helpers deciding which sessions a caller is allowed to see:
 *
 *   1. visibleAgentIdsFor(isAdmin, memberships) — resolves the caller's
 *      accessible-agent-ids scope: "all" for an admin, or the list of agent
 *      ids the caller has a membership row for (possibly empty).
 *
 *   2. isSessionVisible(session, scope) — given a session-like value and a
 *      VisibilityScope, decides whether that session is visible: always true
 *      under the "all" scope, otherwise true iff the session's agentIds or
 *      repos intersects the scope's.
 *
 * Deliberately does not accept an email string or call
 * AgentMemberService.listByEmail() itself, even though the brief describes
 * visibleAgentIdsFor in terms of an email lookup. Doing that I/O here would
 * make this module untestable with plain fixtures (AC4 requires unit tests
 * with no I/O boundary). Real callers — the session list page, detail page,
 * follow routes, and the sweeper (none built yet) — already have `isAdmin`
 * from their own auth context (see admin/src/api-auth.ts's
 * createAdminAuthMiddleware) and can call
 * `agentMemberService.listByEmail(email)` themselves before invoking this
 * pure function. This mirrors the established pattern in
 * admin/src/coding/agent-work-queue-merge.ts, which similarly takes
 * already-resolved data rather than performing its own I/O.
 *
 * Also deliberately does not import Session (task-store/src/session-rollup.ts)
 * or AgentMember (admin/src/agent-members.ts) directly — those types are
 * owned elsewhere. Instead this module declares narrow local structural
 * interfaces containing only the fields it needs, so it stays decoupled and
 * trivially testable against plain object fixtures.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Minimal session shape the visibility check needs — a subset of
 * SessionRollup (task-store/src/session-rollup.ts), whose `agentIds` and
 * `repos` fields are always arrays (never undefined), deduped, and possibly
 * empty.
 */
export interface SessionForVisibility {
  agentIds: string[];
  repos: string[];
  /** The session's account (SSP-6.7). Required for account-scoped callers. */
  accountId?: string;
}

/**
 * Minimal membership shape visibleAgentIdsFor needs — a subset of
 * AgentMember (admin/src/agent-members.ts).
 */
export interface MembershipForScope {
  agentId: string;
}

/**
 * Minimal task shape deriveSessionVisibilityFromTasks needs — a subset of
 * both admin-ui-pages.ts's TaskItem and task-store's Task row.
 */
interface TaskForVisibility {
  assignee?: string | null;
  claimedBy?: string | null;
  repo?: string | null;
  accountId?: string;
}

/**
 * The caller's accessible-agent-ids scope: "all" for an admin (bypasses
 * every check), or the specific list of agent ids a member belongs to
 * (possibly empty — a member with zero memberships resolves to []).
 * Account-derived ids (SSP-2.1) are already folded in by the caller.
 */
type AgentIdScope = "all" | string[];

/**
 * The full visibility scope consumed by isSessionVisible(): the caller's
 * accessible agent ids (or "all") plus the repos they can see. `repos` is
 * resolved by the caller from the accessible agents' own `repos[]` fields
 * (admin/prisma/schema/ Agent model) — this module has no access to
 * Agent data and does not compute it. Shared by the session list page,
 * detail page, follow routes, and the sweeper so they all apply the same
 * visibility rule.
 */
export interface VisibilityScope {
  agentIds: AgentIdScope;
  repos: string[];
  /**
   * SSP-6.8: set for an account-bound caller. The session must belong to this
   * account — two accounts can share agent ids or repo strings, so overlap
   * never grants cross-account access. Without `repoOnly` (an owner) that is
   * the whole rule; with `repoOnly` (a member) the repo rule applies on top.
   * null/undefined keeps the AgentMember agent/repo rule (no account scope).
   */
  accountId?: string | null;
  /**
   * ACM-7.8: a member's visibility is repo-only — a session is visible iff it
   * has repos and every one is in `repos` (the task store's `?repos=` rule),
   * regardless of which agents touched it. When `accountId` is also set, the
   * session must additionally belong to that account.
   */
  repoOnly?: boolean;
}

// ─── Scope resolution ───────────────────────────────────────────────────────

/**
 * Resolve the caller's accessible-agent-ids scope. An admin sees every
 * agent ("all"), regardless of what memberships were passed in. A non-admin
 * (member) sees exactly the agent ids they hold a membership row for — []
 * for a member with zero memberships (AC3), not an error.
 */
export function visibleAgentIdsFor(
  isAdmin: boolean,
  memberships: MembershipForScope[],
  accountAgentIds: string[] = [],
): AgentIdScope {
  if (isAdmin) return "all";
  return [
    ...new Set([
      ...accountAgentIds,
      ...memberships.map((membership) => membership.agentId),
    ]),
  ];
}

/**
 * The account an account-scoped caller is pinned to (SSP-6.8), or null for an
 * admin or a caller without an account (no membership).
 */
export function accountIdFromCallerScope(scope: {
  kind: "all" | "scoped";
  accountId?: string | null;
}): string | null {
  return scope.kind === "scoped" ? (scope.accountId ?? null) : null;
}

/** Map a resolved CallerScope (caller-scope.ts) onto the AgentIdScope shape. */
export function agentIdScopeFromCallerScope(scope: {
  kind: "all" | "scoped";
  agentIds?: string[];
}): AgentIdScope {
  return scope.kind === "all" ? "all" : (scope.agentIds ?? []);
}

// ─── Derivation from a session's tasks ──────────────────────────────────────

/**
 * Derive a SessionForVisibility from the session task rows the caller is
 * allowed to see, for callers that already have those tasks in hand and would
 * otherwise have to refetch the session.
 *
 * This is a scoped view, not the session's rollup: a member's tasks are
 * already narrowed to their agents' repos, so the agent ids and repos here
 * cover only what that caller can see, and the session read's own
 * `agentIds`/`repos` (the whole session) are deliberately not used for the
 * check. A task carries ONE agent id — `claimedBy` wins over `assignee` — so
 * a task reassigned from agent-a to agent-b (`assignee: "agent-a"`,
 * `claimedBy: "agent-b"`) yields `["agent-b"]` and agent-a's members don't
 * retain access; unioning both fields would widen it.
 */
export function deriveSessionVisibilityFromTasks(
  tasks: TaskForVisibility[],
): SessionForVisibility {
  // A session's tasks all share its account (SSP-6.7); report it only when
  // that holds, so a mixed (admin, unscoped) fetch never claims one account.
  const accountIds = new Set(tasks.map((t) => t.accountId));
  const [accountId] = accountIds;
  return {
    ...(accountIds.size === 1 && accountId !== undefined ? { accountId } : {}),
    agentIds: [
      ...new Set(
        tasks
          .map((t) => t.claimedBy ?? t.assignee ?? null)
          .filter((id): id is string => id != null),
      ),
    ],
    repos: [
      ...new Set(
        tasks.map((t) => t.repo ?? null).filter((r): r is string => r != null),
      ),
    ],
  };
}

// ─── Visibility check ───────────────────────────────────────────────────────

/**
 * Decide whether a session is visible under the given scope.
 *
 * - "all" scope (admin): always visible (AC1), regardless of the session's
 *   agentIds/repos.
 * - Member scope: visible iff the session's agentIds intersects the scope's
 *   agentIds, OR the session's repos intersects the scope's repos (AC2). A
 *   scope built from zero memberships has empty agentIds/repos, so every
 *   session is correctly invisible (AC3) — no throw, just false.
 */
export function isSessionVisible(
  session: SessionForVisibility,
  scope: VisibilityScope,
): boolean {
  if (scope.agentIds === "all") return true;
  // An account-bound caller (owner or member) never sees another account's
  // session, whatever agents/repos it shares; a session with no accountId
  // fails closed.
  if (typeof scope.accountId === "string") {
    if (session.accountId !== scope.accountId) return false;
    if (!scope.repoOnly) return true;
  }
  if (scope.repoOnly) {
    return (
      session.repos.length > 0 &&
      session.repos.every((r) => scope.repos.includes(r))
    );
  }

  return (
    intersects(session.agentIds, scope.agentIds) ||
    intersects(session.repos, scope.repos)
  );
}

function intersects(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const set = new Set(b);
  return a.some((value) => set.has(value));
}

// ─── Task visibility ────────────────────────────────────────────────────────

/**
 * Decide whether a single task is visible under the given scope (MPV-1.2):
 * always under the "all" scope, otherwise iff the task's assignee is one of
 * the scope's agent ids OR its repo is one of the scope's repos. An empty
 * scope sees nothing. Same rule as the task-store's `scopeAgentIds`/`scopeRepos`
 * list filter, so the detail check agrees with the list.
 */
export function isTaskVisible(
  task: { assignee?: string | null; repo?: string | null },
  scope: VisibilityScope,
): boolean {
  if (scope.agentIds === "all") return true;
  return (
    (!!task.assignee && scope.agentIds.includes(task.assignee)) ||
    (!!task.repo && scope.repos.includes(task.repo))
  );
}

// ─── PR visibility ──────────────────────────────────────────────────────────

/**
 * Decide whether a single PR is visible under the given scope (MPV-1.3):
 * always under the "all" scope, otherwise iff the PR's repo is one of the
 * scope's repos (the task-store PR scope rule). An empty scope sees nothing.
 */
export function isPrVisible(
  pr: { repo?: string | null },
  scope: VisibilityScope,
): boolean {
  if (scope.agentIds === "all") return true;
  return !!pr.repo && scope.repos.includes(pr.repo);
}
