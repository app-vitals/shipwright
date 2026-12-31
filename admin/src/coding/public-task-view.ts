/**
 * admin/src/coding/public-task-view.ts
 * What the unauthenticated task board may show of a task. An allow-list, so a
 * new task field stays private until it is added here: no agent or claimer
 * ids, no owner, no blocked-reason text or notes.
 */

import type { BlockedByEntry, TaskItem } from "./admin-ui-work-item-pages.ts";

function toPublicBlocker(entry: BlockedByEntry): BlockedByEntry {
  if (entry.type !== "blocked") return entry;
  return { type: "blocked", reason: null };
}

export function toPublicTask(task: TaskItem): TaskItem {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    session: task.session,
    repo: task.repo,
    pr: task.pr,
    prUrl: task.prUrl,
    kind: task.kind,
    priority: task.priority,
    source: task.source,
    originKind: task.originKind,
    // A human origin names a person; other origins name a document, skill or cron.
    originRef: task.originKind === "human" ? null : task.originRef,
    createdAt: task.createdAt,
    blockedBy: task.blockedBy?.map(toPublicBlocker),
  };
}
