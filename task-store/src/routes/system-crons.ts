/**
 * task-store/src/routes/system-crons.ts
 * System-cron definition management and the idempotent fire endpoint
 * (SCR-1.1).
 *
 * Returns an OpenAPIHono sub-app mounted at /system-crons by app.ts. Auth is
 * applied by the parent app. The three GET routes (list, last-trigger,
 * triggers) are readable by agent tokens, scoped to the agent's own account
 * via resolveAccountScope and to its repo scope: a selected-scope definition
 * is narrowed to the token's repos and hidden (list) / 404 (by id) when none
 * remain; repoScope=all definitions stay visible. Every write route (create, patch, enable, disable,
 * fire) is admin-only — system crons are a platform-level scheduler concern,
 * and /fire creates unassigned tasks in arbitrary repos, so agent tokens get
 * 403 on those (mirrors PATCH /sessions/:slug).
 *
 * Account scope (SCPA-1.3): crons are per account. GET /system-crons with
 * ?accountId= (or an agent token, pinned to its own account) returns every
 * built-in resolved for that account plus its custom crons; an admin token
 * without ?accountId= gets the resolved crons of every account holding at
 * least one stored row. Every single-cron route (PATCH, enable, disable,
 * fire, last-trigger, triggers) and POST /system-crons act on exactly one
 * account: the agent token's, else the admin's ?accountId=, else 422 naming
 * accountId (resolveWriteAccountId; never the default account). Generated
 * tasks carry that account.
 *
 * Routes:
 *   GET   /system-crons              list (?enabled, ?accountId) → { systemCrons }
 *   POST  /system-crons              create a definition → 201
 *   PATCH /system-crons/:id          update a definition. Default (platform-owned)
 *                                    ids accept only repoScope/repos/maxOpenTasks;
 *                                    name, schedule, timezone and templates are 422.
 *                                    Invalid field values are 422 too (UI messages).
 *                                    Custom ids also edit name/schedule/templates.
 *                                    timezone is never editable (UTC only).
 *   DELETE /system-crons/:id         delete a custom cron and its trigger history
 *                                    (tasks it filed stay) → 204; built-in → 409
 *   POST  /system-crons/:id/enable   set enabled=true
 *   POST  /system-crons/:id/disable  set enabled=false
 *   GET   /system-crons/:id/last-trigger → { scheduledFor: ISO | null }
 *   GET   /system-crons/:id/triggers?limit=N (default 5, max 50) &cursor= →
 *                                    { triggers: [{ scheduledFor, claimedAt, taskCount }] }
 *                                    newest first
 *   POST  /system-crons/:id/fire     {scheduledFor, repos} → 201 claimed:true
 *                                    (tasks created) | 200 claimed:false
 *                                    (slot already claimed, nothing created)
 */

import { readJson } from "@app-vitals/agent-lib/http";
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { principalFromContext } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import {
  CreateSystemCronBodySchema,
  ErrorSchema,
  FireSystemCronBodySchema,
  FireSystemCronResponseSchema,
  LastTriggerResponseSchema,
  PatchSystemCronBodySchema,
  SystemCronAccountQuerySchema,
  SystemCronDefinitionSchema,
  SystemCronIdParamSchema,
  SystemCronListQuerySchema,
  SystemCronListResponseSchema,
  SystemCronTriggersQuerySchema,
  SystemCronTriggersResponseSchema,
} from "../openapi-schemas.ts";
import {
  assertPatchAllowed,
  type CreateSystemCronInput,
  type SystemCronServiceLike,
  type UpdateSystemCronInput,
  validateTimezone,
} from "../system-cron-service.ts";
import { TASK_TOO_LARGE_RESPONSE_DESCRIPTION } from "../task-size.ts";

const TAGS = ["System Crons"];

