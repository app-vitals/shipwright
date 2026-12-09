/**
 * admin/src/coding/agents-api-coding.ts
 * The coding extension's admin API routes — OpenAPIHono app factory, mounted
 * by codingAdminExtension.apiRoutes after the platform APIs (AEP-3.2: split
 * out of agents-api.ts, which keeps the platform CRUD API).
 *
 * Routes:
 *   GET  /agents/{id}/phase-methodology          — list phase-methodology overrides
 *   PUT  /agents/{id}/phase-methodology/{phase}  — set/clear one phase's override
 *   GET  /agents/all/cron-runs/dev-task-adherence — fleet dev-task adherence (admin)
 *   GET  /agents/{id}/dev-task-adherence         — one agent's dev-task adherence
 *   POST /agents/{id}/work-queue                 — push a work-queue snapshot
 *   GET  /agents/{id}/work-queue                 — latest work-queue snapshot
 *   GET  /session-follows                        — the signed-in user's non-muted followed session slugs
 *
 * Auth and errors match the platform API exactly: the same combined auth
 * middleware (admin key | per-agent bearer | session cookie) and the same
 * OpenAPIHono defaults (createAdminApiHono). In the composed admin the
 * platform API's `/agents/*` middleware has already authenticated the request
 * by the time these routes run, so this app's own auth only runs when it
 * hasn't (e.g. mounted alone) — never twice.
 *
 * codingAdminOpenApi() contributes these routes and their schemas to the
 * generated admin/openapi.json at their historical positions, keeping the
 * document byte-identical to the pre-split one.
 */

import type { AdminOpenApiContribution } from "@app-vitals/agent-admin/admin-extension";
import type { AgentMemberService } from "@app-vitals/agent-admin/agent-members";
import type { AgentTokenService } from "@app-vitals/agent-admin/agent-tokens";
import type { AgentService } from "@app-vitals/agent-admin/agents";
import {
  createAdminApiHono,
  cronRunStatsQuerySchema,
} from "@app-vitals/agent-admin/agents-api";
import {
  type AdminApiKey,
  type AdminAuthEnv,
  createAdminAuthMiddleware,
} from "@app-vitals/agent-admin/api-auth";
import {
  type CallerScopeResolver,
  memberOnlyCallerScopeResolver,
} from "@app-vitals/agent-admin/caller-scope";
import { ForbiddenError, NotFoundError } from "@app-vitals/agent-admin/errors";
import {
  AgentIdParamSchema,
  ErrorSchema,
} from "@app-vitals/agent-admin/openapi-schemas";
import type { ToolsTokenPolicyRule } from "@app-vitals/agent-admin/tools-token-policy";
import type { PoolLike } from "@app-vitals/agent-lib/pool-observability";
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { verify } from "hono/jwt";
import {
  type AgentPhaseMethodologyService,
  normalizeSubagentList,
} from "./agent-phase-methodology.ts";
import type { AgentWorkQueueService } from "./agent-work-queue.ts";
import {
  ADHERENCE_COMMANDS,
  type AdherenceCommand,
  type DevTaskAdherenceService,
} from "./dev-task-adherence.ts";
import {
  AgentPhaseMethodologySchema,
  AgentWorkQueueSnapshotSchema,
  PhaseParamSchema,
  PushWorkQueueSnapshotBodySchema,
  PutAgentPhaseMethodologyBodySchema,
} from "./openapi-schemas-coding.ts";
import {
  nonMutedSessionSlugs,
  type SessionFollowService,
} from "./session-follow-service.ts";

// ─── Tools-token policy ─────────────────────────────────────────────────────────

/**
 * Tools-kind token policy for the coding routes. A tools token runs inside an
 * agent session, so it must not repoint the agent's phases to another subagent
 * type (PUT phase-methodology) or forge the admin queue view (POST work-queue,
 * which only the runtime coding extension posts). Read routes skills use stay
 * allowed, declared explicitly: since agent-admin 1.142.0 an undeclared
 * /agents/** route is denied for tools tokens. Enforced in two places: the
 * extension's toolsTokenPolicy hook (startAdmin's guard) and this app's own
 * auth middleware (createCodingAdminApiApp).
 */
