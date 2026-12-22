/**
 * task-store/src/access-policy.ts
 * Pure access-policy rules for the task-store, lifted verbatim from the
 * route-level `requireOwnership`, `validateRepo` and admin-only checks in
 * routes/tasks.ts. No I/O, no Hono — callable from routes and services alike.
 *
 * `Principal` is the caller identity the policy decides on. (Named to avoid
 * the logging-only `Caller` in @app-vitals/agent-lib/request-context.)
 */

import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.ts";

export interface Principal {
  /** null = admin token or internal caller (unrestricted). */
  agentId: string | null;
  /**
   * Repo scope. null = unrestricted; [] = scoped-but-unknown (fail-safe
   * restrictive); [...] = known scope.
   */
  repos: string[] | null;
  /**
   * Account scope. null = unrestricted; a string restricts to that account
   * (the NO_ACCESS_ACCOUNT_ID sentinel "" matches no rows).
   */
  accountId: string | null;
}

/**
 * The single unrestricted principal: admin tokens and internal callers
 * (crons, reapers, services). Nothing else constructs an unrestricted one.
 */
export const SYSTEM_PRINCIPAL: Principal = Object.freeze({
  agentId: null,
  repos: null,
  accountId: null,
});

/**
 * Build the Principal for an authenticated token. An admin token
 * (agentId null) is the unrestricted SYSTEM_PRINCIPAL; an agent token is
 * scoped to its repos and account (missing scope fails closed).
 */
export function principalFromAuth(auth: {
  agentId: string | null;
  repos: string[] | null;
  accountId: string | null;
}): Principal {
  if (auth.agentId === null) return SYSTEM_PRINCIPAL;
  return {
    agentId: auth.agentId,
    repos: auth.repos ?? [],
    accountId: auth.accountId ?? "",
  };
}

export function isAdmin(principal: Principal): boolean {
  return principal.agentId === null;
}

/** Task fields the ownership rules read. */
export interface AccessibleTask {
  /** Required (Task.accountId is non-null) so the account check cannot be skipped. */
  accountId: string;
  assignee: string | null;
  claimedBy: string | null;
  repo: string | null;
}

/**
 * Account scope: an unrestricted principal sees every account; an
 * account-scoped one sees only its own (the NO_ACCESS sentinel matches
 * nothing). Fails closed when the task's accountId is missing at runtime.
 * Mirrors the `taskService.get(id, accountId)` filter in requireOwnership.
 */
function isInPrincipalAccount(
  principal: Principal,
  task: AccessibleTask,
): boolean {
  if (principal.accountId === null) return true;
  return (
    typeof task.accountId === "string" &&
    task.accountId !== NO_ACCESS_SENTINEL &&
    task.accountId === principal.accountId
  );
}

/** NO_ACCESS_ACCOUNT_ID in auth.ts; inlined to keep this module import-free of auth. */
const NO_ACCESS_SENTINEL = "";

/**
 * Ownership rules (after the account check), granted when any of:
 *   1. the principal is admin/system (unrestricted)
 *   2. task.assignee === agentId
 *   3. task.claimedBy === agentId
 *   4. task.repo is in the principal's repo scope
 */
function isOwnedBy(principal: Principal, task: AccessibleTask): boolean {
  if (principal.agentId === null) return true;
  const ownedByAssignee = task.assignee === principal.agentId;
  const ownedByClaim = task.claimedBy === principal.agentId;
  const inRepoScope =
    task.repo !== null && (principal.repos ?? []).includes(task.repo);
  return ownedByAssignee || ownedByClaim || inRepoScope;
}

/**
 * True when the principal may access the task: it must be in the
 * principal's account scope AND pass the ownership rules. An
 * account-scoped principal never reaches a task in another account
 * (including any task when the account is the NO_ACCESS sentinel).
 */
