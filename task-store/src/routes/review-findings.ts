/**
 * task-store/src/routes/review-findings.ts
 * Paged review-finding list (metrics quality tab 6.3), mounted at
 * /review-findings by app.ts. Auth is applied by the parent app. Read-only;
 * scoped to the caller's account (and repos for agent tokens). Kept off the
 * MCP surface (mcp-server/src/tool-allowlist.ts).
 *
 *   GET /  ?repo=&from=&to=&limit=&cursor=
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { resolveAccountScope } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { BadRequestError } from "../errors.ts";
import {
  ErrorSchema,
  ReviewFindingListQuerySchema,
  ReviewFindingListResponseSchema,
} from "../openapi-schemas.ts";
import {
  clampReviewFindingLimit,
  type ReviewFindingReadServiceLike,
} from "../review-finding-read-service.ts";

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Review Findings"],
  summary: "List review findings, oldest first, for export",
  description:
    "Returns `{ findings, total, limit, nextCursor }` ordered by `createdAt` then `id` ascending (default `limit=100`, at most 500). Follow `nextCursor` (pass it back as `?cursor=`) until it is `null`: a full walk returns every matching finding exactly once, and findings written during the walk appear at the end. Filters: `repo` and a `createdAt` window (`from` inclusive, `to` exclusive, ISO timestamps). `total` counts matches across all pages. A bad timestamp, `limit` or cursor is a 400. Agent tokens only see their own account's findings, in their repos; admin tokens are unrestricted and may narrow with `?accountId=`. Not part of the public MCP tool surface.",
  request: { query: ReviewFindingListQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": { schema: ReviewFindingListResponseSchema },
      },
      description: "Review findings",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
  },
});

export function createReviewFindingsRoutes(
  service: ReviewFindingReadServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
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
        from: q.from || undefined,
        to: q.to || undefined,
        limit,
        cursor: q.cursor,
      },
    );
    return c.json(
      {
        findings: result.findings,
        total: result.total,
        limit: clampReviewFindingLimit(limit),
        nextCursor: result.nextCursor,
      },
      200,
    );
  });

  return app;
}
