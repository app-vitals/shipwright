/**
 * task-store/src/routes/verification-checks.ts
 * Verification check write/read routes — structured per-check verification
 * outcomes (LVB-5.1: the queryable successor to the printed-only "PRE-SHIP
 * CHECKS" table dev-task.md Step 8 / patch.md emit today).
 *
 * Returns an OpenAPIHono sub-app mounted at /verification-checks by app.ts.
 * Auth is applied by the parent app, so these handlers assume the caller is
 * already authenticated — mirrors POST /prs/:id/findings, which likewise
 * performs no additional agent-token repo-scope check beyond the blanket
 * bearer auth (see routes/prs.ts's file-header comment).
 *
 * A VerificationCheck belongs to exactly one parent (a Task or a PullRequest),
 * so this is a dedicated top-level route rather than nested under /tasks/:id
 * or /prs/:id (which would mean duplicating the same handler in both sibling
 * route files for a shape neither parent owns exclusively) — POST takes
 * taskId/prId in the body, GET takes them as alternative query params.
 *
 * Routes:
 *   GET  /verification-checks/summary  counts by checkName and status over a
 *                              from/to window (registered before any
 *                              parameterised path; off the MCP surface)
 *   POST /verification-checks  record one outcome
 *                              {taskId? | prId?, repo, checkName, status,
 *                               reasonCategory?, learnedFromCategory?,
 *                               durationMs?, at?}
 *   GET  /verification-checks  list outcomes for a task, a PR, or a
 *                              repo+checkName pair (LVB-4.4)
 *                              (?taskId= XOR ?prId= XOR (?repo=+?checkName=),
 *                               ?limit, ?cursor; returns nextCursor;
 *                               ?latest=true keeps only the most recent
 *                               check per checkName)
 *
 * The third mode — ?repo=+?checkName= — answers "the last few outcomes for
 * check X on repo Y, across ALL tasks/PRs" rather than scoping to one parent.
 * It exists for LVB-4.4's skip-locally learning trigger: after N consecutive
 * skipped/timed_out outcomes for the same check+repo, dev-task writes a
 * skip-locally classification back to the project's own docs (LVB-4.2's
 * append mechanism). Detecting that streak requires walking history backward
 * from the most recent outcome, which is why this mode orders `at`
 * DESCENDING — the opposite of the taskId/prId modes' ascending order, which
 * is unchanged for backward compatibility.
 */

import { readJson } from "@app-vitals/agent-lib/http";
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { principalFromContext } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { BadRequestError } from "../errors.ts";
import type {
  VerificationCheckReasonCategory,
  VerificationCheckStatus,
} from "../index.ts";
import {
  CreateVerificationCheckBodySchema,
  ErrorSchema,
  VerificationCheckListQuerySchema,
  VerificationCheckListResponseSchema,
  VerificationCheckSchema,
  VerificationCheckSummaryQuerySchema,
  VerificationCheckSummaryResponseSchema,
} from "../openapi-schemas.ts";
import type {
  VerificationCheckScope,
  VerificationCheckServiceLike,
} from "../verification-check-service.ts";

// ─── Route definitions ────────────────────────────────────────────────────────

const recordRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["Verification Checks"],
  summary: "Record a single per-check verification outcome",
  description:
    "Records one VerificationCheck row against exactly one parent — `taskId` (a task still in progress, before a PR exists) or `prId` (an already-open PR); supplying neither or both is `400`. `status` is `ran_passed | ran_failed | skipped | timed_out`. `reasonCategory` is a closed set of ENVIRONMENTAL causes and is only valid alongside `status: skipped | timed_out` — a `ran_failed` row (the check ran and produced a genuine failure) must never carry one; supplying it anyway is `400`, enforced server-side (not just by convention). `learnedFromCategory` is only valid alongside `reasonCategory: learned_skip`, and must not itself be `learned_skip`. `at` defaults to the current time when omitted. Agent tokens are scoped (SSP-6.10): `repo` must be in the token's repos (else `403`), and the parent task/PR must be in the token's repos and account (else `404`, indistinguishable from missing). The row is stamped with the parent's `accountId`. Admin tokens are unrestricted.",
  request: {
    body: {
      content: {
        "application/json": { schema: CreateVerificationCheckBodySchema },
      },
      required: true,
    },
  },
  responses: {
    201: {
      content: { "application/json": { schema: VerificationCheckSchema } },
      description: "Recorded verification check",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Bad request — missing/invalid fields, taskId/prId neither-or-both, or a status/reasonCategory combination that violates the ran_failed-never-carries-a-reasonCategory rule",
    },
    403: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Forbidden — `repo` is not in the agent token's scope",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found — the referenced task/pr does not exist or is outside the token's repo/account scope",
    },
  },
});

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["Verification Checks"],
  summary:
    "List verification checks for a task, a PR, a repo+checkName pair, or a time window",
  description:
    "Returns `{ checks, total, limit, nextCursor }` for exactly one of four mutually-exclusive modes: `?taskId=`, `?prId=`, `?repo=`+`?checkName=` together, or `?since=` (supplying none, or more than one mode, or only half of the repo+checkName pair, is `400`). The `?taskId=`/`?prId=` modes are ordered by `at` ascending (oldest first, default `limit=50`) and `404` if the referenced task/pr doesn't exist. The `?repo=`+`?checkName=` mode (LVB-4.4) spans every task/PR that recorded that repo+check — there's no single parent to `404` on, so an unmatched pair returns `200` with an empty list — and is ordered by `at` DESCENDING (most recent first) so a caller can walk backward from the latest outcome to detect a consecutive skipped/timed_out streak. The `?since=` mode returns every check whose `at` is at or after that ISO timestamp, across all tasks and PRs, ordered by `at` ascending (oldest first); a malformed `since` is `400`. It lets a reader collect a window's checks in a few pages rather than one read per task. Agent tokens only see rows in their own account; an out-of-scope `?taskId=`/`?prId=` is `404`, and an out-of-scope `?repo=` returns an empty list; `?since=` returns only rows in the token's account and repos. Admin tokens are unrestricted and may narrow with `?accountId=`. `nextCursor` is an opaque cursor — pass it back as `?cursor=` to fetch the next page; it is `null` on the last page. A malformed cursor is a 400. Add `?latest=true` to any mode to reduce the result to the most recent check per `checkName` (max `at`, sorted by `checkName`) — all names are returned in one response, `limit`/`cursor` are ignored and `nextCursor` is `null`; `latest` other than `true`/`false` is `400`.",
  request: {
    query: VerificationCheckListQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: VerificationCheckListResponseSchema },
      },
      description: "Verification check history",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Bad request — none, or more than one, of ?taskId=/?prId=/(?repo=+?checkName=)/?since= supplied, only one half of the ?repo=/?checkName= pair given, or a malformed ?since=",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Not found (?taskId=/?prId= modes only — the referenced task/pr doesn't exist)",
    },
  },
});

