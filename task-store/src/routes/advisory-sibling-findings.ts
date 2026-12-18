/**
 * task-store/src/routes/advisory-sibling-findings.ts
 * Paged list of advisory sibling findings across PRs, mounted at
 * /review-findings/advisory-siblings by app.ts. Auth is applied by the parent
 * app. Read-only; scoped to the caller's account (and repos for agent tokens).
 * Never returns `originalText`. Kept off the MCP surface
 * (mcp-server/src/tool-allowlist.ts).
 *
 *   GET /  ?repo=&since=&siblingRepo=&verification=&limit=&cursor=
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { resolveAccountScope } from "../account-scope.ts";
import {
  type AdvisorySiblingFindingReadServiceLike,
  clampAdvisorySiblingLimit,
  parseAdvisorySiblingQuery,
} from "../advisory-sibling-finding-read-service.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import {
  AdvisorySiblingFindingListQuerySchema,
  AdvisorySiblingFindingListResponseSchema,
  ErrorSchema,
} from "../openapi-schemas.ts";

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Review Findings"],
  summary: "List advisory sibling findings across PRs",
  description:
    "Returns `{ findings, total, limit, nextCursor }` for review findings marked `advisory` (they relied on a sibling repo), ordered by `createdAt` then `id` ascending (default `limit=100`, at most 500). Follow `nextCursor` (pass it back as `?cursor=`) until it is `null`. Filters: `repo`, `since` (ISO timestamp, inclusive), `siblingRepo` (the finding's `siblingsRelied` contains it) and `verification` (`verified`, `dropped` or `unverified`). Each finding carries its pass's sibling usage (`siblingMode`, `siblingsOffered`, `privateScanStatus`, `privateScanReason`, `privateScanMs`), taken from the reviewer outcomes of the same pass; those are null/empty when the pass recorded none. `originalText` is never returned: read it per PR with `GET /prs/:id/review-passes`. A bad timestamp, verification, `limit` or cursor is a 400. Agent tokens only see their own account's findings, in their repos; admin tokens are unrestricted and may narrow with `?accountId=`. Not part of the public MCP tool surface.",
  request: { query: AdvisorySiblingFindingListQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: AdvisorySiblingFindingListResponseSchema,
        },
      },
      description: "Advisory sibling findings",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
  },
});

export function createAdvisorySiblingFindingsRoutes(
  service: AdvisorySiblingFindingReadServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(listRoute, async (c): Promise<any> => {
    const filter = parseAdvisorySiblingQuery(c.req.query());
    const result = await service.list(
      { repos: c.get("repos"), accountId: resolveAccountScope(c) },
      filter,
    );
    return c.json(
      {
        findings: result.findings,
        total: result.total,
        limit: clampAdvisorySiblingLimit(filter.limit),
        nextCursor: result.nextCursor,
      },
      200,
    );
  });

  return app;
}
