/**
 * task-store/src/routes/gate-events.ts
 * Paged gate-event list (adherence-reasons 3.5), mounted at /gate-events by
 * app.ts. Auth is applied by the parent app. Read-only; scoped to the
 * caller's account (and repos for agent tokens). Kept off the MCP surface
 * (mcp-server/src/tool-allowlist.ts).
 *
 *   GET /  ?repo=&since=&limit=&cursor=
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { resolveAccountScope } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { BadRequestError } from "../errors.ts";
import {
  clampGateEventLimit,
  type GateEventReadServiceLike,
} from "../gate-event-read-service.ts";
import {
  ErrorSchema,
  GateEventListQuerySchema,
  GateEventListResponseSchema,
} from "../openapi-schemas.ts";

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Gate Events"],
  summary: "List PR gate events, oldest first",
  description:
    "Returns `{ events, limit, nextCursor }`: the gate events (`field = gate`, `method = recordGate`) recorded on PR records, each with the PR's `repo` and `prNumber`, ordered by `createdAt` then `id` ascending (default `limit=100`, at most 1000). Follow `nextCursor` (pass it back as `?cursor=`) until it is `null`: a full walk returns every matching event exactly once. Filters: `repo` and `since` (inclusive ISO timestamp on `createdAt`). A bad timestamp, `limit` or cursor is a 400. Agent tokens only see their own account's events, in their repos; admin tokens are unrestricted and may narrow with `?accountId=`. Read-only; used by the admin adherence summary to judge each review against the reviewer list in force when it ran. Not part of the public MCP tool surface.",
  request: { query: GateEventListQuerySchema },
  responses: {
    200: {
      content: { "application/json": { schema: GateEventListResponseSchema } },
      description: "Gate events",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
  },
});

export function createGateEventsRoutes(
  service: GateEventReadServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // biome-ignore lint/suspicious/noExplicitAny: service returns Date fields; JSON serialization handles them at runtime
  app.openapi(listRoute, async (c): Promise<any> => {
    const q = c.req.query();
    let limit: number | undefined;
    if (q.limit !== undefined) {
      limit = Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        throw new BadRequestError("limit must be a positive integer");
      }
    }
    const result = await service.list(
      { repos: c.get("repos"), accountId: resolveAccountScope(c) },
      {
        repo: q.repo || undefined,
        since: q.since || undefined,
        limit,
        cursor: q.cursor,
      },
    );
    return c.json(
      {
        events: result.events,
        limit: clampGateEventLimit(limit),
        nextCursor: result.nextCursor,
      },
      200,
    );
  });

  return app;
}
