/**
 * metrics/src/lib/blocked-work.ts
 * The Quality tab's blocked-work figures: shapes the task store's
 * block-episode summary and counts the raw texts of unnamed reasons. No I/O.
 */

import type {
  BlockGroupRecord,
  BlockSummaryRecord,
} from "./task-store-client.ts";

/** Unnamed reason texts listed. */
export const TOP_UNNAMED_TEXTS = 10;

/** The task store's category for reasons nobody has named. */
export const UNNAMED_CATEGORY = "unnamed";

/** A digit run, or a commit id: 7 to 40 hex characters holding a digit. */
const VARIABLE_PART = /\b(?=[a-f]*\d)[0-9a-f]{7,40}\b|\d+/gi;

/**
 * A reason text with commit ids and digits replaced by `<n>`, so that
 * near-identical texts count together.
 */
export function collapseReasonText(text: string): string {
  return text.trim().replace(/\s+/g, " ").replace(VARIABLE_PART, "<n>");
}

export interface UnnamedText {
  text: string;
  count: number;
}

/** Counts collapsed texts as episodes arrive, so no episode list is held. */
export function createReasonTextCounter(): {
  add(text: string | null | undefined): void;
  top(limit: number): UnnamedText[];
} {
  const counts = new Map<string, number>();
  return {
    add(text) {
      const key = collapseReasonText(text ?? "");
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    },
    top(limit) {
      return [...counts]
        .map(([text, count]) => ({ text, count }))
        .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
        .slice(0, limit);
    },
  };
}

interface GroupFigures {
  episodes: number;
  open: number;
  totalDurationMs: number;
  medianDurationMs: number;
  p90DurationMs: number;
}

interface Share {
  count: number;
  total: number;
  /** count / total; null when the total is zero. */
  ratio: number | null;
}

export interface ReasonSources {
  /** Each is out of the blocks with a recorded source. */
  sent: Share;
  parsed: Share;
  missing: Share;
  /** Blocks with no recorded source; in none of the totals. */
  notRecorded: number;
  /** Each method's share of the `missing` blocks. */
  missingByMethod: (Share & { method: string })[];
}

export interface BlockedWork {
  headline: {
    blocks: number;
    /** Blocks started in the range that are still open. */
    openNow: number;
    named: { count: number; total: number; ratio: number | null };
  };
  categories: (GroupFigures & {
    category: string;
    codes: (GroupFigures & { code: string; resolver: string | null })[];
  })[];
  trend: {
    weekStart: string;
    blocks: number;
    unnamed: number;
    categories: BlockSummaryRecord["trend"][number]["categories"];
  }[];
  unnamedTexts: UnnamedText[];
  waitingOnDependency: number;
  /** Null when the task store does not report it. */
  reasonSources: ReasonSources | null;
}

function share(count: number, total: number): Share {
  return { count, total, ratio: total > 0 ? count / total : null };
}

function reasonSources(
  s: BlockSummaryRecord["reasonSources"],
): ReasonSources | null {
  if (!s) return null;
  const recorded = s.sent + s.parsed + s.missing;
  return {
    sent: share(s.sent, recorded),
    parsed: share(s.parsed, recorded),
    missing: share(s.missing, recorded),
    notRecorded: s.notRecorded,
    missingByMethod: s.missingByMethod.map((m) => ({
      method: m.method,
      ...share(m.episodes, s.missing),
    })),
  };
}

function figures(g: BlockGroupRecord): GroupFigures {
  return {
    episodes: g.episodes,
    open: g.open,
    totalDurationMs: g.totalDurationMs,
    medianDurationMs: g.medianDurationMs,
    p90DurationMs: g.p90DurationMs,
  };
}

const sum = <T>(rows: readonly T[], of: (row: T) => number): number =>
  rows.reduce((total, row) => total + of(row), 0);

export function buildBlockedWork(
  summary: BlockSummaryRecord,
  unnamedTexts: UnnamedText[],
  waitingOnDependency: number,
): BlockedWork {
  const blocks = sum(summary.byCategory, (g) => g.episodes);
  const named =
    blocks -
    sum(
      summary.byCategory.filter((g) => g.key === UNNAMED_CATEGORY),
      (g) => g.episodes,
    );
  return {
    headline: {
      blocks,
      openNow: sum(summary.byCategory, (g) => g.open),
      named: {
        count: named,
        total: blocks,
        ratio: blocks > 0 ? named / blocks : null,
      },
    },
    categories: summary.byCategory.map((g) => ({
      category: g.key,
      ...figures(g),
      codes: summary.byReasonCode
        .filter((c) => c.category === g.key)
        .map((c) => ({
          code: c.key,
          // A task store older than the field sends none.
          resolver: c.resolver ?? null,
          ...figures(c),
        })),
    })),
    trend: summary.trend.map((w) => ({
      weekStart: w.weekStart,
      blocks: sum(w.categories, (c) => c.episodes),
      unnamed: sum(
        w.categories.filter((c) => c.category === UNNAMED_CATEGORY),
        (c) => c.episodes,
      ),
      categories: w.categories,
    })),
    unnamedTexts,
    waitingOnDependency,
    reasonSources: reasonSources(summary.reasonSources),
  };
}
