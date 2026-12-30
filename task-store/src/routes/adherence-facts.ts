/**
 * task-store/src/routes/adherence-facts.ts
 * Joined adherence facts (service-layer-consolidation 15.1), mounted at
 * /adherence-facts by app.ts. Auth is applied by the parent app. Read-only;
 * scoped to the caller's Principal. Kept off the MCP surface.
 *
 *   GET /  ?since=&taskIds=&prRefs=&limit=&cursor=
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { principalFromContext } from "../account-scope.ts";
import {
  type AdherenceFactReadServiceLike,
  clampAdherenceFactLimit,
} from "../adherence-fact-read-service.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { BadRequestError } from "../errors.ts";
import {
  AdherenceFactsQuerySchema,
  AdherenceFactsResponseSchema,
  ErrorSchema,
} from "../openapi-schemas.ts";

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Adherence Facts"],
  summary: "List the joined facts the adherence report scores runs against",
  description:
    "Returns `{ phase, tasks, prs, limit, nextCursor }`. Each task carries its verification `checks`, and each task and PR record its `gateEvents` and `closingEvents` (`{ runId, statedReasons, stepsRan }` per recorded closing message, including those with no stated line; the message text is never returned), joined server-side, so one walk replaces separate task, PR, check and event reads. Each PR record also carries `lifecycleEvents` (one entry per claim, release, patch and complete write: `{ method, at, claimPhase, commitChanged, ciFailureChanged }`), `resolvedFindings` (patch-source `resolved` findings, time only) and `privateScanStatuses` (distinct non-empty scan statuses of its review passes). A page holds rows of one `phase`: `tasks` pages first, then `prs` pages, each oldest first by `updatedAt` then `id` (default `limit=200`, at most 1000). Follow `nextCursor` (pass it back as `?cursor=`) until it is `null`: a full walk returns every matching row and nothing is dropped; a page may be empty while `nextCursor` is set (the step from tasks to prs). Selection: `since` (inclusive ISO timestamp on `updatedAt`); `taskIds` limits the tasks to those ids and adds the PR records they point at; `prRefs` (`org/repo#N`) adds PR records directly, for review and patch runs that have no task. With neither, every task and PR record updated since `since` is returned. A bad timestamp, `limit`, `prRefs` entry, cursor or more than 500 selectors is a 400. Agent tokens only see their own account's rows, in their repos; admin tokens are unrestricted and may narrow with `?accountId=`. Read-only; used by the admin adherence report. Not part of the public MCP tool surface.",
  request: { query: AdherenceFactsQuerySchema },
  responses: {
    200: {
      content: { "application/json": { schema: AdherenceFactsResponseSchema } },
      description: "Adherence facts",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
  },
});

/** Split a comma-separated query value; absent or blank = undefined. */
function csv(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  return parts.length > 0 ? parts : undefined;
}

export function createAdherenceFactsRoutes(
  service: AdherenceFactReadServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // biome-ignore lint/suspicious/noExplicitAny: JSON serialization handles the row types at runtime
  app.openapi(listRoute, async (c): Promise<any> => {
    const q = c.req.query();
    let limit: number | undefined;
    if (q.limit !== undefined) {
      limit = Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        throw new BadRequestError("limit must be a positive integer");
      }
    }
    const result = await service.list(principalFromContext(c), {
      since: q.since || undefined,
      taskIds: csv(q.taskIds),
      prRefs: csv(q.prRefs),
      limit,
      cursor: q.cursor,
    });
    return c.json({ ...result, limit: clampAdherenceFactLimit(limit) }, 200);
  });

  return app;
}
