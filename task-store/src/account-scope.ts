/**
 * task-store/src/account-scope.ts
 * Shared helper for reading the caller's account scope off the request context.
 *
 * Agent tokens are pinned to the `accountId` resolved by the auth middleware;
 * a client-supplied `?accountId=` is ignored for them. Admin tokens are
 * unrestricted (null) unless they pass `?accountId=` to narrow to one account.
 *
 * Returns:
 *   null   = unrestricted (admin token, no ?accountId=)
 *   string = restrict to this account (NO_ACCESS_ACCOUNT_ID matches no rows)
 *
 * account-consistency-7.1: writes never fall back to the default account. An
 * admin-token write with no resolvable account is a 422 (accountRequiredError)
 * naming `accountId`.
 */

import type { Context } from "hono";
import { type Principal, principalFromAuth } from "./access-policy.ts";
import { type AccountLookup, chooseAccountForRepos } from "./account-lookup.ts";
import { NO_ACCESS_ACCOUNT_ID, type TaskStoreAuthEnv } from "./auth.ts";
import {
  AccountChoiceRequiredError,
  ForbiddenError,
  NotFoundError,
} from "./errors.ts";

/**
 * True when an account scope must be applied as a filter: any string,
 * including the empty NO_ACCESS_ACCOUNT_ID sentinel (matches no rows). Only
 * null/undefined (admin, unrestricted) skips the filter. Never use a
 * truthiness check for this — "" is falsy.
 */
export function isAccountScoped(
  accountId: string | null | undefined,
): accountId is string {
  return typeof accountId === "string";
}

export function resolveAccountScope(
  c: Context<TaskStoreAuthEnv>,
): string | null {
  const callerAccountId = c.get("accountId");
  if (callerAccountId !== null) return callerAccountId;
  const requested = c.req.query("accountId");
  return requested ? requested : null;
}

/**
 * The caller's Principal for service calls. An admin token is unrestricted,
 * but an admin `?accountId=` narrows it to that account (resolveAccountScope),
 * so the unrestricted SYSTEM_PRINCIPAL is widened only by account, never by
 * owner. Services apply every account/repo rule against it.
 */
export function principalFromContext(c: Context<TaskStoreAuthEnv>): Principal {
  const accountId = resolveAccountScope(c);
  const principal = principalFromAuth({
    agentId: c.get("agentId"),
    repos: c.get("repos"),
    accountId,
  });
  return principal.agentId === null && accountId !== null
    ? { ...principal, accountId }
    : principal;
}

/**
 * The 422 for an admin-token write that names no account and has no way to
 * resolve one (account-consistency-7.1). Never the default account.
 */
export function accountRequiredError(): AccountChoiceRequiredError {
  return new AccountChoiceRequiredError(
    422,
    "accountId is required for an admin-token write; pass ?accountId=<id> to choose the account",
    { reason: "account_required", accountIds: [] },
  );
}

/**
 * The account a write should stamp on rows it creates (SSP-6.3): the agent
 * token's resolved account (NO_ACCESS_ACCOUNT_ID is a 403), or for an admin token the `accountId` its body carries
 * (routes that accept one pass it as `bodyAccountId`), else its
 * `?accountId=`. An admin token with neither is a 422 (accountRequiredError)
 * — never the default account.
 */
export function resolveWriteAccountId(
  c: Context<TaskStoreAuthEnv>,
  bodyAccountId?: unknown,
): string {
  const callerAccountId = c.get("accountId");
  if (callerAccountId === NO_ACCESS_ACCOUNT_ID) {
    throw new ForbiddenError("account scope unavailable");
  }
  if (callerAccountId !== null) return callerAccountId;
  if (typeof bodyAccountId === "string" && bodyAccountId) return bodyAccountId;
  const requested = c.req.query("accountId");
  if (requested) return requested;
  throw accountRequiredError();
}

/**
 * Context-free core of resolveWriteAccountId, driven by the Principal: an
 * agent principal stamps its own account (the NO_ACCESS sentinel is a 403);
 * an admin principal stamps the explicit `override` (a body `accountId`),
 * else the account its `?accountId=` narrowed it to, else a 422
 * (accountRequiredError) — never the default account. The override is
 * ignored for agents.
 */