export function canAccessTask(
  principal: Principal,
  task: AccessibleTask,
): boolean {
  return isInPrincipalAccount(principal, task) && isOwnedBy(principal, task);
}

/**
 * Throws like requireOwnership: 404 when the task is outside the
 * principal's account scope (so its existence is not revealed — SSP-6.5),
 * 403 when it is in scope but not owned by the principal.
 */
export function assertCanAccessTask(
  principal: Principal,
  task: AccessibleTask,
): void {
  if (!isInPrincipalAccount(principal, task)) {
    throw new NotFoundError("task not found");
  }
  if (!isOwnedBy(principal, task)) {
    throw new ForbiddenError("task belongs to a different agent");
  }
}

/**
 * Repo must be org/repo format-valid (checked by the caller) and, for a
 * scoped principal, inside its repo scope. undefined/null repo is allowed.
 */
export function assertRepoInScope(principal: Principal, repo: unknown): void {
  if (repo === undefined || repo === null) return;
  if (principal.repos !== null && !principal.repos.includes(String(repo))) {
    throw new BadRequestError(`repo '${repo}' is not in this agent's scope`);
  }
}

/**
 * Census flavour of assertRepoInScope: an out-of-scope repo is 403 rather
 * than 400 (POM-1.1). Format validation stays with the caller.
 */
export function assertRepoInScopeForbidden(
  principal: Principal,
  repo: string,
): void {
  if (principal.repos !== null && !principal.repos.includes(repo)) {
    throw new ForbiddenError(`repo '${repo}' is not in this agent's scope`);
  }
}

/**
 * An agent whose account lookup failed carries the empty no-access scope;
 * the PR routes refuse it up front rather than running unscoped.
 */
export function assertAccountAccess(principal: Principal): void {
  if (principal.accountId === NO_ACCESS_SENTINEL) {
    throw new ForbiddenError("account scope unavailable");
  }
}

/**
 * An agent whose account lookup failed (the no-access scope) cannot create
 * tasks. Shared by scopeTaskCreates and the session-plan write.
 */
export function assertCanCreate(principal: Principal): void {
  if (principal.accountId === NO_ACCESS_SENTINEL) {
    throw new ForbiddenError("account scope unavailable — cannot create tasks");
  }
}

/**
 * Create-path authorization shared by TaskService.create()/bulk(): every
 * input's repo must be inside the principal's scope (400), an agent whose
 * account lookup failed cannot create (403), and an account-scoped
 * principal's own account is stamped over whatever the input carries. An
 * unrestricted principal keeps the `accountId` the caller resolved.
 */
export function scopeTaskCreates<T extends { repo?: unknown }>(
  principal: Principal,
  inputs: T[],
): (T & { accountId?: string })[] {
  for (const input of inputs) assertRepoInScope(principal, input.repo);
  assertCanCreate(principal);
  const accountId = principal.accountId;
  if (accountId === null) return inputs;
  return inputs.map((t) => ({ ...t, accountId }));
}

// Fields that gate task claim ownership. Agent tokens must go through the
// dedicated /claim and /release routes to change these — never generic PATCH.
// The access policy (assertCanAccessTask) grants PATCH access via repo scope
// alone (not just assignee/claimant match), so without this guard a
// repo-scoped agent token could overwrite an actively claimed task's status
// back to "pending", making it immediately re-claimable by a different agent
// while the original session still holds it (TaskService.claim()'s atomic
// UPDATE also gates on claimedBy IS NULL, but an update bypassing /claim or
// /release could still directly clear claimedBy/status, defeating that
// protection outside the atomic claim path).
const LIFECYCLE_GUARD_KEYS = ["claimedBy", "claimedAt", "heartbeatAt"] as const;

/**
 * Generic-update authorization for TaskService.update(): an agent principal
 * may not write the claim-lifecycle fields or set status 'pending' (400),
 * and any repo it sets must be inside its scope (400). An unrestricted
 * principal (agentId null) is not restricted by the lifecycle guard.
 */
