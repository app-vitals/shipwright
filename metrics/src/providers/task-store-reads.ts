/**
 * metrics/src/providers/task-store-reads.ts
 * Cache keys and strict-subset derivation for TaskStoreProvider's task-store
 * reads. Pure — no I/O.
 *
 * Every provider read is cached under a key that names its query shape, its
 * window and its repo scope, so different windows, filters or scopes never
 * share an entry. A windowed read whose filter is narrower than a cached
 * window read (same resource, same window start, same repo scope) can be
 * answered from the cached rows instead of a new request — but only once
 * isSupersetRead() has confirmed the cached read's server filter covers it.
 */

import {
  inWindow,
  type PrRecord,
  prAnchor,
  type RepoScope,
  type TaskRecord,
  taskAnchor,
} from "../lib/task-store-client.ts";

/**
 * Scope marker for reads made with the service's account-wide token and never
 * narrowed to the provider's repo (system crons, readiness, the zero-PR
 * diagnostic). Distinct from every `org/repo` string and from `null`
 * (all repos visible to a windowed read).
 */
export const ACCOUNT_SCOPE = "@account";

/**
 * Scope marker for an account-wide read made on behalf of `account`. With no
 * account (null/undefined = all accounts) this is plain ACCOUNT_SCOPE, so keys
 * are unchanged; with an account id it is distinct per account, so an "all"
 * result can never be served to a single-account request or across accounts.
 */
export function accountScope(account?: string | null): string {
  return account ? `${ACCOUNT_SCOPE}:${account}` : ACCOUNT_SCOPE;
}

/**
 * Stable cache key for a read shape: properties are sorted and undefined
 * values dropped, so property order never changes the key.
 */
export function readKey(shape: Record<string, unknown>): string {
  return JSON.stringify(
    Object.keys(shape)
      .filter((k) => shape[k] !== undefined)
      .sort()
      .map((k) => [k, shape[k]]),
  );
}

/** Server-side filters a windowed list read can carry (record field names). */
export interface ReadFilter {
  status?: string;
  state?: string;
  reviewState?: string;
}

/**
 * A windowed list read (listTasks/listPrs). The server pre-filters on
 * `updatedSince = window.from`, `repo` and `filter`; the client then keeps rows
 * whose anchor falls inside [from, to].
 */
export interface WindowedRead {
  resource: "tasks" | "prs";
  window: { from: string; to: string };
  /** Repo scope (one repo or several); null means every repo the token can see. */
  repo: RepoScope | null;
  filter: ReadFilter;
  /** Account scope; null/undefined means all accounts. */
  account?: string | null;
}

/**
 * Cache-key form of a repo scope: null for none, the repo itself for one, the
 * sorted list joined by NUL for several (never equal to an `org/repo`).
 */
export function repoKey(repo: RepoScope | null | undefined): string | null {
  if (repo === null || repo === undefined) return null;
  if (typeof repo === "string") return repo;
  if (repo.length === 1) return repo[0] ?? null;
  return `\0${[...repo].sort().join("\0")}`;
}

function sortedFilter(filter: ReadFilter): ReadFilter {
  const out: Record<string, string> = {};
  for (const k of Object.keys(filter).sort()) {
    const v = filter[k as keyof ReadFilter];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Cache key for a windowed read: resource, window, repo scope and filter. */
export function windowedReadKey(r: WindowedRead): string {
  return readKey({
    kind: r.resource,
    from: r.window.from,
    to: r.window.to,
    scope: repoKey(r.repo),
    account: r.account || undefined,
    filter: sortedFilter(r.filter),
  });
}

/**
 * True only when every row `requested` could return is provably among the
 * rows `cached` returned: same resource, same window start (so the server's
 * updatedSince pre-filter is identical), same repo and account scope, a window end at or
 * after the requested one, and a cached server filter that is unset or equal
 * on every field (never narrower than or different from the request).
 */
export function isSupersetRead(
  cached: WindowedRead,
  requested: WindowedRead,
): boolean {
  if (cached.resource !== requested.resource) return false;
  if (repoKey(cached.repo) !== repoKey(requested.repo)) return false;
  if ((cached.account || null) !== (requested.account || null)) return false;
  if (cached.window.from !== requested.window.from) return false;
  if (Date.parse(cached.window.to) < Date.parse(requested.window.to)) {
    return false;
  }
  for (const k of Object.keys(cached.filter) as Array<keyof ReadFilter>) {
    const v = cached.filter[k];
    if (v !== undefined && requested.filter[k] !== v) return false;
  }
  return true;
}

/**
 * Narrows rows from a superset read to what `requested` returns: applies the
 * requested filter fields and re-applies its window via the resource's anchor.
 * Call only after isSupersetRead() has confirmed the superset.
 */
export function deriveSubset<T extends TaskRecord | PrRecord>(
  rows: T[],
  requested: WindowedRead,
): T[] {
  const anchor =
    requested.resource === "tasks"
      ? (row: T) => taskAnchor(row as TaskRecord)
      : (row: T) => prAnchor(row as PrRecord);
  const filter = Object.entries(sortedFilter(requested.filter));
  return rows.filter(
    (row) =>
      filter.every(
        ([k, v]) => (row as unknown as Record<string, unknown>)[k] === v,
      ) && inWindow(anchor(row), requested.window),
  );
}
