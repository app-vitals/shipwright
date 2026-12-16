/**
 * task-store/src/routes/review-pass-summary.ts
 * Review-pass summary read (metrics-quality-tab 4.3), mounted at
 * /review-passes by app.ts. Auth is applied by the parent app.
 *
 *   GET /review-passes/summary  per reviewer type: passes, returned,
 *                               survived, posted, caughtAlone, alsoRaised
 *
 * Scoped to the caller's account (and an agent's repos). Not on the public MCP
 * tool surface (see mcp-server/src/tool-allowlist.ts).
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { resolveAccountScope } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { BadRequestError } from "../errors.ts";
import {
  ErrorSchema,
  ReviewPassSummaryQuerySchema,
  ReviewPassSummaryResponseSchema,
} from "../openapi-schemas.ts";
import type {
  ReviewPassSummaryFilter,
  ReviewPassSummaryServiceLike,
} from "../review-pass-summary-service.ts";

const summaryRoute = createRoute({
  method: "get",
  path: "/summary",
  tags: ["Review Passes"],
  summary: "Review-pass summary by reviewer type",
  description:
    "Returns `{ reviewers }`, one per reviewer type, ordered by type, in one request. Each has `passes` (review passes the reviewer took part in), `returned` (merged findings naming the reviewer), `survived` (of those, not dropped by verification) and `posted` (of those, posted), counted over passes where the reviewer has an outcome row, `caughtAlone` (merged findings whose reviewer list is exactly this reviewer) and `alsoRaised` (merged findings naming this reviewer and at least one other). A finding raised by two reviewers is `alsoRaised` for both and `caughtAlone` for neither. Finding counts cover every merged finding of the pass, whatever its verification or posted state. A reviewer with no findings appears with zero `caughtAlone` and `alsoRaised`. The range is `since` (inclusive) to `until` (exclusive) on `createdAt`; `repo` narrows to one repo. A bad timestamp is a 400. Agent tokens only see their own account's passes, in their repos; admin tokens are unrestricted and may narrow with `?accountId=`. Not part of the public MCP tool surface.",
  request: { query: ReviewPassSummaryQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": { schema: ReviewPassSummaryResponseSchema },
      },
      description: "Review-pass summary",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
  },
});

function summaryFilter(c: Context<TaskStoreAuthEnv>): ReviewPassSummaryFilter {
  for (const key of ["since", "until"] as const) {
    const v = c.req.query(key);
    if (v && Number.isNaN(new Date(v).getTime())) {
      throw new BadRequestError(`${key} must be a valid ISO timestamp`);
    }
  }
  return {
    ...(c.req.query("repo") ? { repo: c.req.query("repo") } : {}),
    ...(c.req.query("since") ? { since: c.req.query("since") } : {}),
    ...(c.req.query("until") ? { until: c.req.query("until") } : {}),
  };
}

export function createReviewPassSummaryRoutes(
  service: ReviewPassSummaryServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // biome-ignore lint/suspicious/noExplicitAny: service result is JSON-serializable; response shape is validated by the OpenAPI schema
  app.openapi(summaryRoute, async (c): Promise<any> => {
    const scope = {
      repos: c.get("repos"),
      accountId: resolveAccountScope(c),
    };
    return c.json(await service.summary(scope, summaryFilter(c)), 200);
  });

  return app;
}
