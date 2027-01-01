/**
 * task-store/src/routes/blocked-summary.ts
 * Blocked work summary (service-layer-consolidation 19.5), mounted at
 * /blocked-summary by app.ts. Auth is applied by the parent app. Read-only;
 * scoped to the caller's Principal.
 *
 *   GET /  ?repo=&repo=&owner=&session=&limit=&cursor=
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { principalFromContext } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import {
  type BlockedSummaryServiceLike,
  clampBlockedSummaryLimit,
} from "../blocked-summary-service.ts";
import { BadRequestError } from "../errors.ts";
import {
  BlockedSummaryQuerySchema,
  BlockedSummaryResponseSchema,
  ErrorSchema,
} from "../openapi-schemas.ts";

const summaryRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Blocked Summary"],
  summary: "Summarise blocked tasks and PRs by reason code, session and repo",
  description:
    "Returns `{ totals, byReasonCode, bySession, byRepo, waiting, items, limit, nextCursor }`. Each item has a `state`: `blocked` (task status `blocked`, or a PR record flagged blocked), or, for an open task that is not blocked, `waiting_on_dependency` (an unmet dependency, listed in `waitingOn`; also when `hitl`) or `waiting_on_person` (`hitl`). Waiting is not blocked and is not recorded as a block episode. `totals.tasks`, `totals.prs`, `byReasonCode`, `bySession` and `byRepo` cover blocked items only; `totals.waiting` and `waiting` (`byState`, `bySession`, `byRepo`) cover the waiting ones. A merged PR still flagged blocked is counted only in `totals.mergedStillFlagged` and is not listed. The totals and groupings (each `{ key, count, tasks, prs, oldestBlockedAt }`, oldest block first) cover every item in scope: nothing is capped. `items` lists the blocked and waiting tasks and the blocked PRs, oldest block first (items with no block time last), paged by an explicit cursor: follow `nextCursor` (pass it back as `?cursor=`) until it is `null` (default `limit=100`, at most 1000). A blocked PR is blocked on its own (`blockedVia: pr`, block time from its open block episode) or only through a linked blocked task (`blockedVia: task`, the task's reason code and block time); a PR whose blocking task is already listed is counted once, under the task. A PR's session is its linked task's session; items with none group under `(no session)`, and a missing reason code under `(none)`. Filters: `repo` (repeatable: any of the repos, merged and sorted by the service), `owner` (an email address; the session owner, so a PR matches by its linked task's session and a PR with no linked task never does), `session`. An `owner` that matches no principal returns nothing. Agent tokens only see their own account's rows in their repos; admin tokens are unrestricted and may narrow with `?accountId=`. A bad `limit` or cursor is a 400. Read-only.",
  request: { query: BlockedSummaryQuerySchema },
  responses: {
    200: {
      content: { "application/json": { schema: BlockedSummaryResponseSchema } },
      description: "Blocked summary",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
  },
});

export function createBlockedSummaryRoutes(
  service: BlockedSummaryServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // biome-ignore lint/suspicious/noExplicitAny: JSON serialization handles the row types at runtime
  app.openapi(summaryRoute, async (c): Promise<any> => {
    const q = c.req.query();
    let limit: number | undefined;
    if (q.limit !== undefined) {
      limit = Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        throw new BadRequestError("limit must be a positive integer");
      }
    }
    const repos = (c.req.queries("repo") ?? []).filter((r) => r !== "");
    const result = await service.summary(principalFromContext(c), {
      repo: repos.length === 0 ? undefined : repos,
      owner: q.owner || undefined,
      session: q.session || undefined,
      limit,
      cursor: q.cursor,
    });
    return c.json({ ...result, limit: clampBlockedSummaryLimit(limit) }, 200);
  });

  return app;
}
