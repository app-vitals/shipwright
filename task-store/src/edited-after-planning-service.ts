/**
 * task-store/src/edited-after-planning-service.ts
 *
 * Count of tasks whose description or model changed after creation
 * (metrics-quality-tab 4.1). Read only.
 *
 * Source: the TaskEvent audit trail. TaskService records one event per changed
 * audited field on every update, and none on creation (a create-path diff has
 * no `before`), so any event on `description` or `model` is a post-creation
 * edit. A task counts once however many edits it has.
 *
 * Window: filters on the event's `at` (when the edit happened), not on the
 * task's createdAt, so "edited in this week" is the question answered. `at` is
 * an ISO string written by `Date.toISOString()`, so it compares correctly as a
 * string. Both bounds are inclusive. One query: `Task.count` with an `events:
 * some` filter, which is distinct by construction.
 *
 * `planDocumentId` narrows to the tasks stamped with one plan document (the
 * per-plan share on the back-to-the-plan table); it is a plain equality on
 * Task.planDocumentId and composes with the other filters.
 */

import type { PrismaClient } from "./prisma-client.ts";

type Db = Pick<PrismaClient, "task">;

/** The audited fields whose change marks a task as edited after planning. */
export const EDITED_AFTER_PLANNING_FIELDS = ["description", "model"] as const;

/** Caller scope: `accountId: null` = unrestricted (admin); `repos: null` = every repo. */
export interface EditedAfterPlanningScope {
  accountId: string | null;
  repos: string[] | null;
}

export interface EditedAfterPlanningQuery {
  repo?: string;
  /** Only tasks stamped with this plan document. */
  planDocumentId?: string;
  /** Edit-time window, inclusive on both ends. */
  from?: Date;
  to?: Date;
}

export interface EditedAfterPlanningSummary {
  editedAfterPlanning: number;
}

export interface EditedAfterPlanningServiceLike {
  summary(
    query: EditedAfterPlanningQuery,
    scope: EditedAfterPlanningScope,
  ): Promise<EditedAfterPlanningSummary>;
}

export class EditedAfterPlanningService
  implements EditedAfterPlanningServiceLike
{
  constructor(private readonly prisma: Db) {}

  async summary(
    q: EditedAfterPlanningQuery,
    scope: EditedAfterPlanningScope,
  ): Promise<EditedAfterPlanningSummary> {
    if (scope.repos !== null) {
      if (scope.repos.length === 0) return { editedAfterPlanning: 0 };
      if (q.repo && !scope.repos.includes(q.repo)) {
        return { editedAfterPlanning: 0 };
      }
    }
    const at =
      q.from || q.to
        ? {
            at: {
              ...(q.from ? { gte: q.from.toISOString() } : {}),
              ...(q.to ? { lte: q.to.toISOString() } : {}),
            },
          }
        : {};
    const count = await this.prisma.task.count({
      where: {
        ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
        ...(q.repo
          ? { repo: q.repo }
          : scope.repos !== null
            ? { repo: { in: scope.repos } }
            : {}),
        ...(q.planDocumentId ? { planDocumentId: q.planDocumentId } : {}),
        events: {
          some: { field: { in: [...EDITED_AFTER_PLANNING_FIELDS] }, ...at },
        },
      },
    });
    return { editedAfterPlanning: count };
  }
}
