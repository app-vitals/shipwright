/**
 * task-store/src/routes/ci-result-reads.ts
 * CI result reads (pipeline-friction 3.2), mounted at /ci-results by app.ts.
 * Auth is applied by the parent app.
 *
 *   GET /ci-results          list results (?repo, ?workflowName, ?phase,
 *                            ?verdict, ?since, ?until, ?limit, ?cursor)
 *   GET /ci-results/summary  per workflow name and phase: failed-first-attempt
 *                            count, flake / real / unknown counts, flake rate,
 *                            its denominator and the unknown share
 *
 * Both are scoped to the caller's account (and an agent's repos). Neither is
 * on the public MCP tool surface (see mcp-server/src/tool-allowlist.ts).
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { resolveAccountScope } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import type {
  CiResultListFilter,
  CiResultPhase,
  CiResultReadServiceLike,
  CiResultScope,
  CiResultVerdict,
  CiSummaryFilter,
} from "../ci-result-read-service.ts";
import {
  DEFAULT_CI_LIST_LIMIT,
  MAX_CI_LIST_LIMIT,
} from "../ci-result-read-service.ts";
import { CI_PHASES } from "../ci-results.ts";
import { BadRequestError } from "../errors.ts";
import {
  CiResultListQuerySchema,
  CiResultListResponseSchema,
  CiResultSummaryQuerySchema,
  CiResultSummaryResponseSchema,
  ErrorSchema,
} from "../openapi-schemas.ts";

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["CI Results"],
  summary: "List CI workflow results",
  description:
    "Returns `{ results, total, limit, nextCursor }`, newest first by `createdAt` (default `limit=50`, at most 200). Filters: `repo`, `workflowName`, `phase` (`pre_merge` | `post_merge`), `verdict` (`flake` | `real` | `unknown`) and a time window on `createdAt` (`since` inclusive, `until` exclusive, ISO timestamps). A bad `phase`, `verdict` or timestamp is a 400. Agent tokens only see their own account's results, in their repos; admin tokens are unrestricted and may narrow with `?accountId=`. Not part of the public MCP tool surface.",
  request: { query: CiResultListQuerySchema },
  responses: {
    200: {
      content: { "application/json": { schema: CiResultListResponseSchema } },
      description: "CI workflow results",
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
  tags: ["CI Results"],
  summary: "CI flake summary by workflow name and phase",
  description:
    "Returns `{ groups }`, one per workflow name and phase, ordered by name then phase. Each group has `failedFirstAttempt` (results whose first attempt failed), `flake`, `real` and `unknown` counts, `flakeRate` = flake / (flake + real) (null when there are none of either), `denominator` = flake + real (the reruns the rate rests on) and `unknownShare` = unknown / failedFirstAttempt (null when none failed). Accepts the list filters except `verdict`. Scoped like the list. Not part of the public MCP tool surface.",
  request: { query: CiResultSummaryQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": { schema: CiResultSummaryResponseSchema },
      },
      description: "CI summary",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request",
    },
  },
});

function callerScope(c: Context<TaskStoreAuthEnv>): CiResultScope {
  return { repos: c.get("repos"), accountId: resolveAccountScope(c) };
}

function summaryFilter(c: Context<TaskStoreAuthEnv>): CiSummaryFilter {
  const phase = c.req.query("phase");
  if (phase && !(CI_PHASES as readonly string[]).includes(phase)) {
    throw new BadRequestError(`phase must be one of ${CI_PHASES.join(", ")}`);
  }
  for (const key of ["since", "until"] as const) {
    const v = c.req.query(key);
    if (v && Number.isNaN(new Date(v).getTime())) {
      throw new BadRequestError(`${key} must be a valid ISO timestamp`);
    }
  }
  return {
    repo: c.req.query("repo") || undefined,
    workflowName: c.req.query("workflowName") || undefined,
    phase: (phase || undefined) as CiResultPhase | undefined,
    since: c.req.query("since") || undefined,
    until: c.req.query("until") || undefined,
  };
}

export function createCiResultReadRoutes(
  service: CiResultReadServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(listRoute, async (c): Promise<any> => {
    const filter: CiResultListFilter = summaryFilter(c);
    const verdict = c.req.query("verdict");
    if (verdict && !["flake", "real", "unknown"].includes(verdict)) {
      throw new BadRequestError("verdict must be one of flake, real, unknown");
    }
    filter.verdict = (verdict || undefined) as CiResultVerdict | undefined;
    const limitRaw = c.req.query("limit");
    filter.limit =
      limitRaw !== undefined
        ? Number.parseInt(limitRaw, 10) || undefined
        : undefined;
    filter.cursor = c.req.query("cursor");
    const result = await service.list(callerScope(c), filter);
    return c.json(
      {
        results: result.results,
        total: result.total,
        limit: Math.min(
          Math.max(filter.limit ?? DEFAULT_CI_LIST_LIMIT, 1),
          MAX_CI_LIST_LIMIT,
        ),
        nextCursor: result.nextCursor,
      },
      200,
    );
  });

  // biome-ignore lint/suspicious/noExplicitAny: service result is JSON-serializable; response shape is validated by the OpenAPI schema
  app.openapi(summaryRoute, async (c): Promise<any> => {
    return c.json(await service.summary(callerScope(c), summaryFilter(c)), 200);
  });

  return app;
}
