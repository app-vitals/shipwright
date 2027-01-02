/**
 * task-store/src/routes/block-episodes.ts
 * Block-episode reads (pipeline-friction 3.1). Read-only; scoped to the
 * caller's account (and repos for agent tokens). Kept off the MCP surface.
 *
 * Routes (mounted at /block-episodes):
 *   GET /          ?repo=&reasonCode=&resolver=&category=&subjectKind=&subjectId=&state=open|closed&from=&to=&limit=&cursor=
 *   GET /summary   ?repo=&repo=&category=&subjectKind=&from=&to= (repo repeatable) — grouped by reason code, resolver, ending, category and week
 */

import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { principalFromContext } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import {
  type BlockEpisodeReadServiceLike,
  type BlockSubjectKindName,
  DEFAULT_LIST_LIMIT,
} from "../block-episode-service.ts";
import { BadRequestError } from "../errors.ts";
import {
  BlockEpisodeListQuerySchema,
  BlockEpisodeListResponseSchema,
  BlockEpisodeSummaryQuerySchema,
  BlockSummaryResponseSchema,
  ErrorSchema,
} from "../openapi-schemas.ts";
import {
  isReasonCategory,
  REASON_CATEGORY_NAMES,
  type ReasonCategory,
} from "../reason-code.ts";

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Block Episodes"],
  summary: "List block episodes, newest first",
  description:
    "Returns `{ episodes, total, limit, nextCursor }` ordered by start time descending; pass `nextCursor` back as `?cursor=` for the next page (`null` on the last; a malformed cursor is `400`). Each episode carries `reasonCode`, `resolver` and `category`, read from the stored code and text (a stored `unclassified` is classified again; the row is not changed). Filters: `repo`, `reasonCode`, `resolver`, `category` (all three match the values as read), `subjectKind` (`task` or `pull_request`), `subjectId`, `state` (`open` or `closed`), and a start-time window `from`/`to` (ISO timestamps). An open episode's `durationMs` is its elapsed time to now. Agent tokens only see their own account and in-scope repos; admin tokens may narrow with `?accountId=`. `400` on a bad timestamp, `category`, `state`, `subjectKind`, or `limit`.",
  request: { query: BlockEpisodeListQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": { schema: BlockEpisodeListResponseSchema },
      },
      description: "Block episodes",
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
  tags: ["Block Episodes"],
  summary:
    "Summarise block episodes by reason code, resolver, ending, category and week",
  description:
    "Over episodes started in the `from`/`to` window (optionally narrowed to a `category`, a `subjectKind` (`task` or `pull_request`), and one or more `repo` params; repeat `repo` for several, merged into one set of groups), returns `{ byReasonCode, byResolver, byEndedBy, byCategory, trend, reasonSources }` (`reasonSources` counts how the reasons of the same episodes arrived: `sent`, `parsed`, `missing`, `notRecorded` for those with no recorded source, and `missingByMethod`) (`byEndedBy` keys are the `endedBy` values, plus `open` for episodes not yet ended). Reason code, resolver and category are read as on the list; each `byReasonCode` group carries its `category` and expected `resolver`, and `byCategory` is keyed by category. `trend` has one entry per week (Monday start, `weekStart` as a date in America/Los_Angeles) from `from` (else the earliest matching episode) to `to` (else now, and never past now), quiet weeks included, with episodes started and total time blocked per category in the week each episode started; it is empty with no `from` and no episodes. The trend is held to 1970 onwards and to the latest 520 weeks of the window; the other groups are not cut. Each group has the episode count, distinct group-key count, open count, and total, median and 90th-percentile duration in ms (nearest rank, computed in process). Open episodes count elapsed time to now. `either` and `unknown` resolvers are reported as their own buckets. Same account scoping as the list. `400` on a bad timestamp, `category` or `subjectKind`.",
  request: { query: BlockEpisodeSummaryQuerySchema },
  responses: {
    200: {
      content: { "application/json": { schema: BlockSummaryResponseSchema } },
      description: "Block summary",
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

function parseCategory(raw: string | undefined): ReasonCategory | undefined {
  if (!raw) return undefined;
  if (!isReasonCategory(raw)) {
    throw new BadRequestError(
      `category must be one of: ${REASON_CATEGORY_NAMES.join(", ")}`,
    );
  }
  return raw;
}

function parseSubjectKind(
  raw: string | undefined,
): BlockSubjectKindName | undefined {
  if (!raw) return undefined;
  if (raw !== "task" && raw !== "pull_request") {
    throw new BadRequestError("subjectKind must be 'task' or 'pull_request'");
  }
  return raw;
}

export function createBlockEpisodesRoutes(
  service: BlockEpisodeReadServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // biome-ignore lint/suspicious/noExplicitAny: service rows hold Dates; JSON serialization handles them at runtime
  app.openapi(listRoute, async (c): Promise<any> => {
    const q = c.req.query();
    if (q.state && q.state !== "open" && q.state !== "closed") {
      throw new BadRequestError("state must be 'open' or 'closed'");
    }
    const subjectKind = parseSubjectKind(q.subjectKind);
    let limit: number | undefined;
    if (q.limit !== undefined) {
      limit = Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        throw new BadRequestError("limit must be a positive integer");
      }
    }
    const result = await service.list(
      {
        repo: q.repo || undefined,
        reasonCode: q.reasonCode || undefined,
        resolver: q.resolver || undefined,
        category: parseCategory(q.category),
        subjectKind,
        subjectId: q.subjectId || undefined,
        state: (q.state as "open" | "closed" | undefined) || undefined,
        from: parseDate("from", q.from),
        to: parseDate("to", q.to),
        limit,
        cursor: q.cursor,
      },
      principalFromContext(c),
    );
    return c.json(
      {
        episodes: result.episodes,
        total: result.total,
        limit: Math.min(limit ?? DEFAULT_LIST_LIMIT, 500),
        nextCursor: result.nextCursor,
      },
      200,
    );
  });

  app.openapi(summaryRoute, async (c) => {
    const q = c.req.query();
    const summary = await service.summary(
      {
        repos: (c.req.queries("repo") ?? []).filter((r) => r !== ""),
        from: parseDate("from", q.from),
        to: parseDate("to", q.to),
        category: parseCategory(q.category),
        subjectKind: parseSubjectKind(q.subjectKind),
      },
      principalFromContext(c),
    );
    return c.json(summary, 200);
  });

  return app;
}
