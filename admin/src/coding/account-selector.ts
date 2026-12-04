/**
 * admin/src/coding/account-selector.ts
 *
 * Shared account selection for account-scoped admin pages (account-consistency-2.1).
 *
 *   platform admin -> may pick any account (`?account=<id>`) or, on list
 *                     pages, every account (absent or `?account=all`)
 *   owner / member -> pinned to their own account; no selector is rendered
 *
 * An unknown account is rejected (400) and an account the caller may not use
 * is rejected (403); neither is ever silently ignored. Pages that can only
 * render one account (settings) pass `requireSingle` and fall back to the
 * first account by name — never to an implicit default.
 */

import { escapeHtml } from "@app-vitals/agent-admin/admin-ui-styles";
import type { RoleViewScope } from "./view-scope.ts";

export const ACCOUNT_PARAM = "account";
export const ALL_ACCOUNTS = "all";

/** Params that address a page position within one account's list. */
const PAGING_PARAMS = ["cursor", "prev"];
/** Prefix of the board's per-column "Load more" cursor params. */
const BOARD_MORE_PREFIX = "more_";

function isPagingParam(key: string): boolean {
  return PAGING_PARAMS.includes(key) || key.startsWith(BOARD_MORE_PREFIX);
}

export interface SelectableAccount {
  id: string;
  name: string;
}

export interface AccountSelection {
  /** The selected account, or null for "every account" / no account. */
  accountId: string | null;
  /** Account ids the caller may select. */
  allowed: string[];
}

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

type Query = Record<string, string | undefined> | URLSearchParams;

function readParam(query: Query): string | undefined {
  const raw =
    query instanceof URLSearchParams
      ? (query.get(ACCOUNT_PARAM) ?? undefined)
      : query[ACCOUNT_PARAM];
  return raw === undefined || raw === "" ? undefined : raw;
}

/**
 * Resolve the account a request addresses.
 *
 * @throws AccountSelectionError 400 for an unknown account, 403 for an
 *   account (or "all") the caller may not select.
 */
export function resolveSelectedAccount(
  viewScope: RoleViewScope,
  query: Query,
  accounts: SelectableAccount[],
  opts: { requireSingle?: boolean } = {},
): AccountSelection {
  const requested = readParam(query);

  if (viewScope.kind === "all") {
    const allowed = accounts.map((a) => a.id);
    if (requested === undefined || requested === ALL_ACCOUNTS) {
      if (requested === ALL_ACCOUNTS && opts.requireSingle) {
        throw new AccountSelectionError(
          400,
          "This page shows one account at a time",
        );
      }
      if (opts.requireSingle) {
        const first = [...accounts].sort((a, b) =>
          a.name.localeCompare(b.name),
        )[0];
        return { accountId: first?.id ?? null, allowed };
      }
      return { accountId: null, allowed };
    }
    if (!allowed.includes(requested)) {
      throw new AccountSelectionError(400, "Unknown account");
    }
    return { accountId: requested, allowed };
  }

  const pinned =
    viewScope.kind === "account" || viewScope.kind === "member"
      ? (viewScope.accountId ?? null)
      : null;
  const allowed = pinned ? [pinned] : [];
  if (requested !== undefined && requested !== pinned) {
    throw new AccountSelectionError(403, "Account not allowed");
  }
  return { accountId: pinned, allowed };
}

/** `params` with the account selection set (or cleared for "all"/none). */
export function withAccountParam(
  params: URLSearchParams,
  accountId: string | null,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (accountId) next.set(ACCOUNT_PARAM, accountId);
  else next.delete(ACCOUNT_PARAM);
  return next;
}

/**
 * The account selector form. Renders nothing for non-admins. Every other query
 * param is carried as a hidden input; cursor paging (`cursor`, `prev` and the
 * board's `more_<column>`) is reset because a cursor
 * is only valid within the account it was issued for.
 */
export function renderAccountSelector(opts: {
  viewScope: RoleViewScope;
  accounts: SelectableAccount[];
  selectedAccountId: string | null;
  action: string;
  params: URLSearchParams;
  /** Offer the "All accounts" choice (list pages). Default true. */
  allowAll?: boolean;
}): string {
  if (opts.viewScope.kind !== "all") return "";
  const hidden: string[] = [];
  for (const [k, v] of opts.params) {
    if (k === ACCOUNT_PARAM || isPagingParam(k)) continue;
    hidden.push(
      `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`,
    );
  }
  const options = [
    ...(opts.allowAll === false
      ? []
      : [
          `<option value="${ALL_ACCOUNTS}"${opts.selectedAccountId === null ? " selected" : ""}>All accounts</option>`,
        ]),
    ...opts.accounts.map(
      (a) =>
        `<option value="${escapeHtml(a.id)}"${a.id === opts.selectedAccountId ? " selected" : ""}>${escapeHtml(a.name)}</option>`,
    ),
  ].join("");
  return `<form method="get" action="${escapeHtml(opts.action)}" class="account-selector" data-testid="account-selector" style="display:flex;align-items:center;gap:8px">
    ${hidden.join("")}
    <label for="account-select" style="font-size:12px">Account</label>
    <select id="account-select" name="${ACCOUNT_PARAM}">${options}</select>
    <button type="submit" class="btn btn-sm">Apply</button>
  </form>`;
}