export function assertCanUpdateTaskFields(
  principal: Principal,
  data: Record<string, unknown>,
): void {
  if (principal.agentId !== null) {
    for (const key of LIFECYCLE_GUARD_KEYS) {
      if (key in data) {
        throw new BadRequestError(
          `agent tokens cannot set '${key}' via PATCH — use /claim or /release`,
        );
      }
    }
    if (data.status === "pending") {
      throw new BadRequestError(
        "agent tokens cannot set status: 'pending' via PATCH — use /release to unclaim (or /claim to reclaim)",
      );
    }
  }
  assertRepoInScope(principal, data.repo);
}

/**
 * PATCH by PR authorization: the repo must be inside the principal's scope
 * (403) and the account scope must be available (403).
 */
export function assertCanMarkMergedByPr(
  principal: Principal,
  repo: string,
): void {
  assertRepoInScopeForbidden(principal, repo);
  if (principal.accountId === NO_ACCESS_SENTINEL) {
    throw new ForbiddenError("account scope unavailable — cannot update tasks");
  }
}

/** PR fields the access rule reads. */
export interface AccessiblePullRequest {
  repo: string;
  accountId: string;
}

/**
 * PR access: the PR's repo must be inside the principal's repo scope (null =
 * unrestricted; [] denies all) and, for an account-scoped principal, it must
 * belong to that account. Out-of-scope is a masking 404 ("pr not found"), so
 * an id outside the caller's scope cannot be probed.
 */
export function assertCanAccessPullRequest(
  principal: Principal,
  pr: AccessiblePullRequest,
): void {
  if (
    (principal.repos !== null && !principal.repos.includes(pr.repo)) ||
    (principal.accountId !== null && pr.accountId !== principal.accountId)
  ) {
    throw new NotFoundError("pr not found");
  }
}

/** Throws 400 (matching the existing admin-only checks) for non-admin principals. */
export function assertAdmin(principal: Principal, message: string): void {
  if (!isAdmin(principal)) throw new BadRequestError(message);
}

/** 403 flavour of assertAdmin, for routes that answer Forbidden to non-admins. */
export function assertAdminForbidden(
  principal: Principal,
  message: string,
): void {
  if (!isAdmin(principal)) throw new ForbiddenError(message);
}

/**
 * The visibility scope the session/task read paths filter on: undefined for
 * an unrestricted (admin/system) principal, else `{ agentId, repos }`. An
 * agent principal is ALWAYS scoped — an empty `repos` degrades to
 * assignee-only matching, never to unrestricted visibility.
 */
export function agentScopeFromPrincipal(
  principal: Principal,
): { agentId: string; repos: string[] } | undefined {
  if (principal.agentId === null) return undefined;
  return { agentId: principal.agentId, repos: principal.repos ?? [] };
}

/**
 * The repos in `repos` that the principal may NOT write to, in request
 * order with duplicates collapsed. Empty for an unrestricted principal; an
 * agent principal with an empty or degraded scope covers nothing.
 */
export function reposOutsideScope(
  principal: Principal,
  repos: readonly string[],
): string[] {
  if (isAdmin(principal) || principal.repos === null) return [];
  const allowed = principal.repos;
  return [...new Set(repos)].filter((r) => !allowed.includes(r));
}

/** Split `repos` (request order, duplicates collapsed) into covered/uncovered. */
export function partitionReposByScope(
  principal: Principal,
  repos: readonly string[],
): { covered: string[]; uncovered: string[] } {
  const unique = [...new Set(repos)];
  const uncovered = reposOutsideScope(principal, unique);
  return {
    covered: unique.filter((r) => !uncovered.includes(r)),
    uncovered,
  };
}

/** Identity recorded as the actor / default lock holder: the agent id, else "admin". */
export function principalActor(principal: Principal): string {
  return principal.agentId ?? "admin";
}
