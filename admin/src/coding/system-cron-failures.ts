/**
 * admin/src/coding/system-cron-failures.ts
 * Which repos a system cron is failing for, derived from its blocked scan tasks
 * and its latest run per repo. Pure, so it is unit-testable.
 */

import type { RepoRunSummary } from "./system-cron-runs.ts";

/** The fields read from a blocked `source: system-cron` task. */
export interface BlockedSystemCronTask {
  repo?: string | null;
  /** The id of the cron that filed the task. */
  originRef?: string | null;
  blockedReason?: string | null;
  blockedAt?: string | null;
}

export interface CronRepoFailure {
  repo: string;
  /** Reason of the most recently blocked task. */
  reason: string;
  /** Earliest block time among the repo's blocked tasks; null when unknown. */
  since: string | null;
}

export const NO_REASON = "No reason recorded";

/** Epoch ms of `iso`, or -Infinity when absent or unparseable. */
function time(iso: string | null | undefined): number {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t;
}

/**
 * The repos `cronId` is failing for, by name. A repo recovers when its latest
 * run did not fail and finished after the newest block; with no run history it
 * stays failing for as long as a task is blocked. Repos match ignoring case.
 */
export function cronFailures(
  cronId: string,
  blocked: readonly BlockedSystemCronTask[],
  runs: readonly RepoRunSummary[] = [],
): CronRepoFailure[] {
  const byRepo = new Map<string, BlockedSystemCronTask[]>();
  for (const task of blocked) {
    if (task.originRef !== cronId || !task.repo) continue;
    const key = task.repo.toLowerCase();
    byRepo.set(key, [...(byRepo.get(key) ?? []), task]);
  }

  const failures: CronRepoFailure[] = [];
  for (const [key, tasks] of byRepo) {
    const newestFirst = [...tasks].sort(
      (a, b) => time(b.blockedAt) - time(a.blockedAt),
    );
    const newest = newestFirst[0] as BlockedSystemCronTask;
    const latestRun = runs
      .filter((r) => r.repo.toLowerCase() === key)
      .sort((a, b) => time(b.finishedAt) - time(a.finishedAt))[0];
    const blockedMs = time(newest.blockedAt);
    if (
      latestRun &&
      latestRun.outcome !== "failed" &&
      Number.isFinite(blockedMs) &&
      time(latestRun.finishedAt) > blockedMs
    )
      continue;
    const times = newestFirst.filter((t) => Number.isFinite(time(t.blockedAt)));
    failures.push({
      repo: newest.repo as string,
      reason: newest.blockedReason?.trim() || NO_REASON,
      since: times.at(-1)?.blockedAt ?? null,
    });
  }
  return failures.sort((a, b) => a.repo.localeCompare(b.repo));
}
