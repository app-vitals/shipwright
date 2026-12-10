/**
 * agent/src/coding/review-on-request-ref.ts
 *
 * A tiny mutable box holding the agent's most recently synced
 * `reviewOnRequest` policy field, so the review candidate provider can read a
 * live view without closing over a single syncConfig() tick. Pure and
 * zero-I/O. Mirrors allow-self-review-ref.ts, except that it defaults to
 * TRUE (the requested-reviewer bypass stays on) until synced, and when a
 * bundle omits the field.
 */

export interface ReviewOnRequestRef {
  /** Most recently synced value, or `true` if set() was never called. */
  get(): boolean;
  /** True once set() has been called at least once. */
  hasSynced(): boolean;
  /** Replaces the current value; `undefined` (field omitted) means true. */
  set(reviewOnRequest: boolean | undefined): void;
}

/** Creates a new, independent ref defaulting to unsynced/true. */
export function createReviewOnRequestRef(): ReviewOnRequestRef {
  let value = true;
  let synced = false;

  return {
    get(): boolean {
      return value;
    },
    hasSynced(): boolean {
      return synced;
    },
    set(next: boolean | undefined): void {
      value = next ?? true;
      synced = true;
    },
  };
}

/** The process-wide review-on-request ref, written by extension.ts onConfigSync. */
export const reviewOnRequestRef: ReviewOnRequestRef =
  createReviewOnRequestRef();
