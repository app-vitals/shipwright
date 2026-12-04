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
 */

import type { Context } from "hono";
import { type AccountLookup, chooseAccountForRepos } from "./account-lookup.ts";
import type { TaskStoreAuthEnv } from "./auth.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { AccountChoiceRequiredError } from "./errors.ts";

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
 * The account a write should stamp on rows it creates (SSP-6.3): the agent
 * token's resolved account, or for an admin token its `?accountId=` (falling
 * back to DEFAULT_ACCOUNT_ID — never null).
 */
export function resolveWriteAccountId(c: Context<TaskStoreAuthEnv>): string {
  return resolveAccountScope(c) ?? DEFAULT_ACCOUNT_ID;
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
 * With no lookup configured (no admin service: the deployment has no
 * accounts, the same case in which auth.ts maps every agent to the default
 * account) the write keeps the default account.
 */
export async function resolveCreateAccountId(
  c: Context<TaskStoreAuthEnv>,
  repos: readonly unknown[],
  lookup: AccountLookup | undefined,
): Promise<string> {
  const callerAccountId = c.get("accountId");
  if (callerAccountId !== null) return callerAccountId;
  const requested = c.req.query("accountId");
  if (requested) return requested;
  if (!lookup) return DEFAULT_ACCOUNT_ID;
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
 * accounts is a 422 listing them. A slug held by none addresses the default
 * account, which answers the usual 404.
 */
export async function resolveSessionAccountId(
  c: Context<TaskStoreAuthEnv>,
  slug: string,
  accountsForSlug: SessionAccountsLookup | undefined,
): Promise<string> {
  const scoped = resolveAccountScope(c);
  if (scoped !== null) return scoped;
  if (!accountsForSlug) return DEFAULT_ACCOUNT_ID;
  const accounts = [...new Set(await accountsForSlug(slug))].sort();
  if (accounts.length === 0) return DEFAULT_ACCOUNT_ID;
  if (accounts.length === 1) return accounts[0] as string;
  throw new AccountChoiceRequiredError(
    422,
    `session '${slug}' exists in several accounts (${accounts.join(", ")}); pass ?accountId=<id> to choose one`,
    { reason: "session_in_several_accounts", accountIds: accounts },
  );
}
