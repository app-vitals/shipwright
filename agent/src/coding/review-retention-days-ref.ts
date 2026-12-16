/**
 * agent/src/coding/review-retention-days-ref.ts
 *
 * A tiny mutable box holding the agent's most recently synced
 * `reviewRetentionDays` policy field: how long review artifact files stay in
 * `state/reviews/` before the retention sweep deletes them. 0 disables the
 * sweep. Pure and zero-I/O; mirrors allow-self-review-ref.ts.
 */

export const DEFAULT_REVIEW_RETENTION_DAYS = 30;

export interface ReviewRetentionDaysRef {
  /** Synced value, or the default (30) until synced or when the bundle omits it. */
  get(): number;
  /** True once set() has been called at least once. */
  hasSynced(): boolean;
  /** Replaces the value; a non-finite, negative or absent value falls back to the default. */
  set(days: number | null | undefined): void;
}

export function createReviewRetentionDaysRef(): ReviewRetentionDaysRef {
  let days = DEFAULT_REVIEW_RETENTION_DAYS;
  let synced = false;
  return {
    get: () => days,
    hasSynced: () => synced,
    set(next) {
      days =
        typeof next === "number" && Number.isFinite(next) && next >= 0
          ? next
          : DEFAULT_REVIEW_RETENTION_DAYS;
      synced = true;
    },
  };
}

export const reviewRetentionDaysRef: ReviewRetentionDaysRef =
  createReviewRetentionDaysRef();
