/**
 * task-store/src/routes/task-summaries.ts
 * Task summaries (metrics-quality-tab 4.1). Read-only; scoped to the caller's
 * account (and repos for agent tokens). Kept off the MCP surface
 * (mcp-server/src/tool-allowlist.ts). A separate prefix, so nothing collides
 * with GET /tasks/:id.
 *
 * Routes (mounted at /task-summaries):
 *   GET /edited-after-planning   ?repo=&planDocumentId=&from=&to=
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { resolveAccountScope } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import type { EditedAfterPlanningServiceLike } from "../edited-after-planning-service.ts";
import { BadRequestError } from "../errors.ts";
import {
  EditedAfterPlanningQuerySchema,
  EditedAfterPlanningResponseSchema,
  ErrorSchema,
} from "../openapi-schemas.ts";

const editedAfterPlanningRoute = createRoute({
  method: "get",
  path: "/edited-after-planning",
  tags: ["Task Summaries"],
  summary: "Count tasks edited after planning",
  description:
    "Returns `{ editedAfterPlanning }`: the number of distinct tasks whose `description` or `model` changed after creation (a TaskEvent on either field; creation writes none), with at least one such edit inside the `from`/`to` window on the edit time (inclusive, ISO). Optionally one `repo` and one `planDocumentId` (only the tasks stamped with that plan document). Agent tokens only see their own account and in-scope repos; admin tokens may narrow with `?accountId=`. `400` on a bad timestamp.",
  request: { query: EditedAfterPlanningQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": { schema: EditedAfterPlanningResponseSchema },
      },
      description: "Edited-after-planning count",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
  },
});

function parseDate(name: string, raw: string | undefined): Date | undefined {
  if (!raw) return undefined;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new BadRequestError(`${name} must be a valid ISO timestamp`);
  }
  return d;
}

export function createTaskSummariesRoutes(
  service: EditedAfterPlanningServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  app.openapi(editedAfterPlanningRoute, async (c) => {
    const q = c.req.query();
    const summary = await service.summary(
      {
        repo: q.repo || undefined,
        planDocumentId: q.planDocumentId || undefined,
        from: parseDate("from", q.from),
        to: parseDate("to", q.to),
      },
      { accountId: resolveAccountScope(c), repos: c.get("repos") },
    );
    return c.json(summary, 200);
  });

  return app;
}
