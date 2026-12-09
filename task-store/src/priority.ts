/**
 * task-store/src/priority.ts
 *
 * Shared task-priority module. `Task.priority` stays a free `String?` column
 * (no DB enum); this module is the single source of truth for the canonical
 * values, normalization of legacy values, and the aging-adjusted rank used
 * for queue ordering.
 */

export const PRIORITIES = ["low", "medium", "high"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const DEFAULT_PRIORITY: Priority = "medium";

/** Days after creation at which a `low` task is treated as `medium`. */
export const DEFAULT_LOW_AGING_DAYS = 7;

const DAY_MS = 86_400_000;

const RANK: Record<Priority, number> = { low: 1, medium: 2, high: 3 };

/** Reads SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS; invalid/negative falls back to the default. */
export function lowAgingDays(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS?.trim();
  if (!raw) return DEFAULT_LOW_AGING_DAYS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_LOW_AGING_DAYS;
}

/**
 * Maps any stored value to a canonical priority. Mirrors the backfill
 * migration: urgent/high/critical -> high, low -> low, everything else
 * (null, '3', normal, medium, unknown) -> medium. Case/whitespace-insensitive.
 */
export function normalizePriority(value: unknown): Priority {
  if (typeof value !== "string") return DEFAULT_PRIORITY;
  switch (value.trim().toLowerCase()) {
    case "urgent":
    case "critical":
    case "high":
      return "high";
    case "low":
      return "low";
    default:
      return DEFAULT_PRIORITY;
  }
}

/**
 * Numeric rank (higher = more urgent) after aging. A `low` task whose age is
 * at least the aging threshold ranks as `medium`; `high` and `medium` never
 * change.
 */
export function effectiveRank(
  priority: unknown,
  createdAt: Date | string | number,
  now: Date | string | number = new Date(),
  agingDays: number = lowAgingDays(),
): number {
  const p = normalizePriority(priority);
  if (p !== "low") return RANK[p];
  const ageMs = new Date(now).getTime() - new Date(createdAt).getTime();
  return ageMs >= agingDays * DAY_MS ? RANK.medium : RANK.low;
}
