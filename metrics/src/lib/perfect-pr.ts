/**
 * metrics/src/lib/perfect-pr.ts
 * Pure aggregation for the Quality tab's perfect-PR section. No I/O.
 *
 * Headline is perfect / (perfect + missed): a blank verdict is provisional and
 * is in neither side; closed-without-merge is counted apart. Each part is
 * pass / (pass + miss) with unknown reported separately and never counted.
 */

import type { QualityPrRecord } from "./task-store-client.ts";

export interface PartTally {
  pass: number;
  miss: number;
  unknown: number;
  /** pass / (pass + miss); null when nothing is known. */
  rate: number | null;
}

export interface WeekBucket {
  /** Monday of the week (YYYY-MM-DD), dashboard timezone. */
  week: string;
  perfect: number;
  missed: number;
  /** perfect + missed: the headline's denominator for the week. */
  final: number;
  blank: number;
  closedWithoutMerge: number;
}

export interface ReleaseMarker {
  version: string;
  firstSeenAt: string;
}

export interface PerfectPrResult {
  headline: {
    perfect: number;
    missed: number;
    final: number;
    rate: number | null;
  };
  parts: { commits: PartTally; ci: PartTally; review: PartTally };
  blank: number;
  closedWithoutMerge: number;
  strict: { perfect: number; known: number; rate: number | null };
  trend: {
    /** "week" (Monday-anchored, the default) or "day". */
    groupBy: "day" | "week";
    /** Buckets, oldest first. Each `week` is the bucket's first day: a Monday for week, the day itself for day. */
    weeks: WeekBucket[];
    releases: ReleaseMarker[];
  };
}

/** pass / (pass + miss); null when both are 0. */
export function passRate(pass: number, miss: number): number | null {
  const known = pass + miss;
  return known === 0 ? null : pass / known;
}

/**
 * The time a PR is placed in a range by: merge time for a merged PR, the
 * verdict's evaluation time for one closed without merging. Null when it has
 * no verdict or no usable time.
 */
export function qualityPrAnchor(
  p: Pick<
    QualityPrRecord,
    "verdictOutcome" | "mergedAt" | "verdictEvaluatedAt"
  >,
): string | null {
  if (!p.verdictOutcome) return null;
  if (p.verdictOutcome === "closed_without_merge") {
    return p.verdictEvaluatedAt ?? null;
  }
  return p.mergedAt ?? null;
}

/**
 * Every bucket from the bucket of `from` to the bucket of `to`, no gaps.
 * `stepDays` is the bucket length: 7 for weeks (the default), 1 for days.
 */
