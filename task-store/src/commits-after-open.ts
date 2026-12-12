/**
 * task-store/src/commits-after-open.ts
 * Pure derivation of "commits added after the PR was opened" (quality
 * recording, Feature 1). Unknown is never reported as zero.
 */

/**
 * `null` when either count is unknown (null/undefined); otherwise the merge
 * count minus the open count, never below zero.
 */
export function commitsAfterOpen(
  commitsAtOpen: number | null | undefined,
  commitsAtMerge: number | null | undefined,
): number | null {
  if (commitsAtOpen == null || commitsAtMerge == null) return null;
  return Math.max(0, commitsAtMerge - commitsAtOpen);
}

/**
 * Adds the derived `commitsAfterOpen` field to a PR record read. A record that
 * carries neither raw count (a partial row that never selected them) is
 * returned untouched rather than reporting a misleading null.
 */
export function withCommitsAfterOpen<
  T extends {
    commitsAtOpen?: number | null;
    commitsAtMerge?: number | null;
  },
>(pr: T): T & { commitsAfterOpen: number | null } {
  if (!("commitsAtOpen" in pr) && !("commitsAtMerge" in pr)) {
    return pr as T & { commitsAfterOpen: number | null };
  }
  return {
    ...pr,
    commitsAfterOpen: commitsAfterOpen(pr.commitsAtOpen, pr.commitsAtMerge),
  };
}
