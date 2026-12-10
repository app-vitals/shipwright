/**
 * admin/src/coding/account-selector-ui.ts
 *
 * Dependency-free markup + constants for the navbar account selector. Shared
 * by the admin console and the metrics service (which cannot import admin's
 * runtime dependencies) — keep this file free of imports.
 */

export const ACCOUNT_PARAM = "account";
export const ALL_ACCOUNTS = "all";
/**
 * Legacy alias of {@link ACCOUNT_PARAM}. Servers that honor it resolve it
 * *before* `account`, so the selector reads it first and drops it on change.
 */
export const LEGACY_ACCOUNT_PARAM = "accountId";
/** Remembers a platform admin's account selection across pages. */
export const ACCOUNT_COOKIE = "shipwright_account";
export const ACCOUNT_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;
/**
 * Attribute a page sets to the account it actually rendered, so the navbar
 * selector shows that account rather than its own guess (single-account pages
 * resolve a missing / stale / "all" selection to the first account).
 */
export const RESOLVED_ACCOUNT_ATTR = "data-resolved-account";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Params that address a page position within one account's list. */
const PAGING_PARAMS = ["cursor", "prev"];
/** Prefix of the board's per-column "Load more" cursor params. */
const BOARD_MORE_PREFIX = "more_";

export interface SelectableAccount {
  id: string;
  name: string;
}

/**
 * The in-navbar account selector (a toolbar slot — trusted HTML).
 *
 * The slot resolver sees no request (no path, query or cookie), so the
 * selection is wired client-side: a tiny inline script marks the current
 * option from the page's resolved account ({@link renderResolvedAccountMarker}),
 * else `?accountId=` (legacy; wins over `account` server-side), else
 * `?account=`, else the cookie, and on change writes the cookie and reloads
 * the current URL with `account` set and any legacy `accountId` removed. Cursor paging (`cursor`,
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
var P=${JSON.stringify(ACCOUNT_PARAM)},L=${JSON.stringify(LEGACY_ACCOUNT_PARAM)},K=${JSON.stringify(ACCOUNT_COOKIE)};
var q=new URLSearchParams(location.search),fromUrl=q.has(L)?q.get(L):q.get(P);
var m=document.cookie.match(new RegExp("(?:^|; )"+K+"=([^;]*)"));
var fromCookie=null;try{fromCookie=m?decodeURIComponent(m[1]):null}catch(e){}
function mark(){var r=document.querySelector("[${RESOLVED_ACCOUNT_ATTR}]");
var want=(r&&r.getAttribute(${JSON.stringify(RESOLVED_ACCOUNT_ATTR)}))||fromUrl||fromCookie;
if(want){for(var i=0;i<sel.options.length;i++){if(sel.options[i].value===want){sel.value=want;break}}}}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",mark);else mark();
sel.addEventListener("change",function(){
document.cookie=K+"="+encodeURIComponent(sel.value)+"; Path=/; Max-Age=${ACCOUNT_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax";
var u=new URL(location.href);u.searchParams.delete(L);u.searchParams.set(P,sel.value);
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