export const CODING_TOOLS_TOKEN_POLICY: readonly ToolsTokenPolicyRule[] = [
  {
    method: "PUT",
    path: "/agents/{id}/phase-methodology/{phase}",
    decision: "deny",
    note: "a tools token could repoint its own phases to another subagent type",
  },
  {
    method: "POST",
    path: "/agents/{id}/work-queue",
    decision: "deny",
    note: "only the runtime coding extension posts the work queue",
  },
  {
    method: "GET",
    path: "/agents/all/cron-runs/dev-task-adherence",
    decision: "deny",
    note: "fleet-wide report is admin-only; no skill or script calls it with a tools token",
  },
  {
    method: "GET",
    path: "/agents/{id}/phase-methodology",
    decision: "allow",
  },
  {
    method: "GET",
    path: "/agents/{id}/work-queue",
    decision: "allow",
    note: "skills read it to investigate crons",
  },
  {
    method: "GET",
    path: "/agents/{id}/dev-task-adherence",
    decision: "allow",
  },
];

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CodingAdminApiDeps {
  agentService: Pick<AgentService, "exists">;
  agentPhaseMethodologyService: Pick<
    AgentPhaseMethodologyService,
    "list" | "upsert"
  >;
  agentWorkQueueService: Pick<AgentWorkQueueService, "push" | "get">;
  /** DTA-1.2 — optional; the adherence routes 404 when absent. */
  devTaskAdherenceService?: Pick<DevTaskAdherenceService, "report">;
  /** SIT-1.1 — optional; GET /session-follows 404s when absent. */
  sessionFollowService?: Pick<SessionFollowService, "listByUser">;
  // Auth — the same deps the platform API's middleware is built from.
  agentTokenService: Pick<AgentTokenService, "validate">;
  agentMemberService: Pick<AgentMemberService, "listByEmail">;
  /** Account-aware caller-scope resolver (SSP-2.1); defaults to AgentMember-only. */
  callerScopeResolver?: CallerScopeResolver;
  sessionSecret: string;
  /** Parsed SHIPWRIGHT_ADMIN_API_KEYS — optional; absent means env key auth is disabled. */
  adminApiKeys?: Map<string, AdminApiKey>;
  /** Optional Sentry client for unhandled errors (see AdminDeps.sentryClient). */
  sentryClient?: ErrorCapturingClient;
  /** Admin's pg pool (see AdminDeps.pool) for pool-timeout capture context. */
  pool?: PoolLike;
}

// ─── Response schema helpers ────────────────────────────────────────────────────

const PhaseMethodologyWrapperSchema = z
  .object({ phaseMethodology: AgentPhaseMethodologySchema })
  .openapi("PhaseMethodologyWrapper");

const PhaseMethodologyListWrapperSchema = z
  .object({ phaseMethodology: z.array(AgentPhaseMethodologySchema) })
  .openapi("PhaseMethodologyListWrapper");

const jsonError = {
  content: { "application/json": { schema: ErrorSchema } },
};

const WorkQueueSnapshotWrapperSchema = z
  .object({ snapshot: AgentWorkQueueSnapshotSchema })
  .openapi("WorkQueueSnapshotWrapper");

// ─── Route definitions ──────────────────────────────────────────────────────────

const listPhaseMethodologyRoute = createRoute({
  method: "get",
  path: "/agents/{id}/phase-methodology",
  summary: "List phase-methodology overrides",
  description:
    "Returns every phase-methodology override configured for the agent — which subagent type handles each pipeline phase (prd, plan-session, review, patch, deploy, dev-task). A phase with no explicit override is simply absent from this list; see GET /agents/:id/config's `phaseMethodology` map for the full six-phase view with defaults filled in.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "List of phase-methodology overrides",
      content: {
        "application/json": { schema: PhaseMethodologyListWrapperSchema },
      },
    },
    404: { description: "Agent not found", ...jsonError },
  },
});

