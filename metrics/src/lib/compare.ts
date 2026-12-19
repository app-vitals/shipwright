/**
 * metrics/src/lib/compare.ts
 * Pure helpers for `compare=previous`: shifting a period to the equal-length
 * one immediately before it, and the change between two figures. No I/O.
 */

/** A change between two figures. `relative` is a percent and is absent when the base is zero. */
export interface Change {
  /** current - previous; null when either side is unknown. */
  absolute: number | null;
  /** (current - previous) / |previous| as a percent, 2 decimals; omitted for a zero base or an unknown side. */
  relative?: number;
}

/** Periods are inclusive LA calendar days (YYYY-MM-DD). */
export interface DayPeriod {
  from: string;
  to: string;
}

const DAY_MS = 86_400_000;

function dayNumber(day: string): number {
  return Math.round(Date.parse(`${day}T00:00:00.000Z`) / DAY_MS);
}

function dayString(n: number): string {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The equal-length period immediately before [from, to] (inclusive days):
 * it ends the day before `from` and spans the same number of days.
 */
export function previousPeriod(from: string, to: string): DayPeriod {
  const start = dayNumber(from);
  const length = dayNumber(to) - start + 1;
  return { from: dayString(start - length), to: dayString(start - 1) };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The change from `previous` to `current`; relative is omitted when the base is zero. */
export function changeOf(
  current: number | null,
  previous: number | null,
): Change {
  if (current === null || previous === null) return { absolute: null };
  const absolute = round2(current - previous);
  if (previous === 0) return { absolute };
  return {
    absolute,
    relative: round2(((current - previous) / Math.abs(previous)) * 100),
  };
}

/** The change per named figure; a figure that is not a number or null on either side is skipped. */
export function compareFigures(
  current: Record<string, unknown>,
  previous: Record<string, unknown>,
  keys: readonly string[],
): Record<string, Change> {
  const out: Record<string, Change> = {};
  for (const key of keys) {
    const cur = current[key];
    const prev = previous[key];
    const isFigure = (v: unknown): v is number | null =>
      v === null || typeof v === "number";
    if (!isFigure(cur) || !isFigure(prev)) continue;
    out[key] = changeOf(cur, prev);
  }
  return out;
}
