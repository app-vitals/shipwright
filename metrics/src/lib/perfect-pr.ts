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
