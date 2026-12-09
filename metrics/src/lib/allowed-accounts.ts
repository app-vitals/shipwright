/**
 * metrics/src/lib/allowed-accounts.ts
 * Derives which accounts a /metrics/* caller may read, mirroring the admin
 * pages' account-selector semantics (admin/src/coding/account-selector.ts):
 *
 *   bearer token (API key, dashboard token, dev-auth) -> all accounts
 *   platform admin session (isAdmin claim)            -> all accounts
 *   owner / member session                            -> own account only
 *   failed lookup, or user with no account            -> 403 (never all)
 *
 * An unknown requested account is 400; one outside the caller's set is 403.
 */

import type { AccountsClient } from "./accounts-client.ts";
import { ForbiddenError } from "./errors.ts";

export const ALL_ACCOUNTS = "all";
/** Cookie the admin navbar account selector writes (Path=/), see admin/src/coding/account-selector-ui.ts. */
export const ACCOUNT_COOKIE = "shipwright_account";

export type AllowedAccounts =
  | { kind: "all" }
  | { kind: "pinned"; accountId: string };

export type CallerIdentity =
  | { kind: "bearer" }
  | { kind: "session"; userId: string; isAdmin: boolean };

/** Thrown for an unknown (400) or disallowed (403) account selection. */
export class AccountSelectionError extends Error {
  constructor(
    readonly status: 400 | 403,
    message: string,
  ) {
    super(message);
    this.name = "AccountSelectionError";
  }
}

export async function resolveAllowedAccounts(
  identity: CallerIdentity,
  accountsClient: Pick<AccountsClient, "lookupPrincipal">,
): Promise<AllowedAccounts> {
  if (identity.kind === "bearer" || identity.isAdmin) return { kind: "all" };

  let principal: Awaited<ReturnType<AccountsClient["lookupPrincipal"]>>;
  try {
    principal = await accountsClient.lookupPrincipal(identity.userId);
  } catch {
    throw new ForbiddenError("Account lookup failed");
  }
  if (
    !principal?.accountId ||
    (principal.role !== "owner" && principal.role !== "member")
  ) {
    throw new ForbiddenError("No account access");
  }
  return { kind: "pinned", accountId: principal.accountId };
}

/**
 * Validate the requested `accountId` against the caller's allowed set.
 * Returns the selected account id, or null for the caller's full set.
 */
export async function resolveAccountSelection(
  allowed: AllowedAccounts,
  requested: string | undefined,
  listAccounts: () => Promise<Array<{ id: string }>>,
): Promise<string | null> {
  const wanted =
    requested === undefined || requested === "" || requested === ALL_ACCOUNTS
      ? undefined
      : requested;

  if (allowed.kind === "pinned") {
    if (wanted !== undefined && wanted !== allowed.accountId) {
      throw new AccountSelectionError(403, "Account not allowed");
    }
    return allowed.accountId;
  }
  if (wanted === undefined) return null;
  const known = await listAccounts();
  if (!known.some((a) => a.id === wanted)) {
    throw new AccountSelectionError(400, "Unknown account");
  }
  return wanted;
}

/**
 * The account a request addresses: an explicit `?accountId=` (legacy) or
 * `?account=` param wins (an empty value means "all") and keeps the strict
 * 400/403 of {@link resolveAccountSelection}; only when neither is present
 * does a platform admin's persisted selector cookie apply, and a cookie that
 * names an unknown account is ignored silently (all accounts).
 */
export async function resolveAccountSelectionWithCookie(
  allowed: AllowedAccounts,
  params: { accountId?: string; account?: string },
  cookie: string | undefined,
  listAccounts: () => Promise<Array<{ id: string }>>,
): Promise<string | null> {
  const explicit = params.accountId ?? params.account;
  if (explicit !== undefined) {
    return resolveAccountSelection(allowed, explicit, listAccounts);
  }
  // Pinned callers (and anyone without a cookie) resolve as if no param.
  if (allowed.kind !== "all" || !cookie) {
    return resolveAccountSelection(allowed, undefined, listAccounts);
  }
  try {
    return await resolveAccountSelection(allowed, cookie, listAccounts);
  } catch (err) {
    if (err instanceof AccountSelectionError) return null;
    throw err;
  }
}