const forbidden = {
  content: { "application/json": { schema: ErrorSchema } },
  description: "Forbidden — system-cron write routes are admin-only",
};
const notFound = {
  content: { "application/json": { schema: ErrorSchema } },
  description:
    "Not found — the id is neither a built-in nor one of the account's custom crons (or, for an agent token, the cron has no repo in its scope)",
};
const badRequest = {
  content: { "application/json": { schema: ErrorSchema } },
  description: "Bad request — invalid or missing fields",
};
const unprocessable = {
  content: { "application/json": { schema: ErrorSchema } },
  description:
    "Unprocessable — no account (an admin token without ?accountId=, names `accountId`), a platform-managed field was sent for a built-in (names the field), or timezone was not the literal UTC",
};
const accountRequired = {
  content: { "application/json": { schema: ErrorSchema } },
  description:
    "Unprocessable — an admin token without ?accountId= (names `accountId`; never the default account)",
};
const definitionResponse = {
  content: { "application/json": { schema: SystemCronDefinitionSchema } },
  description: "The system-cron definition",
};

// ─── Route definitions ────────────────────────────────────────────────────────

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: TAGS,
  summary: "List system-cron definitions",
  description:
    "Returns `{ systemCrons }`, ordered by id (then account). With `?accountId=` (an agent token is always pinned to its own account): every built-in cron resolved for that account (`builtIn: true`; name, schedule, timezone and templates from code; disabled with scope `all` until the account enables or scopes it) plus the account's custom crons. An admin token without `?accountId=` gets the same for every account that has at least one stored row. `?enabled=true|false` filters by the resolved enabled state.",
  request: { query: SystemCronListQuerySchema },
  responses: {
    200: {
      content: {
        "application/json": { schema: SystemCronListResponseSchema },
      },
      description: "System-cron definitions",
    },
  },
});

const createDefRoute = createRoute({
  method: "post",
  path: "/",
  tags: TAGS,
  summary: "Create a system-cron definition — admin-only",
  description:
    "Creates a definition in `?accountId=` (required for admin tokens: `422` without it, never the default account). `id` must be a lowercase slug; it is embedded in every generated task id. `name`, `schedule` (a 5-field cron expression the scheduler can evaluate), `titleTemplate` and `descriptionTemplate` are required. Every field-validation failure (bad id, missing field, invalid schedule, bad scope) is a single `422` whose `error` lists every problem in plain sentences the UI shows as-is. `timezone` is optional and accepted only as the literal `UTC` (anything else is `422`); it is always stored as UTC. `repoScope` (default `all`) is `all` or `selected`; `selected` requires a non-empty, de-duplicated `repos` list of org/repo (max 500); `all` ignores `repos`. `maxOpenTasks` (default 3) is a positive integer. An id already in that account, or a built-in id (every account already has each built-in), is `409`; the same custom id may exist in other accounts.",
  request: {
    query: SystemCronAccountQuerySchema,
    body: {
      content: { "application/json": { schema: CreateSystemCronBodySchema } },
      required: true,
    },
  },
  responses: {
    201: { ...definitionResponse, description: "Created definition" },
    400: badRequest,
    403: forbidden,
    422: unprocessable,
    409: {
      content: { "application/json": { schema: ErrorSchema } },
      description:
        "Conflict — a definition with this id already exists, or the id belongs to a built-in cron",
    },
  },
});

