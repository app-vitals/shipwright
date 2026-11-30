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

/**
 * `relatedIssueIds` to PATCH onto one task: the union of the task's existing
 * `relatedIssueIds` and the new hint ids (e.g. `buildRelatedHints(pairs)[issueId]`).
 * The metadata merge-patch replaces arrays, so writing only the new ids would drop
 * existing hints. The task's own issue id and confirmed `memberIssueIds` are excluded.
 * Deduped and sorted.
 */
export function mergeRelatedIssueIds(
  issueId: string,
  existing: ErrorPatrolMetadata | null | undefined,
  newIds: string[],
): string[] {
  const members = new Set([issueId, ...(existing?.memberIssueIds ?? [])]);
  const related = new Set(
    [...(existing?.relatedIssueIds ?? []), ...newIds].filter(
      (id) => !members.has(id),
    ),
  );
  return [...related].sort();
}

/**
 * Metadata patch for the surviving task of a confirmed cluster. `memberIssueIds` is the
 * union of the survivor's existing members, its own original issue id, and every absorbed
 * member id; confirmed ids are removed from `relatedIssueIds`. Lists are deduped and sorted.
 */
export function buildConfirmMetadata(
  survivorIssueId: string,
  survivor: ErrorPatrolMetadata | null | undefined,
  confirmedIds: string[],
): { memberIssueIds: string[]; relatedIssueIds: string[] } {
  const members = new Set([
    survivorIssueId,
    ...(survivor?.memberIssueIds ?? []),
    ...confirmedIds,
  ]);
  const related = (survivor?.relatedIssueIds ?? []).filter(
    (id) => !members.has(id),
  );
  return {
    memberIssueIds: [...members].sort(),
    relatedIssueIds: [...new Set(related)].sort(),
  };
}

/** Task statuses at which a fix is live and its Sentry issues may be resolved. */
const RESOLVING_STATUSES = new Set(["deployed", "done"]);

/**
 * Sentry issue ids to resolve for one gating task. Empty unless the task status is
 * `deployed` or `done` (never `merged`, `released` or `pr_open`). A survivor resolves
 * every `memberIssueIds` entry; without members it falls back to its own issue id.
 * Deduped and sorted.
 */
export function issuesToResolve(
  ownIssueId: string,
  taskStatus: string,
  metadata: { errorPatrol?: ErrorPatrolMetadata } | null | undefined,
): string[] {
  if (!RESOLVING_STATUSES.has(taskStatus)) return [];
  const members = metadata?.errorPatrol?.memberIssueIds ?? [];
  return [...new Set(members.length > 0 ? members : [ownIssueId])].sort();
}
