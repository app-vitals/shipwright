/**
 * task-store/src/account-lookup.ts
 * multi-account-3.2: choose the account for admin-created work.
 *
 * The admin service's `POST /account-lookup/by-repos` (admin-only) reports,
 * per repo, the accounts of the agents that list it, plus whether the
 * deployment has exactly one account. chooseAccountForRepos turns that into
 * one account id or an AccountChoiceRequiredError that lists the choices:
 *
 *   - a single-account deployment uses its only account, asking nothing;
 *   - otherwise every repo involved must resolve to the same one account;
 *   - repos spanning accounts, a repo in several accounts, a repo in no
 *     account, or no repo at all: 422, naming the repos and accounts;
 *   - a failed lookup: 503 — never the default account.
 *
 * The lookup is injected (AccountLookup) so tests pass a fake; production
 * builds it with createAccountLookup from the same admin URL and key as the
 * scope resolver.
 */

import { AccountChoiceRequiredError } from "./errors.ts";

export interface RepoAccountIds {
  repo: string;
  accountIds: string[];
}

/** Response of the admin `POST /account-lookup/by-repos`. */
export interface AccountRepoLookupResult {
  repos: RepoAccountIds[];
  singleAccount: boolean;
  singleAccountId: string | null;
}

/** Resolves repos to the accounts that list them; may throw on outage. */
export type AccountLookup = (
  repos: string[],
) => Promise<AccountRepoLookupResult>;

export const ACCOUNT_LOOKUP_TIMEOUT_MS = 5000;

const CHOOSE_HINT = "pass ?accountId=<id> to choose the account";

function isLookupResult(v: unknown): v is AccountRepoLookupResult {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return (
    Array.isArray(r.repos) &&
    r.repos.every(
      (e) =>
        !!e &&
        typeof e === "object" &&
        typeof (e as RepoAccountIds).repo === "string" &&
        Array.isArray((e as RepoAccountIds).accountIds) &&
        (e as RepoAccountIds).accountIds.every((a) => typeof a === "string"),
    ) &&
    typeof r.singleAccount === "boolean" &&
    (r.singleAccountId === null || typeof r.singleAccountId === "string")
  );
}

/** HTTP AccountLookup against the admin service. Rejects on any failure. */
export function createAccountLookup(
  baseUrl: string,
  apiKey: string,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): AccountLookup {
  const base = baseUrl.replace(/\/+$/, "");
  const fetchFn = opts.fetch ?? fetch;
  return async (repos) => {
    const res = await fetchFn(`${base}/account-lookup/by-repos`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ repos }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? ACCOUNT_LOOKUP_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`account lookup failed: ${res.status}`);
    const body: unknown = await res.json();
    if (!isLookupResult(body)) {
      throw new Error("account lookup returned a malformed response");
    }
    return body;
  };
}

/** Env var naming the account of a standalone task-store (no admin lookup). */
export const STANDALONE_ACCOUNT_ENV = "SHIPWRIGHT_TASK_STORE_ACCOUNT_ID";

/** The configured standalone account id, trimmed; undefined when unset/blank. */
export function parseStandaloneAccountId(
  raw: string | undefined,
): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

/** A lookup that reports one fixed account for any repos (no admin service). */
export function createStandaloneAccountLookup(
  accountId: string,
): AccountLookup {
  return async (repos) => ({
    repos: repos.map((repo) => ({ repo, accountIds: [accountId] })),
    singleAccount: true,
    singleAccountId: accountId,
  });
}

export interface AccountLookupConfig {
  mode: "admin" | "standalone" | "default";
  lookup: AccountLookup | undefined;
  accountId?: string;
}

/**
 * account-consistency-5.3: pick the account lookup from env.
 *   - admin URL + key set: the admin lookup (SHIPWRIGHT_TASK_STORE_ACCOUNT_ID
 *     is ignored);
 *   - otherwise SHIPWRIGHT_TASK_STORE_ACCOUNT_ID, when set: admin creates use
 *     it, and agent tokens get it (no scope resolver in this mode);
 *   - otherwise no lookup, and a warning is logged: admin-token writes must
 *     pass ?accountId= (422 otherwise) and agent tokens have no access
 *     (account-consistency-7.1 — never the default account).
 */
export function resolveAccountLookupFromEnv(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = console.warn,
  opts: { fetch?: typeof fetch } = {},
): AccountLookupConfig {
  const url = env.SHIPWRIGHT_TASK_STORE_AGENTS_URL;
  const key = env.SHIPWRIGHT_TASK_STORE_AGENTS_API_KEY;
  if (url && key) {
    return { mode: "admin", lookup: createAccountLookup(url, key, opts) };
  }
  const accountId = parseStandaloneAccountId(env[STANDALONE_ACCOUNT_ENV]);
  if (accountId) {
    return {
      mode: "standalone",
      lookup: createStandaloneAccountLookup(accountId),
      accountId,
    };
  }
  warn(
    `[task-store] ${STANDALONE_ACCOUNT_ENV} is not set and no admin account lookup is configured; admin-token writes without ?accountId= are refused (422) and agent tokens have no access. Set ${STANDALONE_ACCOUNT_ENV} to name this store's account.`,
  );
  return { mode: "default", lookup: undefined };
}

function describeRepo(r: RepoAccountIds): string {
  return `${r.repo} (${r.accountIds.length ? r.accountIds.join(", ") : "no account"})`;
}

/**
 * The one account for work touching `repos` (nulls/duplicates ignored by the
 * caller or here), or an AccountChoiceRequiredError listing the choices.
 */
export async function chooseAccountForRepos(
  lookup: AccountLookup,
  repos: string[],
): Promise<string> {
  const unique = [...new Set(repos)];
  let result: AccountRepoLookupResult;
  try {
    result = await lookup(unique);
  } catch (err) {
    console.warn(
      `[account-lookup] lookup failed, asking for an account: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw new AccountChoiceRequiredError(
      503,
      `account lookup failed; ${CHOOSE_HINT}`,
      { reason: "lookup_failed", accountIds: [] },
    );
  }
  if (result.singleAccount && result.singleAccountId) {
    return result.singleAccountId;
  }

  // One entry per requested repo, in request order; a repo the response
  // leaves out counts as matching no account.
  const byRepo = new Map(
    result.repos.map((e) => [e.repo.toLowerCase(), e.accountIds]),
  );
  const entries: RepoAccountIds[] = unique.map((repo) => ({
    repo,
    accountIds: [...(byRepo.get(repo.toLowerCase()) ?? [])].sort(),
  }));
  const all = [...new Set(entries.flatMap((e) => e.accountIds))].sort();
  if (unique.length === 0) {
    throw new AccountChoiceRequiredError(
      422,
      `no repo to choose an account from; ${CHOOSE_HINT}`,
      { reason: "no_repos", accountIds: all },
    );
  }
  const unmatched = entries.filter((e) => e.accountIds.length === 0);
  if (unmatched.length > 0) {
    throw new AccountChoiceRequiredError(
      422,
      `no account found for ${unmatched.map((e) => e.repo).join(", ")}; ${CHOOSE_HINT}`,
      { reason: "no_account", accountIds: all, repos: entries },
    );
  }
  if (all.length === 1 && all[0]) return all[0];
  throw new AccountChoiceRequiredError(
    422,
    `repos resolve to more than one account: ${entries.map(describeRepo).join("; ")}; ${CHOOSE_HINT}`,
    { reason: "multiple_accounts", accountIds: all, repos: entries },
  );
}