export function resolveWriteAccount(
  principal: Principal,
  override?: unknown,
): string {
  if (principal.agentId !== null) {
    if (principal.accountId === NO_ACCESS_ACCOUNT_ID) {
      throw new ForbiddenError("account scope unavailable");
    }
    return principal.accountId as string;
  }
  if (typeof override === "string" && override) return override;
  if (principal.accountId) return principal.accountId;
  throw accountRequiredError();
}

/**
 * Context-free core of resolveAccountScope, driven by the Principal: a
 * scoped principal (an agent, whose NO_ACCESS sentinel "" matches no rows, or
 * an admin narrowed by `?accountId=`) is pinned to its own account; an
 * unrestricted admin may pass an explicit `override`, else sees every
 * account (null).
 */
export function resolveReadAccount(
  principal: Principal,
  override?: string | null,
): string | null {
  if (principal.accountId !== null) return principal.accountId;
  return override ? override : null;
}

/**
 * multi-account-3.2: the account an admin-created task, plan or planning
 * document is written to.
 *
 *   - agent token: its own account, unchanged (NO_ACCESS_ACCOUNT_ID passes
 *     through for the caller to refuse, as before);
 *   - admin token with `?accountId=`: that account;
 *   - otherwise the account lookup by repo (chooseAccountForRepos): the only
 *     account of a single-account deployment, else the one account every
 *     repo resolves to, else a 422 listing the choices; a failed lookup is a
 *     503 — never the default account.
 *
 * With no lookup configured (no admin service and no standalone account)
 * the write is a 422 (accountRequiredError) — never the default account.
 */
export async function resolveCreateAccountId(
  c: Context<TaskStoreAuthEnv>,
  repos: readonly unknown[],
  lookup: AccountLookup | undefined,
): Promise<string> {
  return resolveCreateAccount(
    c.get("accountId"),
    c.req.query("accountId"),
    repos,
    lookup,
  );
}

/**
 * Context-free core of resolveCreateAccountId, driven by data: the caller's
 * account scope (null = unrestricted admin), an optional admin account
 * override, the repos being written and the account lookup. Used by
 * TaskService.create/bulk so routes only parse the override.
 */
export async function resolveCreateAccount(
  callerAccountId: string | null,
  override: string | undefined,
  repos: readonly unknown[],
  lookup: AccountLookup | undefined,
): Promise<string> {
  if (callerAccountId !== null) return callerAccountId;
  if (override) return override;
  if (!lookup) throw accountRequiredError();
  const named = repos.filter(
    (r): r is string => typeof r === "string" && r.length > 0,
  );
  return chooseAccountForRepos(lookup, named);
}

/** Accounts holding a session with this slug (case-insensitive). */
export type SessionAccountsLookup = (slug: string) => Promise<string[]>;

/**
 * multi-account-3.2: the account a single-session route (GET/PATCH /:slug,
 * lock, unlock) addresses. Agent tokens are pinned; an admin's `?accountId=`
 * wins; otherwise the one account holding that slug. A slug held by several
 * accounts is a 422 listing them; a slug held by none is the usual 404. With
 * no slug lookup configured the admin must name the account (422,
 * accountRequiredError) — never the default account.
 */
export async function resolveSessionAccountId(
  c: Context<TaskStoreAuthEnv>,
  slug: string,
  accountsForSlug: SessionAccountsLookup | undefined,
): Promise<string> {
  const scoped = resolveAccountScope(c);
  if (scoped !== null) return scoped;
  if (!accountsForSlug) throw accountRequiredError();
  const accounts = [...new Set(await accountsForSlug(slug))].sort();
  if (accounts.length === 0) throw new NotFoundError("session not found");
  if (accounts.length === 1) return accounts[0] as string;
  throw new AccountChoiceRequiredError(
    422,
    `session '${slug}' exists in several accounts (${accounts.join(", ")}); pass ?accountId=<id> to choose one`,
    { reason: "session_in_several_accounts", accountIds: accounts },
  );
}