const patchRoute = createRoute({
  method: "patch",
  path: "/{id}",
  tags: TAGS,
  summary: "Update a system-cron definition — admin-only",
  description:
    "Updates `repoScope`, `repos` and `maxOpenTasks` on any definition (`repoScope` is `all` or `selected`; `selected` needs a non-empty `repos` of org/repo, de-duplicated and capped; `all` clears `repos`; `maxOpenTasks` is a positive integer, else `422`). Acts on the cron in one account (the agent token's, else `?accountId=`, else `422`); changing a setting of a built-in the account has never touched creates its stored row. Built-in ids are owned by the platform: `name`, `schedule`, `timezone`, `titleTemplate` and `descriptionTemplate` are rejected with `422` naming the field. Definitions created via POST may also update `name`, `schedule`, `titleTemplate` and `descriptionTemplate`; `timezone` is accepted only as `UTC` (else `422`). Omitted fields are untouched. Field-validation failures (blank name or template, invalid schedule, bad scope, bad `maxOpenTasks`) are one `422` listing every problem. Use /enable and /disable to toggle `enabled`.",
  request: {
    params: SystemCronIdParamSchema,
    query: SystemCronAccountQuerySchema,
    body: {
      content: { "application/json": { schema: PatchSystemCronBodySchema } },
      required: true,
    },
  },
  responses: {
    200: definitionResponse,
    400: badRequest,
    403: forbidden,
    404: notFound,
    422: unprocessable,
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/{id}",
  tags: TAGS,
  summary: "Delete a custom system-cron definition — admin-only",
  description:
    "Deletes the custom cron in one account (the agent token's, else `?accountId=`, else `422`) together with its trigger history, in one transaction. Tasks the cron already filed are untouched. Built-in ids are owned by the platform and return `409` without changing anything (disable one instead). An id that is not one of the account's custom crons is `404`. Other accounts' crons with the same id are unaffected.",
  request: {
    params: SystemCronIdParamSchema,
    query: SystemCronAccountQuerySchema,
  },
  responses: {
    204: { description: "Deleted" },
    403: forbidden,
    404: notFound,
    409: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Conflict — the id is a built-in and cannot be deleted",
    },
    422: accountRequired,
  },
});

const enableRoute = createRoute({
  method: "post",
  path: "/{id}/enable",
  tags: TAGS,
  summary: "Enable a system-cron definition — admin-only",
  description:
    "Sets `enabled: true` for the cron in the account (the agent token's, else `?accountId=`, else `422`) and stamps `enabledAt` on a disabled→enabled flip, so /fire accepts it. Enabling a built-in the account has never touched creates its stored row. Idempotent.",
  request: {
    params: SystemCronIdParamSchema,
    query: SystemCronAccountQuerySchema,
  },
  responses: {
    200: definitionResponse,
    403: forbidden,
    404: notFound,
    422: accountRequired,
  },
});

const disableRoute = createRoute({
  method: "post",
  path: "/{id}/disable",
  tags: TAGS,
  summary: "Disable a system-cron definition — admin-only",
  description:
    "Sets `enabled: false` for the cron in the account (the agent token's, else `?accountId=`, else `422`); a disabled cron's /fire is `409`. Disabling a built-in with no stored row creates the row. Idempotent.",
  request: {
    params: SystemCronIdParamSchema,
    query: SystemCronAccountQuerySchema,
  },
  responses: {
    200: definitionResponse,
    403: forbidden,
    404: notFound,
    422: accountRequired,
  },
});

