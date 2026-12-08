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
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { serialize } from "hono/utils/cookie";
import type { RoleViewScope } from "./view-scope.ts";

export const ACCOUNT_PARAM = "account";
export const ALL_ACCOUNTS = "all";
/** Remembers a platform admin's account selection across pages. */
export const ACCOUNT_COOKIE = "shipwright_account";
export const ACCOUNT_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;
/**
 * Attribute a page sets to the account it actually rendered, so the navbar
 * selector shows that account rather than its own guess (single-account pages
 * resolve a missing / stale / "all" selection to the first account).
 */
export const RESOLVED_ACCOUNT_ATTR = "data-resolved-account";

/** Params that address a page position within one account's list. */
const PAGING_PARAMS = ["cursor", "prev"];
/** Prefix of the board's per-column "Load more" cursor params. */
const BOARD_MORE_PREFIX = "more_";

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

/**
 * The in-navbar account selector (a toolbar slot — trusted HTML).
 *
 * The slot resolver sees no request (no path, query or cookie), so the
 * selection is wired client-side: a tiny inline script marks the current
 * option from the page's resolved account ({@link renderResolvedAccountMarker}),
 * else `?account=`, else the cookie, and on change writes the cookie
 * and reloads the current URL with `account` set. Cursor paging (`cursor`,
 * `prev` and the board's `more_<column>`) is dropped on change because a cursor
 * is only valid within the account it was issued for.
 *
 * Renders nothing for non-admins; the caller decides who sees it.
 */
export function renderAccountSelector(opts: {
  accounts: SelectableAccount[];
}): string {
  const options = [
    `<option value="${ALL_ACCOUNTS}">All accounts</option>`,
    ...opts.accounts.map(
      (a) =>
        `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`,
    ),
  ].join("");
  const script = `(function(){
var sel=document.getElementById("account-select");if(!sel)return;
var P=${JSON.stringify(ACCOUNT_PARAM)},K=${JSON.stringify(ACCOUNT_COOKIE)};
var fromUrl=new URLSearchParams(location.search).get(P);
var m=document.cookie.match(new RegExp("(?:^|; )"+K+"=([^;]*)"));
var fromCookie=null;try{fromCookie=m?decodeURIComponent(m[1]):null}catch(e){}
function mark(){var r=document.querySelector("[${RESOLVED_ACCOUNT_ATTR}]");
var want=(r&&r.getAttribute(${JSON.stringify(RESOLVED_ACCOUNT_ATTR)}))||fromUrl||fromCookie;
if(want){for(var i=0;i<sel.options.length;i++){if(sel.options[i].value===want){sel.value=want;break}}}}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",mark);else mark();
sel.addEventListener("change",function(){
document.cookie=K+"="+encodeURIComponent(sel.value)+"; Path=/; Max-Age=${ACCOUNT_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax";
var u=new URL(location.href);u.searchParams.set(P,sel.value);
var drop=[];var paging=${JSON.stringify(PAGING_PARAMS)};u.searchParams.forEach(function(v,k){if(paging.indexOf(k)>=0||k.indexOf(${JSON.stringify(BOARD_MORE_PREFIX)})===0)drop.push(k)});
drop.forEach(function(k){u.searchParams.delete(k)});
location.href=u.toString();
});
})();`;
  return `<span class="account-selector" data-testid="account-selector" style="display:inline-flex;align-items:center;gap:6px">
    <label for="account-select" style="font-size:12px">Account</label>
    <select id="account-select" name="${ACCOUNT_PARAM}">${options}</select>
    <script>${script}</script>
  </span>`;
}

/**
 * Hidden marker naming the account a single-account page rendered; the navbar
 * selector prefers it over `?account=` and the cookie. Empty for no account.
 */
export function renderResolvedAccountMarker(accountId: string | null): string {
  if (!accountId) return "";
  return `<span hidden ${RESOLVED_ACCOUNT_ATTR}="${escapeHtml(accountId)}"></span>`;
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
