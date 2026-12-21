/**
 * task-store/src/routes/review-findings.ts
 * Paged review-finding list (metrics quality tab 6.3), mounted at
 * /review-findings by app.ts. Auth is applied by the parent app. Read-only;
 * scoped to the caller's account (and repos for agent tokens). Kept off the
 * MCP surface.
 *
 *   GET /          ?repo=&from=&to=&severity=&category=&reviewer=&verification=&limit=&cursor=
 *   GET /summary   ?groupBy=&bucket=&repo=&from=&to=  (grouped counts)
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { principalFromContext, resolveAccountScope } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { BadRequestError } from "../errors.ts";
import {
  ErrorSchema,
  ReviewFindingListQuerySchema,
  ReviewFindingListResponseSchema,
  ReviewFindingSummaryQuerySchema,
  ReviewFindingSummaryResponseSchema,
} from "../openapi-schemas.ts";
import {
  clampReviewFindingLimit,
  type ReviewFindingReadServiceLike,
} from "../review-finding-read-service.ts";
import {
  parseBucket,
  parseGroupBy,
  type ReviewFindingSummaryServiceLike,
} from "../review-finding-summary-service.ts";

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Review Findings"],
  summary: "List review findings, oldest first, for export",
  description:
    "Returns `{ findings, total, limit, nextCursor }` ordered by `createdAt` then `id` ascending (default `limit=100`, at most 500). Follow `nextCursor` (pass it back as `?cursor=`) until it is `null`: a full walk returns every matching finding exactly once, and findings written during the walk appear at the end. Filters: `repo` and a `createdAt` window (`from` inclusive, `to` exclusive, ISO timestamps). Optional group filters, with the same values as the summary's groups and ANDed together: `severity`, `category` (`not recorded` matches a null one), `reviewer` (a finding naming several reviewers matches each; `not recorded` matches an empty list) and `verification` (`posted`, `dropped`, `verified, not posted` or `unverified`). `total` counts matches across all pages. A bad timestamp, `limit` or cursor is a 400. Agent tokens only see their own account's findings, in their repos; admin tokens are unrestricted and may narrow with `?accountId=`. Not part of the public MCP tool surface.",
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

const summaryRoute = createRoute({
  method: "get",
  path: "/summary",
  tags: ["Review Findings"],
  summary: "Grouped counts of review findings",
  description:
    "Returns `{ groupBy, bucket, groups, total }`: counts of review findings grouped by any of `severity`, `category`, `reviewer`, `verification`, `repo` (`groupBy`, comma-separated or repeated) and optionally by `createdAt` `bucket` (`day` or `week`; a week is an ISO week in UTC and is reported as its Monday, `YYYY-MM-DD`). Each group is `{ key, bucket?, count }`. A null `severity` or `category` is the group `not recorded`. `reviewer`: a finding that names several reviewers counts once under each; an empty reviewer list is `not recorded`. `verification` is derived from the recorded `posted` and `verification` fields (it is not the list route's `outcome`), first match wins: `posted` (posted), `dropped` (dropped by the verifier), `verified, not posted` (verified but cut by the confidence floor or cap), `unverified` (the verifier did not run or failed). `total` counts distinct matching findings. Filters: `repo` and a `createdAt` window (`from` inclusive, `to` exclusive, ISO timestamps). An unknown `groupBy` or `bucket`, a bad timestamp, or neither `groupBy` nor `bucket` is a 400. Agent tokens only see their own account's findings, in their repos; admin tokens are unrestricted and may narrow with `?accountId=`. Not part of the public MCP tool surface.",
  request: { query: ReviewFindingSummaryQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": { schema: ReviewFindingSummaryResponseSchema },
      },
      description: "Grouped review finding counts",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
  },
});

export function createReviewFindingsRoutes(
  service: ReviewFindingReadServiceLike,
  summaryService: ReviewFindingSummaryServiceLike,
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
    const result = await service.list(principalFromContext(c), {
      repo: q.repo || undefined,
      from: q.from || undefined,
      to: q.to || undefined,
      severity: q.severity || undefined,
      category: q.category || undefined,
      reviewer: q.reviewer || undefined,
      verification: q.verification || undefined,
      limit,
      cursor: q.cursor,
    });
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
  // biome-ignore lint/suspicious/noExplicitAny: result is JSON-serializable; shape is validated by the OpenAPI schema
  app.openapi(summaryRoute, async (c): Promise<any> => {
    const q = c.req.query();
    const result = await summaryService.summary(
      { repos: c.get("repos"), accountId: resolveAccountScope(c) },
      {
        groupBy: parseGroupBy(c.req.queries("groupBy") ?? []),
        bucket: parseBucket(q.bucket),
        repo: q.repo || undefined,
        from: q.from || undefined,
        to: q.to || undefined,
      },
    );
    return c.json(result, 200);
  });

  return app;
}
