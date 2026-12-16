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

import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { serialize } from "hono/utils/cookie";
import {
  ACCOUNT_COOKIE,
  ACCOUNT_COOKIE_MAX_AGE_SECONDS,
  ACCOUNT_PARAM,
  ALL_ACCOUNTS,
  RESOLVED_ACCOUNT_ATTR,
  renderAccountSelector,
  renderResolvedAccountMarker,
  type SelectableAccount,
} from "./account-selector-ui.ts";
import type { RoleViewScope } from "./view-scope.ts";

// The selector markup lives in a dependency-free module so the metrics
// service can render the identical navbar selector without importing admin's
// runtime dependencies. Re-exported here so existing imports keep working.
export {
  ACCOUNT_COOKIE,
  ACCOUNT_COOKIE_MAX_AGE_SECONDS,
  ACCOUNT_PARAM,
  ALL_ACCOUNTS,
  RESOLVED_ACCOUNT_ATTR,
  renderAccountSelector,
  renderResolvedAccountMarker,
  type SelectableAccount,
};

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
 * `opts.cookie` is the persisted selection (see ACCOUNT_COOKIE); it is only
 * consulted for platform admins, never overrides an explicit `?account=`, and
 * an unknown cookie value is silently ignored.
 *
 * @throws AccountSelectionError 400 for an unknown account, 403 for an
 *   account (or "all") the caller may not select.
 */
export function resolveSelectedAccount(
  viewScope: RoleViewScope,
  query: Query,
  accounts: SelectableAccount[],
  opts: { requireSingle?: boolean; cookie?: string } = {},
): AccountSelection {
  const explicit = readParam(query);
  const knownIds = accounts.map((a) => a.id);
  // Platform admins only: an absent `?account=` falls back to the persisted
  // cookie when it names a known account or "all"; anything else is ignored.
  const cookie =
    viewScope.kind === "all" &&
    explicit === undefined &&
    opts.cookie !== undefined &&
    (opts.cookie === ALL_ACCOUNTS || knownIds.includes(opts.cookie))
      ? opts.cookie
      : undefined;
  // A cookie "all" on a single-account page behaves like an absent param.
  const requested =
    explicit ??
    (cookie === ALL_ACCOUNTS && opts.requireSingle ? undefined : cookie);

  if (viewScope.kind === "all") {
    const allowed = accounts.map((a) => a.id);
    if (requested === undefined || requested === ALL_ACCOUNTS) {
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

// biome-ignore lint/suspicious/noExplicitAny: callers use different app envs
type CookieContext = Context<any>;

/**
 * Resolve the account for a request: reads the persisted cookie, applies
 * {@link resolveSelectedAccount}, and — for a platform admin with an explicit,
 * valid `?account=` — queues the cookie to be written on the response (see
 * {@link accountCookieMiddleware}).
 */
export function resolveRequestAccount(
  c: CookieContext,
  viewScope: RoleViewScope,
  accounts: SelectableAccount[],
  opts: { requireSingle?: boolean } = {},
): AccountSelection {
  const query = new URL(c.req.url).searchParams;
  const selection = resolveSelectedAccount(viewScope, query, accounts, {
    ...opts,
    cookie: getCookie(c, ACCOUNT_COOKIE),
  });
  const explicit = readParam(query);
  if (viewScope.kind === "all" && explicit !== undefined)
    pendingAccountCookie.set(c.req.raw, explicit);
  return selection;
}

const pendingAccountCookie = new WeakMap<Request, string>();

/**
 * Appends the queued account cookie to the final response. Handlers return
 * fresh `Response`s, which drop headers set earlier through the context, so
 * the cookie is attached after `next()`. Not HttpOnly: the navbar script also
 * writes it.
 */
export const accountCookieMiddleware: MiddlewareHandler = async (c, next) => {
  await next();
  const value = pendingAccountCookie.get(c.req.raw);
  if (value === undefined) return;
  pendingAccountCookie.delete(c.req.raw);
  c.res.headers.append(
    "Set-Cookie",
    serialize(ACCOUNT_COOKIE, value, {
      path: "/",
      sameSite: "Lax",
      maxAge: ACCOUNT_COOKIE_MAX_AGE_SECONDS,
    }),
  );
};
