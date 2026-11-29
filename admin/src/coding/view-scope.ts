/**
 * admin/src/coding/view-scope.ts
 *
 * Role-scoped reads for the task-store views (ACM-7.8): Tasks, PRs, Sessions
 * and Queue & Activity.
 *
 *   admin  -> every row, every account
 *   owner  -> their account (task-store `?accountId=`)
 *   member -> only rows in their agents' repos (task-store admin-token
 *             `?repos=`, ACM-7.6), resolved by resolveMemberRepoScope (ACM-7.5)
 *
 * Fails closed: a member whose repo lookup errors or comes back empty gets an
 * empty repo set, which the task store treats as "match nothing" (never as
 * "unscoped").
 */

import {
  type CallerScope,
  type CallerScopeResolver,
  resolveMemberRepoScope,
} from "@app-vitals/agent-admin/caller-scope";

export type RoleViewScope =
  | { kind: "all" }
  | { kind: "account"; accountId: string; agentIds: string[] }
  | {
      kind: "member";
      agentIds: string[];
      repos: string[];
      accountId?: string;
    }
  | { kind: "none" };

/**
 * Pure mapping from a resolved CallerScope plus its repo set to a view scope.
 * `repos` is resolveMemberRepoScope's result (null only for admins).
 */
export function roleViewScope(
  scope: CallerScope,
  repos: string[] | null,
): RoleViewScope {
  if (scope.kind === "all") return { kind: "all" };
  // An unknown role with an account keeps the legacy account-wide behavior
  // (a resolver without the membership dep).
  if (scope.accountId !== null && scope.role !== "member") {
    return {
      kind: "account",
      accountId: scope.accountId,
      agentIds: scope.agentIds,
    };
  }
  if (scope.agentIds.length === 0) return { kind: "none" };
  return {
    kind: "member",
    agentIds: scope.agentIds,
    repos: repos ?? [],
    ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
  };
}

/** The task-store query a view scope maps to (absent keys = no narrowing). */
export function viewScopeQuery(view: RoleViewScope): {
  accountId?: string;
  repos?: string[];
} {
  if (view.kind === "account") return { accountId: view.accountId };
  if (view.kind === "member") {
    return {
      repos: view.repos,
      ...(view.accountId ? { accountId: view.accountId } : {}),
    };
  }
  return {};
}

/**
 * Add the admin-token `?repos=` narrowing to a task-store query. An empty set
 * is sent as an empty value, which the task store resolves to no rows.
 */
export function withRepos(
  params: URLSearchParams,
  repos: string[],
): URLSearchParams {
  const next = new URLSearchParams(params);
  next.set("repos", repos.join(","));
  return next;
}

/** I/O boundary for resolveRoleViewScope. */
export interface RoleViewScopeDeps {
  callerScopeResolver: CallerScopeResolver;
  listAgentRepos(agentIds: string[]): Promise<string[][]>;
}

/**
 * Resolve the caller's view scope. Any failure of the caller-scope resolver
 * yields `none`; a failure of the repo lookup yields an empty member repo set.
 */
export async function resolveRoleViewScope(
  isAdmin: boolean,
  userEmail: string,
  deps: RoleViewScopeDeps,
): Promise<RoleViewScope> {
  if (isAdmin) return { kind: "all" };
  let scope: CallerScope;
  try {
    scope = await deps.callerScopeResolver(userEmail, false);
  } catch {
    return { kind: "none" };
  }
  const repos = await resolveMemberRepoScope(scope, deps);
  return roleViewScope(scope, repos);
}
