/**
 * plugins/shipwright/scripts/readiness-unknown.ts
 *
 * The one place the readiness "unknown" rule lives. A check whose source could
 * not be read is `unknown`, not `fail`. It keeps its last known result
 * (`lastResult`, taken from the repo's previous snapshot) for a 7-day grace
 * period measured from `unknownSince`; after that, or when there is no last
 * result, it counts as failing.
 *
 * Shared by the scorer (plugins/shipwright/scripts/agent-readiness-scorer.ts)
 * and the task-store summary service (task-store/src/readiness-summary-service.ts).
 *
 * Pure: no I/O, no clock reads (`now` is passed in), no imports.
 */

/** A check that has been unknown for more than this many days counts as failing. */
export const UNKNOWN_GRACE_DAYS = 7;
export const UNKNOWN_GRACE_MS = UNKNOWN_GRACE_DAYS * 24 * 60 * 60 * 1000;

export type KnownCheckResult = "pass" | "fail" | "n/a";

export interface UnknownAwareCheck {
  result: string;
  /** Last known (non-unknown) result carried from the previous snapshot. */
  lastResult?: string | null;
  /** ISO time the check first became unknown. */
  unknownSince?: string | null;
}

/** True when `unknownSince` is missing/unparseable or more than 7 days before `now`. */
export function isUnknownExpired(
  unknownSince: string | null | undefined,
  now: Date,
): boolean {
  if (!unknownSince) return true;
  const since = new Date(unknownSince).getTime();
  if (!Number.isFinite(since)) return true;
  return now.getTime() - since > UNKNOWN_GRACE_MS;
}

export const isKnown = (r: string | null | undefined): r is KnownCheckResult =>
  r === "pass" || r === "fail" || r === "n/a";

/** The result a check counts as when scoring or summarising. */
export function effectiveResult(
  check: UnknownAwareCheck,
  now: Date,
): KnownCheckResult {
  if (check.result !== "unknown") {
    return isKnown(check.result) ? check.result : "fail";
  }
  if (!isKnown(check.lastResult)) return "fail";
  if (isUnknownExpired(check.unknownSince, now)) return "fail";
  return check.lastResult;
}