const fireRoute = createRoute({
  method: "post",
  path: "/{id}/fire",
  tags: TAGS,
  summary: "Fire one slot of a system cron, exactly once — admin-only",
  description:
    "Acts on the cron in one account (the agent token's, else `?accountId=`, else `422`). Claims the `(accountId, id, scheduledFor)` slot and, in the same transaction, creates one task per distinct repo that has no open scan task in that account (a task with `source: 'system-cron'`, this cron as `originRef` and status `pending` or `in_progress`; a blocked scan task does not hold the repo and stays as the failure notice until a later scan task for it succeeds, which cancels it, or fails, which replaces it; tasks from other sources do not count): kind `dev`, status `pending`, `hitl: false`, no assignee, `source: 'system-cron'`, id `SC-{id}-{slot}-{owner}-{repo}` where slot is the compact UTC form of scheduledFor (`YYYYMMDDTHHMMSSZ`), and title/description rendered from the cron's templates (for a built-in, always the templates in code) by plain `{repo}` substitution (nothing else is evaluated). `scheduledFor` must carry an explicit timezone and is truncated to whole seconds. `201 { claimed: true, taskIds }` when this call claimed the slot; `200 { claimed: false, taskIds: [] }` when it was already claimed or a concurrent call won the race, or another fire for the same account and cron holds the per-(account, cron) advisory lock (the slot stays unclaimed and is retried next tick) — nothing is created. An empty `repos` list is accepted: the slot is claimed with no tasks (`201`, `taskIds: []`). When every repo already has a pending or in-progress scan task the slot is still claimed (`201`, `taskIds: []`, trigger `taskCount` 0, no webhook). A failed fire rolls back the claim with the tasks, so retrying is always safe. Disabled definition: `409`. A rendered description over the task size limit is a `413`.",
  request: {
    params: SystemCronIdParamSchema,
    query: SystemCronAccountQuerySchema,
    body: {
      content: { "application/json": { schema: FireSystemCronBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: FireSystemCronResponseSchema },
      },
      description: "Slot already claimed — nothing created (claimed: false)",
    },
    201: {
      content: {
        "application/json": { schema: FireSystemCronResponseSchema },
      },
      description: "Slot claimed — tasks created (claimed: true)",
    },
    400: badRequest,
    403: forbidden,
    404: notFound,
    409: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Conflict — the definition is disabled",
    },
    422: accountRequired,
    413: {
      description: TASK_TOO_LARGE_RESPONSE_DESCRIPTION,
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const lastTriggerRoute = createRoute({
  method: "get",
  path: "/{id}/last-trigger",
  tags: TAGS,
  summary: "Most recent claimed slot of a system cron",
  description:
    "Returns `{ scheduledFor }` for the cron in one account (`?accountId=` for an admin token, else `422`): the max claimed `scheduledFor` (whole-second UTC ISO) across that account's triggers for it, or `null` when it has never fired. Read-only; used by the scheduler's catch-up.",
  request: {
    params: SystemCronIdParamSchema,
    query: SystemCronAccountQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: LastTriggerResponseSchema },
      },
      description: "Last claimed slot (or null)",
    },
    404: notFound,
    422: accountRequired,
  },
});

const triggersRoute = createRoute({
  method: "get",
  path: "/{id}/triggers",
  tags: TAGS,
  summary: "Recent claimed slots of a system cron",
  description:
    "Returns `{ triggers, nextCursor }` for the cron in one account (`?accountId=` for an admin token, else `422`): its claimed slots newest first (by `scheduledFor`, `createdAt` desc tie-break), each `{ scheduledFor, claimedAt, taskCount }`. `claimedAt` is when the slot was claimed. `?limit=` is 1-50 (default 5); out-of-range or non-integer values are `400`. Read-only; skipped ticks are not recorded. `nextCursor` is an opaque cursor — pass it back as `?cursor=` for the next page; `null` on the last page; a malformed cursor is a `400`.",
  request: {
    params: SystemCronIdParamSchema,
    query: SystemCronTriggersQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: SystemCronTriggersResponseSchema },
      },
      description: "Recent claimed slots, newest first",
    },
    400: badRequest,
    404: notFound,
    422: accountRequired,
  },
});

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Copies the listed keys that are present in `body`. Types are not checked
 * here — the service validates every field (failures → 422).
 */
function pickKeys<K extends string>(
  body: Record<string, unknown>,
  keys: readonly K[],
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const k of keys) {
    if (body[k] !== undefined) out[k] = body[k] as string;
  }
  return out;
}

/**
 * repoScope/repos/maxOpenTasks pass through untyped; the service validates
 * them (422).
 */
function pickSettings(body: Record<string, unknown>): {
  repoScope?: string;
  repos?: unknown;
  maxOpenTasks?: unknown;
} {
  return {
    ...(body.repoScope !== undefined
      ? { repoScope: body.repoScope as string }
      : {}),
    ...(body.repos !== undefined ? { repos: body.repos } : {}),
    ...(body.maxOpenTasks !== undefined
      ? { maxOpenTasks: body.maxOpenTasks }
      : {}),
  };
}

