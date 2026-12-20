/**
 * task-store/src/access-policy.ts
 * Pure access-policy rules for the task-store, lifted verbatim from the
 * route-level `requireOwnership`, `validateRepo` and admin-only checks in
 * routes/tasks.ts. No I/O, no Hono — callable from routes and services alike.
 *
 * `Principal` is the caller identity the policy decides on. (Named to avoid
 * the logging-only `Caller` in @app-vitals/agent-lib/request-context.)
 */

import { BadRequestError, ForbiddenError } from "./errors.ts";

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
  accountId?: string | null;
  assignee: string | null;
  claimedBy: string | null;
  repo: string | null;
}

/**
 * Ownership is granted when any of:
 *   1. the principal is admin/system (unrestricted)
 *   2. task.assignee === agentId
 *   3. task.claimedBy === agentId
 *   4. task.repo is in the principal's repo scope
 * An account-scoped principal never reaches a task in another account
 * (including any task when the account is the NO_ACCESS sentinel).
 */
export function canAccessTask(
  principal: Principal,
  task: AccessibleTask,
): boolean {
  if (
    principal.accountId !== null &&
    task.accountId !== undefined &&
    task.accountId !== principal.accountId
  ) {
    return false;
  }
  if (principal.agentId === null) return true;
  const ownedByAssignee = task.assignee === principal.agentId;
  const ownedByClaim = task.claimedBy === principal.agentId;
  const inRepoScope =
    task.repo !== null && (principal.repos ?? []).includes(task.repo);
  return ownedByAssignee || ownedByClaim || inRepoScope;
}

/** Throws 403 unless the principal may access the task. */
export function assertCanAccessTask(
  principal: Principal,
  task: AccessibleTask,
): void {
  if (!canAccessTask(principal, task)) {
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

/** Throws 400 (matching the existing admin-only checks) for non-admin principals. */
export function assertAdmin(principal: Principal, message: string): void {
  if (!isAdmin(principal)) throw new BadRequestError(message);
}
