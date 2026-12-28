/**
 * plugins/shipwright/scripts/error-patrol/repo-filter.ts
 *
 * Testable core of the per-repo error-scan (PCR-3.4): fetch unresolved provider (Sentry by default)
 * issues, keep only those whose Sentry project maps to the named repo, diff
 * them against the repo's prior PatrolFindings, and return the result file the
 * cron-run-recorder posts (outcome, metrics, machineState, findings).
 *
 * - fetch is injected; nothing is read from or written to the filesystem.
 * - Issues whose project has no mapping are counted in `metrics.unmapped` and
 *   dropped; issues mapped to a different repo are counted in
 *   `metrics.other_repo`. Neither produces a finding, so neither can get a task.
 * - Never logs or returns the auth token.
 */

import type { ErrorIssue, ErrorProvider } from "./provider.ts";

/** Sentry project slug -> `org/repo`, or null when the project is unmapped. */
export type ProjectRepoMap = Record<string, string | null>;

export interface PriorFinding {
  fingerprint: string;
  status: string;
  detail?: { count?: number } | null;
}

export interface FindingRecord {
  fingerprint: string;
  status: "open" | "resolved";
  detail: Record<string, unknown>;
}

export interface ScanResult {
  outcome: "ok" | "no_op";
  metrics: {
    new: number;
    regressed: number;
    unchanged: number;
    resolved: number;
    unmapped: number;
    other_repo: number;
  };
  machineState: { projectRepoMap: ProjectRepoMap };
  findings: FindingRecord[];
}

export interface FilterResult {
  kept: ErrorIssue[];
  unmapped: number;
  otherRepo: number;
}

export function filterIssuesForRepo(
  issues: ErrorIssue[],
  map: ProjectRepoMap,
  repo: string,
): FilterResult {
  const kept: ErrorIssue[] = [];
  let unmapped = 0;
  let otherRepo = 0;
  for (const issue of issues) {
    const mapped = map[issue.project];
    if (!mapped) unmapped++;
    else if (mapped.toLowerCase() !== repo.toLowerCase()) otherRepo++;
    else kept.push(issue);
  }
  return { kept, unmapped, otherRepo };
}

const toDetail = (i: ErrorIssue, repo: string): Record<string, unknown> => ({
  shortId: i.shortId,
  title: i.title,
  culprit: i.culprit,
  permalink: i.permalink,
  project: i.project,
  repo,
  count: i.count,
  userCount: i.userCount,
  firstSeen: i.firstSeen,
  lastSeen: i.lastSeen,
});

export async function scanRepo(
  provider: ErrorProvider,
  opts: { repo: string; projectRepoMap: ProjectRepoMap; prior: PriorFinding[] },
): Promise<ScanResult> {
  const issues = await provider.listUnresolvedIssues();
  const { kept, unmapped, otherRepo } = filterIssuesForRepo(
    issues,
    opts.projectRepoMap,
    opts.repo,
  );
  const prior = new Map(opts.prior.map((p) => [p.fingerprint, p]));
  const metrics = {
    new: 0,
    regressed: 0,
    unchanged: 0,
    resolved: 0,
    unmapped,
    other_repo: otherRepo,
  };
  const findings: FindingRecord[] = [];
  const seen = new Set<string>();

  for (const issue of kept) {
    seen.add(issue.id);
    const before = prior.get(issue.id);
    if (!before) metrics.new++;
    else if (
      before.status !== "open" ||
      issue.count > (before.detail?.count ?? 0)
    )
      metrics.regressed++;
    else metrics.unchanged++;
    findings.push({
      fingerprint: issue.id,
      status: "open",
      detail: toDetail(issue, opts.repo),
    });
  }
  for (const p of opts.prior) {
    if (p.status === "open" && !seen.has(p.fingerprint)) {
      metrics.resolved++;
      findings.push({
        fingerprint: p.fingerprint,
        status: "resolved",
        detail: { ...(p.detail ?? {}), repo: opts.repo },
      });
    }
  }

  const changed = metrics.new + metrics.regressed + metrics.resolved > 0;
  return {
    outcome: changed ? "ok" : "no_op",
    metrics,
    machineState: { projectRepoMap: opts.projectRepoMap },
    findings,
  };
}
