/**
 * plugins/shipwright/scripts/error-patrol/cluster.ts
 *
 * Pure helpers for error-fix clustering (error-clustering-2.1). No I/O.
 *
 * Task metadata shape (written via the PATCH metadata merge):
 *   metadata.errorPatrol.memberIssueIds   — issues folded into the task (confirmed); drive dedup
 *   metadata.errorPatrol.relatedIssueIds  — suspected-related issues (hints); never drive dedup
 */

export interface ErrorPatrolMetadata {
  memberIssueIds?: string[];
  relatedIssueIds?: string[];
}

export interface ActiveTask {
  id: string;
  metadata?: { errorPatrol?: ErrorPatrolMetadata } | null;
}

/**
 * True when the Sentry issue already has an active error-fix task: a task id equal
 * to or prefixed `error-{issueId}` (existing rule), or the issue id is in the task's
 * `memberIssueIds`. `relatedIssueIds` is a hint and is deliberately ignored.
 * Callers pass only active (pending / in_progress / blocked) tasks.
 */
export function isIssueActive(
  issueId: string,
  activeTasks: ActiveTask[],
): boolean {
  const base = `error-${issueId}`;
  return activeTasks.some(
    (t) =>
      t.id === base ||
      t.id.startsWith(`${base}-`) ||
      (t.metadata?.errorPatrol?.memberIssueIds ?? []).includes(issueId),
  );
}

/**
 * Turn suspected pairs of issue ids (the agent's judgment) into both-sided
 * `relatedIssueIds` lists, keyed by issue id. Self-pairs are dropped; lists are
 * deduped and sorted. Hints only — nothing here merges tasks.
 */
export function buildRelatedHints(
  pairs: Array<[string, string]>,
): Record<string, string[]> {
  const out = new Map<string, Set<string>>();
  for (const [a, b] of pairs) {
    if (a === b) continue;
    for (const [x, y] of [[a, b], [b, a]] as const) {
      if (!out.has(x)) out.set(x, new Set());
      out.get(x)?.add(y);
    }
  }
  return Object.fromEntries(
    [...out].map(([k, v]) => [k, [...v].sort()]),
  );
}
