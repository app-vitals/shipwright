/**
 * metrics/src/lib/sibling-usefulness.ts
 * Pure aggregation of review-pass sibling usage into per-repo usefulness
 * figures. No I/O. Inputs are pass-level fields only (sibling lists, scan
 * status and duration, finding verification and reviewer types); no reviewer
 * or finding text is read.
 *
 * A pass is (prRecordId, passKey); the task store repeats pass-level fields on
 * each reviewer row, so a pass is counted once however many rows it has.
 */

/** One reviewer row of a pass (GET /review-passes/sibling-usage). */
export interface SiblingUsageInput {
  prRecordId: string;
  passKey: string;
  repo: string;
  reviewerType: string;
  siblingsOffered: string[];
  siblingsOpened: string[];
  privateScanStatus: string | null;
  privateScanMs: number | null;
}

/** One advisory finding (GET /review-findings/advisory-siblings). */
export interface AdvisoryFindingInput {
  prRecordId: string;
  passKey: string;
  repo: string;
  reviewers: string[];
  verification: string;
}

export interface ScanFigures {
  /** Passes by privateScanStatus; passes with no status are not counted. */
  statusCounts: Record<string, number>;
  /** Nearest-rank percentiles of privateScanMs; 0 when no pass recorded one. */
  durationMs: { p50: number; p95: number };
}

export interface SiblingUsefulnessFigures {
  /** Passes where at least one sibling repo was offered. */
  reviewsWithSiblingsOffered: number;
  /** Passes where at least one reviewer opened a sibling repo. */
  reviewsWithSiblingOpened: number;
  advisoryFindings: number;
  /** Advisory findings the verifier substantiated (verification = verified). */
  advisoryVerified: number;
  /** advisoryVerified / advisoryFindings; 0 when there are none. */
  verifiedShare: number;
  /**
   * Advisory findings raised only by reviewers that opened a sibling in that
   * pass: no same-repo reviewer (one that opened none) also raised them.
   */
  advisoryNotRaisedBySameRepo: number;
  scan: ScanFigures;
}

export interface RepoSiblingUsefulness extends SiblingUsefulnessFigures {
  repo: string;
}

export interface SiblingUsefulnessResult {
  repos: RepoSiblingUsefulness[];
  total: SiblingUsefulnessFigures;
}

/** Nearest-rank percentile (`p` in 1..100) of `values`; 0 when empty. */
export function nearestRank(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] as number;
}

interface PassAcc {
  repo: string;
  offered: boolean;
  opened: boolean;
  scanStatus: string | null;
  scanMs: number | null;
  /** Reviewer types that opened a sibling in this pass. */
  openers: Set<string>;
}

const UNTIMED_SCAN_STATUSES = new Set(["skipped", "not_recorded"]);

const passKeyOf = (prRecordId: string, passKey: string) =>
  `${prRecordId}\u0000${passKey}`;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function figures(
  passes: PassAcc[],
  findings: Array<{ finding: AdvisoryFindingInput; pass?: PassAcc }>,
): SiblingUsefulnessFigures {
  const statusCounts: Record<string, number> = {};
  const durations: number[] = [];
  for (const p of passes) {
    if (p.scanStatus)
      statusCounts[p.scanStatus] = (statusCounts[p.scanStatus] ?? 0) + 1;
    // No scan time for `skipped` (nothing was scanned) or `not_recorded`.
    if (p.scanMs !== null && !UNTIMED_SCAN_STATUSES.has(p.scanStatus ?? ""))
      durations.push(p.scanMs);
  }
  const verified = findings.filter(
    (f) => f.finding.verification === "verified",
  ).length;
  const notSameRepo = findings.filter(({ finding, pass }) => {
    if (!pass || finding.reviewers.length === 0) return false;
    return finding.reviewers.every((r) => pass.openers.has(r));
  }).length;
  return {
    reviewsWithSiblingsOffered: passes.filter((p) => p.offered).length,
    reviewsWithSiblingOpened: passes.filter((p) => p.opened).length,
    advisoryFindings: findings.length,
    advisoryVerified: verified,
    verifiedShare:
      findings.length === 0 ? 0 : round2(verified / findings.length),
    advisoryNotRaisedBySameRepo: notSameRepo,
    scan: {
      statusCounts,
      durationMs: {
        p50: nearestRank(durations, 50),
        p95: nearestRank(durations, 95),
      },
    },
  };
}

export function aggregateSiblingUsefulness(
  rows: SiblingUsageInput[],
  advisory: AdvisoryFindingInput[],
): SiblingUsefulnessResult {
  const passes = new Map<string, PassAcc>();
  for (const r of rows) {
    const key = passKeyOf(r.prRecordId, r.passKey);
    let p = passes.get(key);
    if (!p) {
      p = {
        repo: r.repo,
        offered: false,
        opened: false,
        scanStatus: null,
        scanMs: null,
        openers: new Set(),
      };
      passes.set(key, p);
    }
    if (r.siblingsOffered.length > 0) p.offered = true;
    if (r.siblingsOpened.length > 0) {
      p.opened = true;
      p.openers.add(r.reviewerType);
    }
    // Pass-level fields repeat on every row; keep the first recorded value.
    p.scanStatus ??= r.privateScanStatus;
    p.scanMs ??= r.privateScanMs;
  }

  const withPass = advisory.map((finding) => ({
    finding,
    pass: passes.get(passKeyOf(finding.prRecordId, finding.passKey)),
  }));

  const repoNames = new Set<string>();
  for (const p of passes.values()) repoNames.add(p.repo);
  for (const f of advisory) repoNames.add(f.repo);

  const repos = [...repoNames].sort().map((repo) => ({
    repo,
    ...figures(
      [...passes.values()].filter((p) => p.repo === repo),
      withPass.filter((f) => f.finding.repo === repo),
    ),
  }));

  return { repos, total: figures([...passes.values()], withPass) };
}
