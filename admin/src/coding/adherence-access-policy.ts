/**
 * admin/src/coding/adherence-access-policy.ts
 *
 * The one access rule for the adherence reads, decided on a `CodingPrincipal`:
 *
 *   - admin (bearer or session), platform-read and platform-ops keys may name
 *     any account (or none, meaning every account);
 *   - anyone else is held to their own account, resolved from their session
 *     email, and a request naming another account is refused;
 *   - the dev-task report itself stays admin-only, with one explicit
 *     carve-out: the all-runs read (`itemRuns=all` without `itemId`, which the
 *     metrics CSV export makes) also accepts a platform key.
 */

import { ForbiddenError } from "@app-vitals/agent-admin/auth";
import { type AccountScope, scopeFromAccountId } from "./account-scope.ts";
import type { CodingPrincipal } from "./coding-principal.ts";

export type AdherenceAccessKind =
  | "admin"
  | "platform-read"
  | "platform-ops"
  | "own-account";

/** How the principal is entitled to read any account, or "own-account". */
export function adherenceAccessKind(
  principal: CodingPrincipal,
): AdherenceAccessKind {
  if (principal.isAdmin) return "admin";
  const kind = principal.scope?.kind;
  if (kind === "platform-read" || kind === "platform-ops") return kind;
  return "own-account";
}

/** Resolves the caller's own account id from their session email. */
export type OwnAccountResolver = (email: string) => Promise<string | null>;

/**
 * Account filter for the account-scoped adherence reads. Returns the account
 * to filter on (undefined = every account) or throws ForbiddenError.
 */
export async function resolveAdherenceAccount(
  principal: CodingPrincipal,
  requested: string | undefined,
  ownAccount: OwnAccountResolver,
): Promise<string | undefined> {
  if (adherenceAccessKind(principal) !== "own-account") return requested;
  const own = principal.callerEmail
    ? await ownAccount(principal.callerEmail)
    : null;
  if (!own || (requested && requested !== own)) {
    throw new ForbiddenError("Account not accessible");
  }
  return own;
}

/**
 * The same rule as `resolveAdherenceAccount`, as the `AccountScope` every
 * adherence fetcher requires: `ALL_ACCOUNTS` only for a platform caller who
 * named no account, otherwise exactly one account.
 */
export async function resolveAdherenceScope(
  principal: CodingPrincipal,
  requested: string | undefined,
  ownAccount: OwnAccountResolver,
): Promise<AccountScope> {
  return scopeFromAccountId(
    await resolveAdherenceAccount(principal, requested, ownAccount),
  );
}

/**
 * Access check for the cross-agent dev-task adherence report. Admin-only,
 * except the carve-out: `itemRuns=all` without `itemId` also admits a
 * platform-read or platform-ops key.
 */
export function assertDevTaskAdherenceAccess(
  principal: CodingPrincipal,
  query: { itemRuns?: string | undefined; itemId?: string | undefined },
): void {
  const kind = adherenceAccessKind(principal);
  if (kind === "admin") return;
  const platformKeyAllItemRuns =
    query.itemRuns === "all" &&
    !query.itemId &&
    (kind === "platform-read" || kind === "platform-ops");
  if (!platformKeyAllItemRuns) {
    throw new ForbiddenError(
      "Only admin bearers and session users can access cross-agent stats",
    );
  }
}
