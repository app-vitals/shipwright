/**
 * task-store/src/task-state.ts
 *
 * The single definition of a task's derived state. Pure helpers, no I/O:
 *
 *   classifyTaskState(task)           → "ready" | "in_progress" | "blocked" | "closed"
 *   bucketTaskColumn(task, prBlocked) → the admin board column
 *
 * Task reads serve `classifyTaskState` as `state` (see TaskService), session
 * reads serve the rollup (session-rollup.ts), and `GET /tasks?column=` is the
 * SQL form of `bucketTaskColumn` (TaskService.columnWhere; kept in step by
 * tasks.column.integration.test.ts). The admin UI renders these values and
 * derives nothing of its own.
 */

import type { BlockedByEntry } from "./blocked-by.ts";
import { CLOSED_STATUSES } from "./statuses.ts";

const CLOSED_STATUS_SET = new Set<string>(CLOSED_STATUSES);

/** Tabs of the tasks page / session task table. */
export type TaskState = "ready" | "in_progress" | "blocked" | "closed";

export type TaskColumnBucket =
  | "planning"
  | "ideas"
  | "queued"
  | "claimed"
  | "in_progress"
  | "blocked_hitl"
  | "done";

/** The minimal shape the classifiers read; the Prisma Task satisfies it. */
export interface TaskStateLike {
  status: string;
  hitl?: boolean | null;
  claimedBy?: string | null;
  kind?: string | null;
  /** Derived by computeBlockedBy (unmet dependency, hitl, explicit blocked). */
  blockedBy?: readonly BlockedByEntry[] | null;
}

/**
 * closed = terminal status; blocked = status "blocked" or any `blockedBy`
 * entry (unmet dependency or hitl wait) on an open task; in_progress =
 * {in_progress, pr_open, approved} with no blockers; ready = everything else.
 * Blockers are checked before the in-flight statuses so a task that is
 * technically in progress but waiting on a dependency or a human buckets as
 * blocked.
 */
export function classifyTaskState(task: TaskStateLike): TaskState {
  if (CLOSED_STATUS_SET.has(task.status)) return "closed";
  if (task.status === "blocked" || (task.blockedBy?.length ?? 0) > 0) {
    return "blocked";
  }
  if (
    task.status === "in_progress" ||
    task.status === "pr_open" ||
    task.status === "approved"
  ) {
    return "in_progress";
  }
  return "ready";
}

/**
 * Buckets a task into exactly one board column; first match wins:
 * closed → done, kind initiative → planning, kind idea → ideas, any blocker
 * (status blocked, hitl, unmet dependency, joined PR blocked) → blocked_hitl,
 * in-flight statuses → in_progress, claimed pending → claimed, else queued.
 * `prBlocked` is the joined PullRequest.blocked flag (null/undefined when the
 * task has no linked PR).
 */
export function bucketTaskColumn(
  task: TaskStateLike,
  prBlocked?: boolean | null,
): TaskColumnBucket {
  if (CLOSED_STATUS_SET.has(task.status)) return "done";
  if (task.kind === "initiative") return "planning";
  if (task.kind === "idea") return "ideas";
  if (
    task.status === "blocked" ||
    (task.blockedBy?.length ?? 0) > 0 ||
    task.hitl === true ||
    prBlocked === true
  ) {
    return "blocked_hitl";
  }
  if (
    task.status === "in_progress" ||
    task.status === "pr_open" ||
    task.status === "approved"
  ) {
    return "in_progress";
  }
  if (task.status === "pending") {
    return task.claimedBy ? "claimed" : "queued";
  }
  return "queued";
}