const PATCHABLE = [
  "name",
  "schedule",
  "timezone",
  "titleTemplate",
  "descriptionTemplate",
] as const;

export function createSystemCronsRoutes(
  service: SystemCronServiceLike,
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // Writes are admin-only and GET routes (list, last-trigger, triggers) are
  // open to agents, narrowed to their repo scope — both enforced by the
  // service. The write gate runs ahead of request validation so a denied
  // caller always sees 403.
  app.use("*", async (c, next) => {
    if (c.req.method !== "GET") service.assertCanWrite(principalFromContext(c));
    return next();
  });

  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(listRoute, async (c): Promise<any> => {
    const enabledRaw = c.req.query("enabled");
    const systemCrons = await service.list(principalFromContext(c), {
      enabled:
        enabledRaw === "true"
          ? true
          : enabledRaw === "false"
            ? false
            : undefined,
    });
    return c.json({ systemCrons }, 200);
  });

  // biome-ignore lint/suspicious/noExplicitAny: see above
  app.openapi(createDefRoute, async (c): Promise<any> => {
    const body = await readJson(c);
    if (body.timezone !== undefined) validateTimezone(body.timezone);
    const def = await service.create(principalFromContext(c), {
      ...(pickKeys(body, ["id", ...PATCHABLE]) as CreateSystemCronInput),
      ...pickSettings(body),
      ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
    });
    return c.json(def, 201);
  });

  // biome-ignore lint/suspicious/noExplicitAny: see above
  app.openapi(patchRoute, async (c): Promise<any> => {
    const body = await readJson(c);
    // The service resolves the account, then enforces the built-in field and
    // timezone rules, so an unresolvable account is a 403/422 first.
    const def = await service.update(
      principalFromContext(c),
      c.req.param("id"),
      {
        ...(pickKeys(body, PATCHABLE) as UpdateSystemCronInput),
        ...pickSettings(body),
      },
    );
    return c.json(def, 200);
  });

  // biome-ignore lint/suspicious/noExplicitAny: see above
  app.openapi(deleteRoute, async (c): Promise<any> => {
    await service.delete(principalFromContext(c), c.req.param("id"));
    return c.body(null, 204);
  });

  // biome-ignore lint/suspicious/noExplicitAny: see above
  app.openapi(enableRoute, async (c): Promise<any> => {
    const def = await service.setEnabled(
      principalFromContext(c),
      c.req.param("id"),
      true,
    );
    return c.json(def, 200);
  });

  // biome-ignore lint/suspicious/noExplicitAny: see above
  app.openapi(disableRoute, async (c): Promise<any> => {
    const def = await service.setEnabled(
      principalFromContext(c),
      c.req.param("id"),
      false,
    );
    return c.json(def, 200);
  });

  // biome-ignore lint/suspicious/noExplicitAny: see above
  app.openapi(fireRoute, async (c): Promise<any> => {
    const body = await readJson(c);
    const result = await service.fire(
      principalFromContext(c),
      c.req.param("id"),
      { scheduledFor: body.scheduledFor, repos: body.repos },
    );
    return c.json(result, result.claimed ? 201 : 200);
  });

  // biome-ignore lint/suspicious/noExplicitAny: see above
  app.openapi(lastTriggerRoute, async (c): Promise<any> => {
    const result = await service.lastTrigger(
      principalFromContext(c),
      c.req.param("id"),
    );
    return c.json(result, 200);
  });

  // biome-ignore lint/suspicious/noExplicitAny: see above
  app.openapi(triggersRoute, async (c): Promise<any> => {
    const { limit, cursor } = c.req.valid("query");
    const result = await service.recentTriggers(
      principalFromContext(c),
      c.req.param("id"),
      limit,
      undefined,
      cursor,
    );
    return c.json({ ...result, nextCursor: result.nextCursor ?? null }, 200);
  });

  return app;
}
