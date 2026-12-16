/**
 * admin/src/coding/system-cron-repo-source.ts
 * The one answer to "which repositories does this account have" for system
 * crons, shared by the scheduler and the settings page:
 *   - the GitHub lookup App's listing when it is configured for the account;
 *   - otherwise the repos covered by the account's loop-enabled agents
 *     (listAccountCoveredRepos), so system crons work with no lookup App.
 * A lookup failure (rejection) propagates to the caller; a failure reading
 * agent coverage is wrapped in CoverageResolutionError so callers can tell
 * the two apart.
 */

/** Structural lookup result (matches GithubLookupService.listRepositories). */
export interface LookupListingResult {
  configured: boolean;
  repos: { fullName: string; archived: boolean }[];
  syncState?: "syncing" | "ready" | "stale" | "failed";
  fetchedAt?: string | number | Date | null;
  progress?: { reposSeen: number; totalCount?: number | null } | null;
}

export interface RepoSourceDeps {
  /** Absent when the platform has no lookup App service at all. */
  lookup?: {
    listRepositories(accountId?: string | null): Promise<LookupListingResult>;
  };
  /** Repos covered by a loop-enabled agent in the account. */
  coveredRepos: (accountId: string) => Promise<string[]>;
}

export type AccountRepoSource =
  | { source: "lookup"; listing: LookupListingResult }
  | { source: "agents"; repos: string[] };

export class CoverageResolutionError extends Error {
  constructor(readonly original: unknown) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "CoverageResolutionError";
  }
}

export async function resolveAccountRepos(
  accountId: string,
  deps: RepoSourceDeps,
): Promise<AccountRepoSource> {
  if (deps.lookup) {
    const listing = await deps.lookup.listRepositories(accountId);
    if (listing.configured) return { source: "lookup", listing };
  }
  try {
    return { source: "agents", repos: await deps.coveredRepos(accountId) };
  } catch (err) {
    throw new CoverageResolutionError(err);
  }
}