export function weeksInRange(
  from: string,
  to: string,
  weekOf: (ts: string) => string,
  stepDays = 7,
): string[] {
  const last = weekOf(to);
  const weeks: string[] = [];
  let cursor = weekOf(from);
  while (cursor <= last) {
    weeks.push(cursor);
    const d = new Date(`${cursor}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + stepDays);
    cursor = d.toISOString().slice(0, 10);
  }
  return weeks;
}

type Part = "pass" | "miss" | "unknown";

function tally(rows: QualityPrRecord[], pick: (p: QualityPrRecord) => unknown) {
  const t = { pass: 0, miss: 0, unknown: 0 };
  for (const p of rows) {
    const v = pick(p) as Part | null | undefined;
    if (v === "pass") t.pass++;
    else if (v === "miss") t.miss++;
    else t.unknown++;
  }
  return { ...t, rate: passRate(t.pass, t.miss) } satisfies PartTally;
}

export function aggregatePerfectPrs(
  prs: readonly QualityPrRecord[],
  opts: {
    from: string;
    to: string;
    /** Start of the bucket (YYYY-MM-DD) a timestamp falls in. */
    weekOf: (ts: string) => string;
    groupBy?: "day" | "week";
  },
): PerfectPrResult {
  const groupBy = opts.groupBy ?? "week";
  const from = Date.parse(opts.from);
  const to = Date.parse(opts.to);
  const inRange: { pr: QualityPrRecord; anchor: string }[] = [];
  for (const pr of prs) {
    if (pr.origin !== "shipwright") continue;
    const anchor = qualityPrAnchor(pr);
    if (!anchor) continue;
    const t = Date.parse(anchor);
    if (Number.isNaN(t) || t < from || t > to) continue;
    inRange.push({ pr, anchor });
  }

  const weeks = new Map<string, WeekBucket>(
    weeksInRange(
      opts.from,
      opts.to,
      opts.weekOf,
      groupBy === "day" ? 1 : 7,
    ).map((week) => [
      week,
      {
        week,
        perfect: 0,
        missed: 0,
        final: 0,
        blank: 0,
        closedWithoutMerge: 0,
      },
    ]),
  );

  let perfect = 0;
  let missed = 0;
  let blank = 0;
  let closedWithoutMerge = 0;
  let strictPerfect = 0;
  let strictKnown = 0;
  const partRows: QualityPrRecord[] = [];

  for (const { pr, anchor } of inRange) {
    const bucket = weeks.get(opts.weekOf(anchor));
    switch (pr.verdictOutcome) {
      case "perfect":
      case "missed": {
        if (pr.verdictOutcome === "perfect") perfect++;
        else missed++;
        if (bucket) {
          if (pr.verdictOutcome === "perfect") bucket.perfect++;
          else bucket.missed++;
          bucket.final++;
        }
        if (pr.strictPerfect === true || pr.strictPerfect === false) {
          strictKnown++;
          if (pr.strictPerfect) strictPerfect++;
        }
        partRows.push(pr);
        break;
      }
      case "blank":
        blank++;
        if (bucket) bucket.blank++;
        partRows.push(pr);
        break;
      case "closed_without_merge":
        closedWithoutMerge++;
        if (bucket) bucket.closedWithoutMerge++;
        break;
    }
  }

  return {
    headline: {
      perfect,
      missed,
      final: perfect + missed,
      rate: passRate(perfect, missed),
    },
    parts: {
      commits: tally(partRows, (p) => p.verdictCommits),
      ci: tally(partRows, (p) => p.verdictCi),
      review: tally(partRows, (p) => p.verdictReview),
    },
    blank,
    closedWithoutMerge,
    strict: {
      perfect: strictPerfect,
      known: strictKnown,
      rate: passRate(strictPerfect, strictKnown - strictPerfect),
    },
    trend: { groupBy, weeks: [...weeks.values()], releases: [] },
  };
}

// ─── Per-repo / per-account groups and the missed-PR list ────────────────────

/** A PR row with the extra columns the groups and the missed list read. */
export type PerfectPrDetailRecord = QualityPrRecord & {
  title?: string | null;
  verdictMissedParts?: string[] | null;
  accountId?: string | null;
};

/** Extra columns the detail read adds to the quality field list. */
export const PERFECT_PR_DETAIL_FIELDS = {
  account: ["accountId"],
  missed: ["title", "verdictMissedParts"],
} as const;

/** Every extra column one shared read carries, so any grouping can reuse it. */
export const PERFECT_PR_ROW_FIELDS = [
  ...PERFECT_PR_DETAIL_FIELDS.account,
  ...PERFECT_PR_DETAIL_FIELDS.missed,
] as const;

/** Missed PRs listed when `limit` is not given. */
export const DEFAULT_MISSED_LIMIT = 50;

export interface PerfectPrGroup {
  /** The repo (`org/name`) or the account id. */
  key: string;
  headline: PerfectPrResult["headline"];
  parts: PerfectPrResult["parts"];
}

export interface MissedPr {
  repo: string;
  prNumber: number;
  title: string | null;
  missedParts: string[];
  mergedAt: string | null;
}

type AggregateOpts = Parameters<typeof aggregatePerfectPrs>[1];

/**
 * One figure set per repo or per account, over the same rows the headline is
 * computed from. A group appears when it has at least one PR placed in the
 * range; sorted by key.
 */
export function groupPerfectPrs(
  prs: readonly PerfectPrDetailRecord[],
  by: "repo" | "account",
  opts: AggregateOpts,
): PerfectPrGroup[] {
  const buckets = new Map<string, PerfectPrDetailRecord[]>();
  for (const pr of prs) {
    const key = by === "repo" ? pr.repo : pr.accountId;
    const k = typeof key === "string" && key ? key : "unknown";
    const list = buckets.get(k);
    if (list) list.push(pr);
    else buckets.set(k, [pr]);
  }
  const groups: PerfectPrGroup[] = [];
  for (const key of [...buckets.keys()].sort()) {
    const r = aggregatePerfectPrs(buckets.get(key) ?? [], opts);
    if (r.headline.final + r.blank + r.closedWithoutMerge === 0) continue;
    groups.push({ key, headline: r.headline, parts: r.parts });
  }
  return groups;
}

/**
 * Shipwright-origin PRs with a missed verdict placed in the range, newest
 * first. `total` is the full count before `limit`.
 */
export function missedPerfectPrs(
  prs: readonly PerfectPrDetailRecord[],
  opts: { from: string; to: string },
  limit: number,
): { missedPrs: MissedPr[]; missedTotal: number } {
  const from = Date.parse(opts.from);
  const to = Date.parse(opts.to);
  const missed: { pr: PerfectPrDetailRecord; at: number }[] = [];
  for (const pr of prs) {
    if (pr.origin !== "shipwright" || pr.verdictOutcome !== "missed") continue;
    const anchor = qualityPrAnchor(pr);
    if (!anchor) continue;
    const at = Date.parse(anchor);
    if (Number.isNaN(at) || at < from || at > to) continue;
    missed.push({ pr, at });
  }
  missed.sort((a, b) => b.at - a.at || b.pr.prNumber - a.pr.prNumber);
  return {
    missedTotal: missed.length,
    missedPrs: missed.slice(0, limit).map(({ pr }) => ({
      repo: pr.repo,
      prNumber: pr.prNumber,
      title: pr.title ?? null,
      missedParts: Array.isArray(pr.verdictMissedParts)
        ? [...pr.verdictMissedParts]
        : [],
      mergedAt: pr.mergedAt ?? null,
    })),
  };
}