const putPhaseMethodologyRoute = createRoute({
  method: "put",
  path: "/agents/{id}/phase-methodology/{phase}",
  summary: "Set a phase's subagent-type override",
  description:
    "Upserts the `subagentType` override for one pipeline phase. Passing `subagentType: null` clears the override (the phase falls back to its default methodology). For the `review` phase only, `subagentType` may be a comma-separated list of up to 5 subagent types; each entry is `subagent_type` or `subagent_type@model` (model: haiku, sonnet or opus); entries are trimmed, identical duplicates dropped, the same type with different models rejected, and empty entries rejected. Any other phase rejects a multi-value list or an `@model` suffix with a 400. `phase` must be one of prd, plan-session, review, patch, deploy, dev-task.",
  request: {
    params: PhaseParamSchema,
    body: {
      content: {
        "application/json": { schema: PutAgentPhaseMethodologyBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Phase-methodology override upserted",
      content: {
        "application/json": { schema: PhaseMethodologyWrapperSchema },
      },
    },
    400: {
      description:
        "Bad request — invalid phase, or an invalid/disallowed subagentType list",
      ...jsonError,
    },
    404: { description: "Agent not found", ...jsonError },
  },
});

const pushWorkQueueSnapshotRoute = createRoute({
  method: "post",
  path: "/agents/{id}/work-queue",
  summary: "Push a work-queue snapshot",
  description:
    "Upserts the agent's single ranked work-queue snapshot (tasks/PRs across pipeline phases), overwriting any prior snapshot — there is no history.",
  request: {
    params: AgentIdParamSchema,
    body: {
      content: {
        "application/json": { schema: PushWorkQueueSnapshotBodySchema },
      },
    },
  },
  responses: {
    200: {
      description:
        "Snapshot upserted (overwrites any prior snapshot for this agent)",
      content: {
        "application/json": { schema: WorkQueueSnapshotWrapperSchema },
      },
    },
    400: { description: "Bad request", ...jsonError },
  },
});

const getWorkQueueSnapshotRoute = createRoute({
  method: "get",
  path: "/agents/{id}/work-queue",
  summary: "Get the latest work-queue snapshot",
  description:
    "Returns the most recently pushed work-queue snapshot, or 404 if the agent has never pushed one.",
  request: { params: AgentIdParamSchema },
  responses: {
    200: {
      description: "Latest work-queue snapshot",
      content: {
        "application/json": { schema: WorkQueueSnapshotWrapperSchema },
      },
    },
    404: { description: "No snapshot pushed yet", ...jsonError },
  },
});

/** `from`/`to` plus the DTA-9.2 `command` selector (default dev-task). */
const adherenceQuerySchema = cronRunStatsQuerySchema.extend({
  command: z
    .enum(ADHERENCE_COMMANDS as [string, ...string[]])
    .optional()
    .openapi({
      example: "patch",
      description:
        "Command to score by phase: `dev-task` (default; output unchanged), `patch` or `review`. Patch is scored lane-agnostically against its required-steps table; review is scored against review.json (Step 7 dispatch, Step 11b PR-record completion).",
    }),
});

const devTaskAdherenceRoute = createRoute({
  method: "get",
  path: "/agents/all/cron-runs/dev-task-adherence",
  summary: "Get dev-task adherence report",
  description:
    "Admin-only. Per dev-task run, compares skill-usage subagent dispatches against the required-steps table and reports per-step ran/skipped, with per-step adherence rates overall, per variant (contextFingerprint) and per commandVariant (default vs alternate). Rates cover task-bearing runs only (dispatched against a work item); `counts` separates them from silent no-ready-task ticks. A dispatch proves a step started, not that it was done well. Each series also carries `outcomes` (DTA-8.2): PRs, mean patch/review cycles, share of tasks with 0 and 2+ patch cycles, CI first-pass rate and mean ciFixAttempts, computed over tasks whose runs all used one arm; tasks that ran in more than one commandVariant are excluded and reported as `counts.mixedTasks`. Each series also carries `cost` (DTA-9.3): mean cost per run and token totals summed from the run's model breakdown (arm series exclude mixed-arm tasks; overall keeps every run). Each series also carries `effort`: mean turns, mean duration (completedAt - startedAt, ms) and mean first-turn context tokens (baselineContextTokens), each as `{n, missing, mean}` where runs lacking a value (unrecorded turns, unfinished run, resumed run with no baseline) are excluded from the mean and counted in `missing`; merged stalled/resumed runs sum turns and duration, and arm series use the same single-arm filter as `cost`. The response also carries `abVerdict`, next to `byCommandVariant`: a default-vs-alternate verdict per metric (adherence rate, patch cycles, mean turns, mean first-turn context tokens, cost per run) over single-arm tasks. Each metric is `insufficient-data` unless both arms have at least 20 runs (and 20 contributing values for that metric) and, for the relative metrics, the default mean is nonzero (a zero baseline makes the relative change undefined); otherwise it is `regression` (significant and past the bar: adherence down 10 points, or patch cycles/turns/context/cost up 20% relative to default), `improvement` (significant, better direction) or `no-regression-detected-within-MDE`. Every metric reports the minimum detectable effect at 80% power (two-sided alpha 0.05, normal approximation; two-proportion z-test for adherence, Welch z-test on means otherwise) so a small trial cannot read as no difference; the wording never states that quality is unchanged. No LLM judge, no new data sources. With `command=patch`, each series also carries `patchGuardrails` — repeat-patch rate (patched again after a push), CI-green-after-patch rate (a proxy: patched PRs with no CI failure recorded) and mean patch cycles over single-arm PRs — and `counts.mixedPrs` reports PRs that ran in both arms. With `command=review`, each series also carries `reviewGuardrails` over single-arm PRs reviewed at least once — repeat-review rate (reviewCycles > 1), clean-first-pass-approve rate (reviewCycles == 1 and reviewState approved; a proxy, since the PR record keeps no per-review history) and mean review cycles — and `counts.mixedPrs` reports PRs that ran in both arms. Note: repeat-review rate may be confounded by the known false-positive in the unaddressed-findings gate (tracked in DTA-11.1) until that ships — a PR can show as needing re-review because of that gate, not because the review itself was wrong. Optional `from`/`to` ISO datetime params bound startedAt. Optional `command` (`dev-task` default, `patch` or `review`) selects which phase to score: review runs are scored against the review required-steps table (Step 7 reviewer dispatch and Step 11b PR-record completion measured, other steps unmeasured); patch runs are scored against the patch required-steps table (lane-agnostic first cut; fix dispatch and PR-record push proof measured, other steps unmeasured) and grouped by commandVariant, with `command` echoed in the response.",
  request: {
    query: adherenceQuerySchema,
  },
  responses: {
    200: {
      description: "Dev-task adherence report",
      content: {
        "application/json": { schema: z.record(z.string(), z.unknown()) },
      },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden — requires admin scope", ...jsonError },
    404: { description: "Adherence reporting not configured", ...jsonError },
  },
});

const selfDevTaskAdherenceRoute = createRoute({
  method: "get",
  path: "/agents/{id}/dev-task-adherence",
  summary: "Get this agent's dev-task adherence report",
  description:
    "Self-serve variant of the fleet-wide dev-task adherence report, scoped to the agent in the path. Access is gated by the generic agent-route auth (an agent's own bearer token, an admin, or a member session) — no admin scope required. Same report shape and optional `from`/`to`/`command` params as GET /agents/all/cron-runs/dev-task-adherence.",
  request: {
    params: AgentIdParamSchema,
    query: adherenceQuerySchema,
  },
  responses: {
    200: {
      description: "Dev-task adherence report for this agent's runs only",
      content: {
        "application/json": { schema: z.record(z.string(), z.unknown()) },
      },
    },
    401: { description: "Unauthorized", ...jsonError },
    403: { description: "Forbidden", ...jsonError },
    404: { description: "Adherence reporting not configured", ...jsonError },
  },
});

const SessionFollowsResponseSchema = z
  .object({
    sessionSlugs: z
      .array(z.string())
      .describe("Slugs of the sessions the caller follows and has not muted"),
  })
  .openapi("SessionFollowsResponse");

const listSessionFollowsRoute = createRoute({
  method: "get",
  path: "/session-follows",
  summary: "List the caller's followed sessions",
  description:
    "Returns the session slugs of the non-muted SessionFollow rows belonging to the signed-in user. The user is taken from the verified session token (`admin_session` cookie) — never from the request — so a caller can only read their own follows. Bearer credentials (agent tokens, admin API keys) carry no user identity and are rejected with 403.",
  responses: {
    200: {
      description: "Non-muted followed session slugs",
      content: { "application/json": { schema: SessionFollowsResponseSchema } },
    },
    401: { description: "Missing or invalid token", ...jsonError },
    403: {
      description: "Credential is not bound to a user (bearer token)",
      ...jsonError,
    },
    404: { description: "Session follows not configured", ...jsonError },
  },
});

// ─── App factory ──────────────────────────────────────────────────────────────

export function createCodingAdminApiApp(
  deps: CodingAdminApiDeps,
): OpenAPIHono<AdminAuthEnv> {
  const {
    agentService,
    agentPhaseMethodologyService,
    agentWorkQueueService,
    devTaskAdherenceService,
    sessionFollowService,
    agentTokenService,
    agentMemberService,
    sessionSecret,
    adminApiKeys,
    sentryClient,
    pool,
  } = deps;
  const callerScopeResolver =
    deps.callerScopeResolver ??
    memberOnlyCallerScopeResolver(agentMemberService);

  const app = createAdminApiHono(sentryClient, pool);

  const authMiddleware = createAdminAuthMiddleware({
    sessionSecret,
    agentTokenService,
    adminApiKeys,
    agentMemberService,
    callerScopeResolver,
    toolsTokenPolicy: CODING_TOOLS_TOKEN_POLICY,
  });
  // Skips when an earlier middleware in this request (the platform API's
  // `/agents/*` auth, same deps) already authenticated the caller.
  const auth: MiddlewareHandler<AdminAuthEnv> = (c, next) =>
    c.get("caller") !== undefined ? next() : authMiddleware(c, next);

  // Scoped to this app's own paths — a sub-app mounted at "/" shares the root
  // router, so a broader pattern would also run in front of platform routes.
  app.use("/agents/:id/phase-methodology", auth);
  app.use("/agents/:id/phase-methodology/:phase", auth);
  app.use("/agents/all/cron-runs/dev-task-adherence", auth);
  app.use("/agents/:id/dev-task-adherence", auth);
  app.use("/agents/:id/work-queue", auth);

  // /session-follows is user-scoped, not agent-scoped. The shared middleware
  // 403s non-admin session cookies on any non-/agents path, which would lock
  // out ordinary members from their own follows — so a session cookie is
  // verified here directly (same cookie, secret and claims as the shared
  // middleware). Any Authorization header goes through the shared middleware
  // (401 if invalid); a valid bearer has no callerEmail and the handler 403s.
  const userAuth: MiddlewareHandler<AdminAuthEnv> = async (c, next) => {
    if (c.get("caller") !== undefined || c.req.header("Authorization")) {
      return auth(c, next);
    }
    const token = getCookie(c, "admin_session");
    if (!token) return c.json({ error: "Unauthorized" }, 401);
    try {
      const payload = (await verify(token, sessionSecret, "HS256")) as Record<
        string,
        unknown
      >;
      if (
        typeof payload.userId !== "string" ||
        !payload.userId ||
        typeof payload.email !== "string" ||
        !payload.email
      ) {
        return c.json({ error: "Unauthorized" }, 401);
      }
      const email = payload.email.toLowerCase();
      c.set("isAdmin", payload.isAdmin === true);
      c.set("caller", { name: email, scope: "session" });
      c.set("callerEmail", email);
    } catch {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return next();
  };
  app.use("/session-follows", userAuth);

  // ─── Phase Methodology ───────────────────────────────────────────────────────

  // GET /agents/:id/phase-methodology — list phase-methodology overrides
  app.openapi(listPhaseMethodologyRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    if (!(await agentService.exists(agentId))) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    const rows = await agentPhaseMethodologyService.list(agentId);
    return c.json(
      { phaseMethodology: rows.map(serializePhaseMethodology) },
      200,
    );
  });

  // PUT /agents/:id/phase-methodology/:phase — upsert a phase's override
  app.openapi(putPhaseMethodologyRoute, async (c) => {
    const { id: agentId, phase } = c.req.valid("param");
    if (!(await agentService.exists(agentId))) {
      throw new NotFoundError(`agent ${agentId} not found`);
    }
    const body = c.req.valid("json");
    const row = await agentPhaseMethodologyService.upsert(
      agentId,
      phase,
      normalizeSubagentList(phase, body.subagentType),
    );
    return c.json({ phaseMethodology: serializePhaseMethodology(row) }, 200);
  });

  // ─── Dev-task adherence ────────────────────────────────────────────────────

  // GET /agents/all/cron-runs/dev-task-adherence — per-step dev-task adherence
  app.openapi(devTaskAdherenceRoute, async (c) => {
    if (c.get("isAdmin") !== true) {
      throw new ForbiddenError(
        "Only admin bearers and session users can access cross-agent stats",
      );
    }
    if (!devTaskAdherenceService) {
      return c.json({ error: "Adherence reporting not configured" }, 404);
    }
    const { from, to, command } = c.req.valid("query");
    const report = await devTaskAdherenceService.report(
      from,
      to,
      undefined,
      command as AdherenceCommand | undefined,
    );
    return c.json(report, 200);
  });

  // GET /agents/{id}/dev-task-adherence — same report scoped to one agent.
  // No isAdmin check: the generic agent-route auth middleware already rejects
  // a bearer whose agentId doesn't match the path. Registered after the static
  // /agents/all/... route above.
  app.openapi(selfDevTaskAdherenceRoute, async (c) => {
    if (!devTaskAdherenceService) {
      return c.json({ error: "Adherence reporting not configured" }, 404);
    }
    const { id: agentId } = c.req.valid("param");
    const { from, to, command } = c.req.valid("query");
    const report = await devTaskAdherenceService.report(
      from,
      to,
      agentId,
      command as AdherenceCommand | undefined,
    );
    return c.json(report, 200);
  });

  // ─── Work queue snapshot ───────────────────────────────────────────────────

  // POST /agents/:id/work-queue — push a snapshot (upserts the single row for
  // this agent, overwriting any prior snapshot)
  app.openapi(pushWorkQueueSnapshotRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const snapshot = await agentWorkQueueService.push(agentId, {
      computedAt: new Date(body.computedAt),
      items: body.items,
    });
    return c.json({ snapshot: serializeWorkQueueSnapshot(snapshot) }, 200);
  });

  // GET /agents/:id/work-queue — read the latest snapshot, 404 if none yet
  app.openapi(getWorkQueueSnapshotRoute, async (c) => {
    const { id: agentId } = c.req.valid("param");
    const snapshot = await agentWorkQueueService.get(agentId);
    if (!snapshot) {
      throw new NotFoundError(`no work-queue snapshot for agent ${agentId}`);
    }
    return c.json({ snapshot: serializeWorkQueueSnapshot(snapshot) }, 200);
  });

  // ─── Session follows ───────────────────────────────────────────────────────

  // GET /session-follows — the signed-in user's non-muted followed slugs
  app.openapi(listSessionFollowsRoute, async (c) => {
    // Identity comes only from the verified token, never from the request.
    const email = c.get("callerEmail");
    if (!email) {
      throw new ForbiddenError(
        "Session follows are per-user; this credential is not bound to a user",
      );
    }
    if (!sessionFollowService) {
      return c.json({ error: "Session follows not configured" }, 404);
    }
    const rows = await sessionFollowService.listByUser(email);
    return c.json({ sessionSlugs: nonMutedSessionSlugs(rows) }, 200);
  });

  return app;
}

// ─── Serializers ────────────────────────────────────────────────────────────────
//
// Prisma returns Date objects; the Zod response schemas expect ISO strings.

function serializePhaseMethodology(row: {
  updatedAt: Date;
  [k: string]: unknown;
}): z.infer<typeof AgentPhaseMethodologySchema> {
  return {
    ...row,
    updatedAt: row.updatedAt.toISOString(),
  } as z.infer<typeof AgentPhaseMethodologySchema>;
}

function serializeWorkQueueSnapshot(snapshot: {
  id: string;
  agentId: string;
  computedAt: Date;
  items: unknown;
  createdAt: Date;
}): z.infer<typeof AgentWorkQueueSnapshotSchema> {
  return {
    id: snapshot.id,
    agentId: snapshot.agentId,
    computedAt: snapshot.computedAt.toISOString(),
    items: snapshot.items as z.infer<
      typeof AgentWorkQueueSnapshotSchema
    >["items"],
    createdAt: snapshot.createdAt.toISOString(),
  };
}

// ─── OpenAPI contribution ───────────────────────────────────────────────────────

/**
 * The coding routes' fragment of admin/openapi.json, generated from the same
 * route definitions (no services needed). Each path and component is placed
 * where it sat before the split, so the composed document is byte-identical.
 */
export function codingAdminOpenApi(): AdminOpenApiContribution {
  const doc = createCodingAdminApiApp({
    agentService: { exists: async () => false },
    agentPhaseMethodologyService: {
      list: async () => [],
      upsert: async () => {
        throw new Error("spec generation only");
      },
    },
    agentWorkQueueService: {
      push: async () => {
        throw new Error("spec generation only");
      },
      get: async () => null,
    },
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    sessionSecret: "openapi-spec-generation-only",
  }).getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "coding (internal)", version: "0.1.0" },
  });
  return {
    paths: (doc.paths ?? {}) as Record<string, Record<string, unknown>>,
    schemas: (doc.components?.schemas ?? {}) as Record<string, unknown>,
    placeAfter: {
      paths: {
        "/agents/{id}/phase-methodology": "/agents/{id}/plugins",
        "/agents/{id}/phase-methodology/{phase}":
          "/agents/{id}/phase-methodology",
        "/agents/all/cron-runs/dev-task-adherence":
          "/agents/{id}/cron-runs/outcomes",
        "/agents/{id}/dev-task-adherence":
          "/agents/all/cron-runs/dev-task-adherence",
        "/agents/{id}/work-queue": "/agents/{id}/chat-tokens/daily",
        "/session-follows": "/agents/{id}/work-queue",
      },
      schemas: {
        PhaseMethodologyListWrapper: "PatchAgentPluginBody",
        AgentPhaseMethodology: "PhaseMethodologyListWrapper",
        PhaseMethodologyWrapper: "AgentPhaseMethodology",
        PutAgentPhaseMethodologyBody: "PhaseMethodologyWrapper",
        WorkQueueSnapshotWrapper: "ChatTokenModelEntry",
        AgentWorkQueueSnapshot: "WorkQueueSnapshotWrapper",
        RankedWorkItem: "AgentWorkQueueSnapshot",
        PushWorkQueueSnapshotBody: "RankedWorkItem",
        SessionFollowsResponse: "PushWorkQueueSnapshotBody",
      },
    },
  };
}
