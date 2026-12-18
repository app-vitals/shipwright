/**
 * task-store/src/routes/review-pass-sibling-usage.ts
 * Paged list of per-reviewer sibling usage across review passes, mounted at
 * /review-passes/sibling-usage by app.ts. Auth is applied by the parent app.
 * Read-only; scoped to the caller's account (and repos for agent tokens).
 * Kept off the MCP surface (mcp-server/src/tool-allowlist.ts).
 *
 *   GET /  ?repo=&since=&until=&limit=&cursor=
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { resolveAccountScope } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import {
  ErrorSchema,
  SiblingUsageListQuerySchema,
  SiblingUsageListResponseSchema,
} from "../openapi-schemas.ts";
import {
  clampSiblingUsageLimit,
  parseSiblingUsageQuery,
  type ReviewPassSiblingUsageReadServiceLike,
} from "../review-pass-sibling-usage-read-service.ts";

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Review Passes"],
  summary: "List per-reviewer sibling usage across review passes",
  description:
    "Returns `{ rows, limit, nextCursor }`, one row per reviewer per review pass (a pass is `prRecordId` + `passKey`), ordered by `createdAt` then `id` ascending (default `limit=500`, at most 1000). Follow `nextCursor` (pass it back as `?cursor=`) until it is `null`. Each row carries the pass's sibling usage (`siblingMode`, `siblingsOffered`, `privateScanStatus`, `privateScanReason`, `privateScanMs`, repeated on each row of the pass) and the siblings that reviewer opened (`siblingsOpened`). The range is `since` (inclusive) to `until` (exclusive) on `createdAt`; `repo` narrows to one repo. No finding or reviewer text is returned. A bad timestamp, `limit` or cursor is a 400. Agent tokens only see their own account's passes, in their repos; admin tokens are unrestricted and may narrow with `?accountId=`. Not part of the public MCP tool surface.",
  request: { query: SiblingUsageListQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": { schema: SiblingUsageListResponseSchema },
      },
      description: "Sibling usage rows",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
  },
});

export function createReviewPassSiblingUsageRoutes(
  service: ReviewPassSiblingUsageReadServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(listRoute, async (c): Promise<any> => {
    const filter = parseSiblingUsageQuery(c.req.query());
    const result = await service.list(
      { repos: c.get("repos"), accountId: resolveAccountScope(c) },
      filter,
    );
    return c.json(
      {
        rows: result.rows,
        limit: clampSiblingUsageLimit(filter.limit),
        nextCursor: result.nextCursor,
      },
      200,
    );
  });

  return app;
}
