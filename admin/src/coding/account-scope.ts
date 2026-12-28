/**
 * admin/src/coding/account-scope.ts
 *
 * The account an adherence / task-store read is scoped to. Required (never
 * optional) on every fetcher so a missing scope fails to compile instead of
 * silently reading every account. Unfiltered access is the explicit
 * `ALL_ACCOUNTS` value, for platform callers only.
 */

export type AccountScope =
  | { readonly kind: "all" }
  | { readonly kind: "account"; readonly accountId: string };

/** Every account. Platform callers only (admin, platform-read, platform-ops). */
export const ALL_ACCOUNTS: AccountScope = Object.freeze({ kind: "all" });

/** Scope to exactly one account. */
export function accountScope(accountId: string): AccountScope {
  return Object.freeze({ kind: "account", accountId });
}

/** Scope for an optional account id: absent means ALL_ACCOUNTS (platform callers). */
export function scopeFromAccountId(
  accountId: string | undefined,
): AccountScope {
  return accountId ? accountScope(accountId) : ALL_ACCOUNTS;
}

/** The account id to filter on, or undefined for every account. */
export function scopeAccountId(scope: AccountScope): string | undefined {
  return scope.kind === "account" ? scope.accountId : undefined;
}
