/**
 * metrics/src/lib/entry-point.ts
 * Where a piece of work started, derived on read from its task. Pure — no I/O.
 *
 * A plan with a spec document came through a PRD (`prd`); a plan alone came
 * from a plan session (`plan-session`). Without a plan the task's origin kind
 * decides: `cron`, `skill`, `human` (a task made by hand, `task`). Anything
 * else, or no origin at all, is `unknown`. Nothing is stored: the value is
 * recomputed from the task each time.
 */

export const ENTRY_POINTS = [
  "prd",
  "plan-session",
  "cron",
  "skill",
  "task",
  "unknown",
] as const;

export type EntryPoint = (typeof ENTRY_POINTS)[number];

/** The task fields the derivation reads. */
export interface EntryPointTask {
  planDocumentId?: string | null;
  specDocumentId?: string | null;
  originKind?: string | null;
}

export function deriveEntryPoint(t: EntryPointTask): EntryPoint {
  if (t.planDocumentId) return t.specDocumentId ? "prd" : "plan-session";
  switch (t.originKind) {
    case "cron":
      return "cron";
    case "skill":
      return "skill";
    case "human":
      return "task";
    default:
      return "unknown";
  }
}

/** A PR's entry point: that of its first task (read order); unknown with none. */
export function firstEntryPoint(tasks: readonly EntryPointTask[]): EntryPoint {
  return tasks.length === 0 ? "unknown" : deriveEntryPoint(tasks[0]);
}
