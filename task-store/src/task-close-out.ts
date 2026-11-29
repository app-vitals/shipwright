/**
 * task-store/src/task-close-out.ts
 * Shared close-out of an initiative/idea/prd task by a document write.
 *
 * Used by POST /sessions/{slug}/plan (`closes`, links `planDocumentId`) and
 * POST /documents (`originTaskId` on a spec, links `specDocumentId`) so an
 * agent does not need a follow-up PATCH. Runs on the caller's transaction
 * client, so a failed write leaves the task untouched.
 *
 * Never throws for a bad target: a missing task, a task of another account,
 * a `dev` task or a task outside an agent's repo scope is left alone.
 */

import { CLOSED_STATUSES } from "./statuses.ts";
import type { Prisma } from "./index.ts";

/** Task kinds a document write may close (the "intent" tasks, not dev work). */
export const CLOSABLE_KINDS = ["initiative", "idea", "prd"] as const;

export type CloseOutOutcome = "closed" | "linked" | "untouched";

export interface CloseOutInput {
  accountId: string;
  taskId: string;
  /** Which provenance column to link the document id into. */
  link: "planDocumentId" | "specDocumentId";
  documentId: string;
  /** Repo-relative path of the document; becomes the closed task's `source`. */
  documentPath: string;
  /** Agent repo scope; `null` = unrestricted. */
  scopeRepos: string[] | null;
  now: Date;
}

export async function closeOutTask(
  tx: Pick<Prisma.TransactionClient, "task">,
  input: CloseOutInput,
): Promise<CloseOutOutcome> {
  const task = await tx.task.findFirst({
    where: { id: input.taskId, accountId: input.accountId },
    select: { kind: true, status: true, repo: true },
  });
  if (!task) return "untouched";
  if (!(CLOSABLE_KINDS as readonly string[]).includes(task.kind)) {
    return "untouched";
  }
  if (
    input.scopeRepos !== null &&
    task.repo !== null &&
    !input.scopeRepos.includes(task.repo)
  ) {
    return "untouched";
  }
  const closed = (CLOSED_STATUSES as readonly string[]).includes(task.status);
  if (closed) {
    await tx.task.update({
      where: { id: input.taskId },
      data: { [input.link]: input.documentId },
    });
    return "linked";
  }
  await tx.task.update({
    where: { id: input.taskId },
    data: {
      status: "done",
      source: input.documentPath,
      completedAt: input.now.toISOString(),
      [input.link]: input.documentId,
    },
  });
  return "closed";
}