const summaryRoute = createRoute({
  method: "get",
  path: "/summary",
  tags: ["Verification Checks"],
  summary: "Count verification checks by check name and status over a range",
  description:
    "Returns `{ from, to, checks: [{ checkName, status, count }] }` for checks whose `at` is in `[from, to)`, from one grouped query. Both `from` and `to` are required ISO timestamps; a malformed value, or `from` not earlier than `to`, is `400`. Rows are sorted by checkName then status; pairs with no checks are omitted. Agent tokens only count rows in their own account and in the token's repos; admin tokens are unrestricted and may narrow with `?accountId=`. Kept off the MCP tool surface.",
  request: { query: VerificationCheckSummaryQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": { schema: VerificationCheckSummaryResponseSchema },
      },
      description: "Verification check counts",
    },
    400: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Bad request — missing, malformed or inverted from/to",
    },
  },
});

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createVerificationChecksRoutes(
  service: VerificationCheckServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // ─── Summary ───────────────────────────────────────────────────────────────
  // Registered first so a future "/:id" route can never shadow it; "/summary"
  // does not collide with the "/" list route.
  // biome-ignore lint/suspicious/noExplicitAny: handler returns plain JSON; matches sibling handlers
  app.openapi(summaryRoute, async (c): Promise<any> => {
    const from = c.req.query("from");
    const to = c.req.query("to");
    if (!from || !to) {
      throw new BadRequestError("from and to are required");
    }
    const result = await service.summary({ from, to }, principalFromContext(c));
    return c.json({ from, to, checks: result.checks }, 200);
  });

  // ─── Record ────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(recordRoute, async (c): Promise<any> => {
    const body = await readJson(c);
    const { taskId, prId, repo, checkName, status, at } = body;

    const check = await service.record(
      {
        taskId: typeof taskId === "string" && taskId ? taskId : undefined,
        prId: typeof prId === "string" && prId ? prId : undefined,
        repo: typeof repo === "string" ? repo : "",
        checkName: typeof checkName === "string" ? checkName : "",
        status: status as VerificationCheckStatus,
        reasonCategory:
          typeof body.reasonCategory === "string"
            ? (body.reasonCategory as VerificationCheckReasonCategory)
            : undefined,
        learnedFromCategory:
          typeof body.learnedFromCategory === "string"
            ? (body.learnedFromCategory as VerificationCheckReasonCategory)
            : undefined,
        durationMs:
          typeof body.durationMs === "number" ? body.durationMs : undefined,
        at: typeof at === "string" && at ? at : undefined,
      },
      principalFromContext(c),
    );

    return c.json(check, 201);
  });

  // ─── List ──────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(listRoute, async (c): Promise<any> => {
    const taskId = c.req.query("taskId");
    const prId = c.req.query("prId");
    const repo = c.req.query("repo");
    const checkName = c.req.query("checkName");
    const since = c.req.query("since");

    const hasTask = Boolean(taskId);
    const hasPr = Boolean(prId);
    const hasSince = Boolean(since);
    const hasRepoCheck = Boolean(repo) && Boolean(checkName);
    const hasPartialRepoCheck =
      (Boolean(repo) || Boolean(checkName)) && !hasRepoCheck;

    if (hasPartialRepoCheck) {
      throw new BadRequestError(
        "?repo= and ?checkName= must both be supplied together",
      );
    }

    const modeCount = [hasTask, hasPr, hasRepoCheck, hasSince].filter(
      Boolean,
    ).length;
    if (modeCount === 0) {
      throw new BadRequestError(
        "exactly one of ?taskId=, ?prId=, (?repo=+?checkName=) or ?since= is required — none was provided",
      );
    }
    if (modeCount > 1) {
      throw new BadRequestError(
        "exactly one of ?taskId=, ?prId=, (?repo=+?checkName=) or ?since= is required — more than one was provided",
      );
    }

    const latestRaw = c.req.query("latest");
    if (
      latestRaw !== undefined &&
      latestRaw !== "true" &&
      latestRaw !== "false"
    ) {
      throw new BadRequestError("latest must be 'true' or 'false'");
    }
    const latest = latestRaw === "true";

    const limitRaw = c.req.query("limit");
    const cursor = c.req.query("cursor");
    const limit =
      limitRaw !== undefined
        ? Number.parseInt(limitRaw, 10) || undefined
        : undefined;

    const scope = principalFromContext(c);
    const result = hasTask
      ? await service.listForTask(
          taskId as string,
          { limit, cursor, latest },
          scope,
        )
      : hasPr
        ? await service.listForPr(
            prId as string,
            { limit, cursor, latest },
            scope,
          )
        : hasSince
          ? await service.listSince(
              since as string,
              { limit, cursor, latest },
              scope,
            )
          : await service.listByRepoAndCheck(
              repo as string,
              checkName as string,
              { limit, cursor, latest },
              scope,
            );

    return c.json(
      {
        checks: result.checks,
        total: result.total,
        limit: limit ?? 50,
        nextCursor: result.nextCursor ?? null,
      },
      200,
    );
  });

  return app;
}
