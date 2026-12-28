/**
 * task-store/src/scan-task.ts
 *
 * Scan tasks are the tasks a system cron files: source 'system-cron' with the
 * cron id as originRef. A blocked scan task does not hold its repo back; it
 * stays as the failure notice until a later scan task for the same account,
 * cron and repo succeeds (which cancels it) or fails (which replaces it).
 * Tasks from other sources are never counted or cancelled here.
 */

import type { Prisma, Task } from "./index.ts";
import { classifyTaskState } from "./task-state.ts";

/** `source` stamped on every task a system cron creates. */
export const SYSTEM_CRON_TASK_SOURCE = "system-cron";

/** A cancelled notice before and after the write, for the audit trail. */
export interface ReplacedScanNotice {
  before: Task;
  after: Task;
}

/**
 * Cancels the blocked scan tasks that `finished` makes redundant, inside the
 * transaction that changed its status. A success cancels the ones created
 * before it; a failure keeps only the newest-created one. A cancelled scan,
 * an unfinished one and any other task change nothing.
 */
export async function cancelReplacedScanNotices(
  tx: Prisma.TransactionClient,
  finished: Task,
  nowIso: string,
): Promise<ReplacedScanNotice[]> {
  const { accountId, originRef, repo } = finished;
  if (finished.source !== SYSTEM_CRON_TASK_SOURCE || !originRef || !repo) {
    return [];
  }
  const state = classifyTaskState(finished);
  const failed = state === "blocked";
  const succeeded = state === "closed" && finished.status !== "cancelled";
  if (!failed && !succeeded) return [];

  // Serializes scans of one group finishing at once, so the second one reads
  // the first one's committed block and only one notice survives.
  const key = `scan-notice:${accountId}:${originRef}:${repo}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}::text))`;

  const blocked = await tx.task.findMany({
    where: {
      accountId,
      source: SYSTEM_CRON_TASK_SOURCE,
      originRef,
      repo,
      status: "blocked",
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  // Newest first, so everything after the first failure notice is replaced.
  const replaced = failed
    ? blocked.slice(1)
    : blocked.filter((t) => isCreatedBefore(t, finished));
  const successor = failed ? blocked[0] : finished;

  const cancelled: ReplacedScanNotice[] = [];
  for (const before of replaced) {
    const note = `Cancelled: replaced by scan task ${successor?.id}.`;
    const [after] = await tx.task.updateManyAndReturn({
      where: { id: before.id, status: "blocked" },
      data: {
        status: "cancelled",
        cancelledAt: nowIso,
        // blockedReason stays as the history of why it failed.
        blockedReasonCode: null,
        note: before.note ? `${before.note}\n${note}` : note,
      },
    });
    if (after) cancelled.push({ before, after });
  }
  return cancelled;
}

/** The (createdAt, id) order the blocked tasks are read in. */
function isCreatedBefore(a: Task, b: Task): boolean {
  const diff = a.createdAt.getTime() - b.createdAt.getTime();
  return diff < 0 || (diff === 0 && a.id < b.id);
}
