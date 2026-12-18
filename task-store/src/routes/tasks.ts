/**
 * task-store/src/routes/tasks.ts
 * Task CRUD + claim/heartbeat/complete/fail/release routes.
 *
 * Returns an OpenAPIHono sub-app mounted at /tasks by app.ts. Auth is applied
 * by the parent app, so these handlers assume the caller is already
 * authenticated.
 *
 * Agent tokens (agentId set) are scoped to their own tasks:
 *   - reads return only tasks where assignee === agentId
 *   - writes are blocked on tasks owned by other agents (403)
 *   - creates leave assignee as supplied by the caller, defaulting to
 *     null/unassigned (pool task) when omitted — not forced to agentId
 * Admin tokens (agentId null) have no restrictions.
 *
 * Account (tenant) scope (SSP-6.5), layered on top of the agent/repo rules:
 *   - every read and /:id route filters by the caller's account
 *     (resolveAccountScope: agent → its resolved account; admin → all
 *     accounts, or just `?accountId=` when given). Another account's task is
 *     a 404, never a 403, so its existence isn't revealed.
 *   - ready/blocked dependency resolution runs within one account's graph.
 *   - creates stamp accountId from the caller (agent → its account; admin →
 *     `?accountId=`, else the account lookup by the tasks' repos — see
 *     resolveCreateAccountId; unclear is a 422, a failed lookup a 503),
 *     ignoring any body value.
 *   - Task.id is still a GLOBAL primary key (Phase 1 limitation): an agent
 *     token's id collision gets a generic 409 "task id unavailable" that is
 *     identical whether the id is taken in its own account or another.
 *
 * Routes:
 *   GET    /tasks               list (?status, ?state=open|closed, ?session, ?assignee, ?owner, ?ownerId, ?originKind=document|skill|cron|human, ?originRef, ?createdFrom, ?createdTo, ?pr, ?branch, ?hitl=true|false, ?kind=dev|prd|initiative|idea, ?column=planning|ideas|queued|in_progress|blocked, ?fields, ?limit, ?cursor, ?sort, ?ready=true)
 *                              returns { tasks, total, limit, nextCursor, scopeDegraded } — scopeDegraded
 *                              nextCursor is an opaque keyset cursor (createdAt,id) for the next
 *                              page, null on the last page (and always null for ?ready/?state=blocked);
 *                              Unknown query params (including ?offset) are a 400. scopeDegraded
 *                              mirrors the auth middleware's scopeDegraded context var
 *                              (true only when the agent's repo-scope resolver call itself
 *                              failed upstream; see auth.ts)
 *   POST   /tasks               create one (409 if id exists)
 *   POST   /tasks/bulk          insert array atomically in ONE transaction (TSW-1.3) —
 *                              a single task's id collision (409) or webhook delivery
 *                              failure (502) rolls back the ENTIRE batch, not just that
 *                              task. Returns { inserted, updated, skipped } on success;
 *                              skipped is always [] (kept only for response-shape
 *                              backward compatibility — collisions now hard-fail the
 *                              whole call instead of populating it). Capped at
 *                              MAX_BULK_TASKS tasks per call (400 over that), which
 *                              bounds the batch-size-scaled transaction budget.
 *   PATCH  /tasks/by-pr         (MPD-1.2) body { repo, prNumbers[], status: deployed|released, at? } —
 *                              in ONE transaction moves every `merged` task of those PRs to
 *                              the status and stamps deployedAt/releasedAt (= at or now),
 *                              writing TaskEvent rows. Already-at-status tasks are
 *                              `unchanged`, any other status is `skipped`. Returns
 *                              { updated, unchanged, skipped }. Agent tokens: repo must be in
 *                              scope (403); account-scoped. Max MAX_PATCH_BY_PR_NUMBERS prNumbers.
 *   GET    /tasks/:id           fetch one (404 when missing)
 *   PATCH  /tasks/:id           update
 *   DELETE /tasks/:id           delete
 *   POST   /tasks/:id/claim     atomic claim (409 when already claimed)
 *   POST   /tasks/:id/heartbeat touch heartbeatAt
 *   POST   /tasks/:id/complete  status=done
 *   POST   /tasks/:id/fail      status=blocked
 *   POST   /tasks/:id/release   unclaim → pending
 *   POST   /tasks/:id/skip      increment skipCount, auto-block at threshold
 *   POST   /tasks/:id/skip/reset  reset skipCount back to 0
 *   POST   /tasks/:id/unblock   atomic unblock (409 unless status='blocked') —
 *                              clears blockedReason/blockedAt/claimedBy/claimedAt/
 *                              heartbeatAt and resets skipCount/lastSkippedAt
 *   POST   /tasks/:id/closing-message  record a run's closing message {runId, phase?, message, statedReasons?, stepsRan?}
 *                              as a TaskEvent (field "closingMessage"); no other state changes
 *   POST   /tasks/:id/gate      record a required-dispatch gate outcome {phase, outcome, missing[], mode, reason?, runId?, statedReasons?, stepsRan?}
 *                              as a TaskEvent (field "gate"); report mode changes no other state
 *   GET    /tasks/:id/events    fetch a TaskEvent audit trail (?limit, ?cursor; returns nextCursor)
 */

import { readJson } from "@app-vitals/agent-lib/http";
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AccountLookup } from "../account-lookup.ts";
import {
  resolveAccountScope,
  resolveCreateAccountId,
} from "../account-scope.ts";
import {
  adminReposNarrowing,
  NO_ACCESS_ACCOUNT_ID,
  type TaskStoreAuthEnv,
} from "../auth.ts";
import { validateDependencyEntry } from "../dependency.ts";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../errors.ts";
import { gateInputError } from "../gate.ts";
import type { Prisma, TaskKind } from "../index.ts";
import {
  assertProjectedLimit,
  type FieldsProjection,
  type FieldsSpec,
  parseFieldsParam,
  projectRecord,
} from "../lib/fields-projection.ts";
import { rejectUnknownQuery } from "../lib/reject-unknown-query.ts";
import {
  ACCOUNT_CHOICE_RESPONSES,
  BulkInsertBodySchema,
  BulkInsertResponseSchema,
  ClaimBodySchema,
  ClosingMessageBodySchema,
  CreateTaskBodySchema,
  DistinctResponseSchema,
  ErrorSchema,
  FailBodySchema,
  GateBodySchema,
  PatchTasksByPrBodySchema,
  PatchTasksByPrResponseSchema,
  SkipBodySchema,
  TaskEventsQuerySchema,
  TaskEventsResponseSchema,
  TaskIdParamSchema,
  TaskListQuerySchema,
  TaskListResponseSchema,
  TaskSchema,
  UpdatedTaskSchema,
  UnblockBodySchema,
  UpdateTaskBodySchema,
  WriteAccountQuerySchema,
} from "../openapi-schemas.ts";
import {
  isOriginKind,
  ORIGIN_KINDS,
  type OriginKind,
} from "../origin-kinds.ts";
import type { OwnerLookupStatus } from "../owner-sync.ts";
import { normalizePriority, PRIORITIES } from "../priority.ts";
import { CLOSED_STATUSES, OPEN_STATUSES } from "../statuses.ts";
import {
  MAX_BULK_TASKS,
  MAX_PATCH_BY_PR_NUMBERS,
  type TaskColumn,
  type TaskServiceLike,
  UNBLOCK_TARGETS,
  type UnblockTarget,
} from "../task-service.ts";
import {
  causedByPrError,
  isOrgRepo,
  normalizePr,
  normalizeHandoffFields,
  specComplianceResultError,
} from "../validate.ts";
import { moveReasonCode } from "./reason-code-field.ts";

// Fields that gate task claim ownership. Agent tokens must go through the
// dedicated /claim and /release routes to change these — never generic PATCH.
// requireOwnership() grants PATCH access via repo scope alone (not just
// assignee/claimant match), so without this guard a repo-scoped agent token
// could overwrite an actively claimed task's status back to "pending",
// making it immediately re-claimable by a different agent while the
// original session still holds it (TaskService.claim()'s atomic UPDATE now
// also gates on claimedBy IS NULL, but a PATCH bypassing /claim or /release
// could still directly clear claimedBy/status, defeating that protection
// outside the atomic claim path).
const LIFECYCLE_GUARD_KEYS = ["claimedBy", "claimedAt", "heartbeatAt"] as const;

// The full set of valid `TaskStatus` enum values (task-store/prisma/schema.prisma),
// derived from the two existing single-source-of-truth exports rather than a
// hand-written literal list, to avoid drift when new statuses are added.
// GET /tasks?status= must validate against this before reaching
// taskService.list() — an unrecognized value passed straight through to
// Prisma's `where: { status: ... }` throws a PrismaClientValidationError,
// which is not an ApiError and surfaces as a raw 500 (Sentry 7603167547).
const VALID_STATUSES = new Set<string>([...OPEN_STATUSES, ...CLOSED_STATUSES]);

// admin tokens (agentId === null) are unrestricted, mirroring the existing
// admin-bypass convention already used by requireOwnership.
function assertNoLifecycleFieldWrite(
  body: Record<string, unknown>,
  agentId: string | null,
): void {
  if (agentId === null) return;
  for (const key of LIFECYCLE_GUARD_KEYS) {
    if (key in body) {
      throw new BadRequestError(
        `agent tokens cannot set '${key}' via PATCH — use /claim or /release`,
      );
    }
  }
  if (body.status === "pending") {
    throw new BadRequestError(
      "agent tokens cannot set status: 'pending' via PATCH — use /release to unclaim (or /claim to reclaim)",
    );
  }
}

// Fields that were removed from the Task model and must never reach
// prisma.task.update() — Prisma throws an "unknown argument" validation error
// for a column that no longer exists, which the app's onError surfaces as a raw
// 500 instead of a clean response. Strip them from the incoming body so a client
// still sending the old field gets the same silently-ignored outcome that the
// prs.ts PATCH allowlist gives non-writable fields.
//   hitlNotifiedAt — dropped in HSR-1; Task.hitl itself is unchanged and stays writable.
//   requiresHumanApproval — dropped in RHA-1.4; the merge-approval gate that consulted
//   it was removed from the deploy workflow in RHA-1.1.
//   deployingAt — dropped in MPD-3.5 along with the `deploying` status.
const REMOVED_TASK_FIELDS = [
  "hitlNotifiedAt",
  "requiresHumanApproval",
  "deployingAt",
] as const;

function stripRemovedFields(body: Record<string, unknown>): void {
  for (const key of REMOVED_TASK_FIELDS) {
    delete body[key];
  }
  // ACM-8.6: Session is the only owner. Older plugins still send owner,
  // ownerId and ownerType on task writes — accepted, never validated or stored.
  for (const key of ["owner", "ownerId", "ownerType"]) {
    delete body[key];
  }
  moveReasonCode(body);
}

// Every Task scalar column a PATCH body may carry. Any other key (e.g. `notes`
// for the real `note` field) would reach prisma.task.update() and throw a
// PrismaClientValidationError, which is not an ApiError and surfaces as a raw
// 500 plus a Sentry exception (VITALS-OS-5W). Reject it with a 400 instead —
// not aliased or silently stripped, so the caller learns the field is wrong.
// Kept in lockstep with Prisma.TaskScalarFieldEnum by a parity unit test.
export const TASK_PATCH_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "accountId",
  "title",
  "status",
  "source",
  "session",
  "repo",
  "description",
  "acceptanceCriteria",
  "layer",
  "branch",
  "dependencies",
  "pr",
  "hours",
  "startedAt",
  "prCreatedAt",
  "mergedAt",
  "blockedAt",
  "blockedReason",
  "blockedReasonCode",
  "note",
  "type",
  "priority",
  "cancelledAt",
  "completedAt",
  "deployedAt",
  "releasedAt",
  "ciFixAttempts",
  "mergeCommit",
  "prUrl",
  "assignee",
  "issue",
  "model",
  "complexity",
  "hitl",
  "kind",
  "planDocumentId",
  "specDocumentId",
  "originKind",
  "originRef",
  "causedByPr",
  "docsSkipReason",
  "specComplianceResult",
  "ciGateResult",
  "pluginVersion",
  "stampModel",
  "skipCount",
  "lastSkippedAt",
  "lastSkipReason",
  "claimedBy",
  "agentHint",
  "claimedAt",
  "heartbeatAt",
  "simplifyTotal",
  "simplifyDry",
  "simplifyDeadCode",
  "simplifyNaming",
  "simplifyComplexity",
  "simplifyConsistency",
  "coverageDelta",
  "effortLevel",
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheCreationTokens",
  "costUsd",
  "metadata",
  "createdAt",
  "updatedAt",
]);

function assertKnownTaskFields(body: Record<string, unknown>): void {
  const unknown = Object.keys(body).filter((k) => !TASK_PATCH_FIELDS.has(k));
  if (unknown.length > 0) {
    throw new BadRequestError(
      `unknown task field(s): ${unknown.map((k) => `'${k}'`).join(", ")}`,
    );
  }
}

// Non-string Task columns the passthrough body schemas don't type. A mistyped
// value (e.g. `complexity: "S"` for an Int?) would reach prisma.task.create()
// and throw a PrismaClientValidationError -> raw 500 (VITALS-OS-6K). Reject
// with a 400 naming the field instead; no string->int coercion.
const TASK_INT_FIELDS = [
  "ciFixAttempts",
  "complexity",
  "skipCount",
  "simplifyTotal",
  "simplifyDry",
  "simplifyDeadCode",
  "simplifyNaming",
  "simplifyComplexity",
  "simplifyConsistency",
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheCreationTokens",
] as const;
const TASK_FLOAT_FIELDS = ["hours", "coverageDelta", "costUsd"] as const;
const TASK_STRING_ARRAY_FIELDS = [
  "acceptanceCriteria",
  "dependencies",
] as const;

const TASK_PROVENANCE_STRING_FIELDS = [
  "planDocumentId",
  "specDocumentId",
  "originRef",
] as const;

export function assertTaskFieldTypes(body: Record<string, unknown>): void {
  const bad = (field: string, expected: string): never => {
    throw new BadRequestError(`'${field}' must be ${expected}`);
  };
  // TaskStatus is a Prisma enum — an unknown value (e.g. the `deploying` status
  // dropped in MPD-3.5) would otherwise reach Prisma and surface as a raw 500.
  if (
    body.status !== undefined &&
    (typeof body.status !== "string" || !VALID_STATUSES.has(body.status))
  ) {
    throw new BadRequestError(`invalid status: '${String(body.status)}'`);
  }
  for (const f of TASK_INT_FIELDS) {
    const v = body[f];
    if (v != null && !Number.isInteger(v)) bad(f, "an integer or null");
  }
  for (const f of TASK_FLOAT_FIELDS) {
    const v = body[f];
    if (v != null && !(typeof v === "number" && Number.isFinite(v))) {
      bad(f, "a number or null");
    }
  }
  // Strict enum: null/absent stay allowed (create defaults to medium).
  if (
    body.priority != null &&
    !(PRIORITIES as readonly unknown[]).includes(body.priority)
  ) {
    throw new BadRequestError(
      `invalid priority: '${String(body.priority)}' (accepted: ${PRIORITIES.join(", ")})`,
    );
  }
  if (body.hitl != null && typeof body.hitl !== "boolean") {
    bad("hitl", "a boolean or null");
  }
  // PLU-2.5 provenance: plain strings (or null), with originKind constrained
  // to the one registered list the ?originKind= filter also reads.
  for (const f of TASK_PROVENANCE_STRING_FIELDS) {
    const v = body[f];
    if (v != null && typeof v !== "string") bad(f, "a string or null");
  }
  if (body.originKind != null && !isOriginKind(body.originKind)) {
    throw new BadRequestError(
      `invalid originKind: '${String(body.originKind)}' (accepted: ${ORIGIN_KINDS.join(", ")})`,
    );
  }
  // quality-recording 7.1: the defect-source PR, `org/repo#number` (or null).
  if (body.causedByPr != null) {
    const err = causedByPrError(body.causedByPr);
    if (err) throw new BadRequestError(err);
  }
  // dev-task hand-off fields: free strings (or null) plus a validated JSON array.
  for (const f of [
    "docsSkipReason",
    "ciGateResult",
    "pluginVersion",
    "stampModel",
  ] as const) {
    const v = body[f];
    if (v != null && typeof v !== "string") bad(f, "a string or null");
  }
  if (body.specComplianceResult != null) {
    const err = specComplianceResultError(body.specComplianceResult);
    if (err) throw new BadRequestError(err);
  }
  for (const f of TASK_STRING_ARRAY_FIELDS) {
    const v = body[f];
    if (
      v !== undefined &&
      !(Array.isArray(v) && v.every((x) => typeof x === "string"))
    ) {
      bad(f, "an array of strings");
    }
  }
  if (typeof body.id === "string" && body.id.includes("@")) {
    throw new BadRequestError(
      `invalid task id '${body.id}': '@' is reserved for dependency gates`,
    );
  }
  if (Array.isArray(body.dependencies)) {
    for (const entry of body.dependencies as string[]) {
      const err = validateDependencyEntry(entry);
      if (err) throw new BadRequestError(err);
    }
  }
}

// Task.pr is Int? — normalize integer / integer string / github PR URL to the
// number in place; anything else is a 400 rather than a Prisma 500.
function normalizePrField(body: Record<string, unknown>): void {
  if (!("pr" in body)) return;
  const result = normalizePr(body.pr);
  if (!result.ok) throw new BadRequestError(result.error);
  body.pr = result.value;
}

// repos === null means admin token — bypass scope check; still enforce format.
function validateRepo(repo: unknown, repos: string[] | null): void {
  if (repo === undefined || repo === null) return;
  if (typeof repo !== "string" || !isOrgRepo(repo)) {
    throw new BadRequestError(`repo '${repo}' must be in org/repo format`);
  }
  if (repos !== null && !repos.includes(repo)) {
    throw new BadRequestError(`repo '${repo}' is not in this agent's scope`);
  }
}

/**
 * Per-item validation shared by POST /tasks/bulk and POST
 * /sessions/{slug}/plan (PWE-3.1): status/repo presence and format, field
 * types and pr normalization. Mutates each task in place. `repos` is the
 * agent's scope (null = admin, unrestricted). The accountId is stamped
 * separately (stampAccountId) once the valid batch's account is resolved.
 */
export function validateBulkTasks(
  tasks: Record<string, unknown>[],
  repos: string[] | null,
): void {
  for (const task of tasks) {
    stripRemovedFields(task);
    if (typeof task.status !== "string" || !task.status) {
      throw new BadRequestError("status is required");
    }
    if (!VALID_STATUSES.has(task.status)) {
      throw new BadRequestError(`invalid status: ${task.status}`);
    }
    if (!("repo" in task)) {
      throw new BadRequestError(
        "repo key is required (null is valid for unscoped tasks)",
      );
    }
    validateRepo(task.repo, repos);
    normalizePrField(task);
    assertTaskFieldTypes(task);
  }
}

/** Stamp the resolved account on every task of a validated batch. */
export function stampAccountId(
  tasks: Record<string, unknown>[],
  accountId: string,
): void {
  for (const task of tasks) task.accountId = accountId;
}

/** ACM-7.6: post-filter an unpaginated task list to an admin `?repos=` set. */
function narrowToRepos<T extends { repo: string | null }>(
  tasks: T[],
  repos: string[] | undefined,
): T[] {
  if (repos === undefined) return tasks;
  return tasks.filter((t) => t.repo !== null && repos.includes(t.repo));
}

/**
 * The accountId a create should stamp (SSP-6.5, multi-account-3.2). Agent
 * tokens always get their resolved account; an agent whose scope resolution
 * failed (NO_ACCESS_ACCOUNT_ID) can't create at all. Admin tokens use
 * `?accountId=`, else the account lookup by the work's repos
 * (resolveCreateAccountId) — never a body-supplied value.
 */
export async function accountIdForCreate(
  c: Context<TaskStoreAuthEnv>,
  repos: readonly unknown[],
  accountLookup: AccountLookup | undefined,
): Promise<string> {
  if (c.get("accountId") === NO_ACCESS_ACCOUNT_ID) {
    throw new ForbiddenError("account scope unavailable — cannot create tasks");
  }
  return resolveCreateAccountId(c, repos, accountLookup);
}

/** Generic id-collision message for account-scoped callers (SSP-6.5). */
const TASK_ID_UNAVAILABLE = "task id unavailable";

/**
 * Task.id is a global primary key (Phase 1 limitation), so a create can
 * collide with a task in another account. For account-scoped (agent) tokens,
 * any ConflictError is replaced with one fixed body so the response never
 * reveals whether — or in which account — the id exists. Admin tokens keep
 * the detailed message.
 */
async function withGenericIdConflict<T>(
  c: Context<TaskStoreAuthEnv>,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ConflictError && c.get("accountId") !== null) {
      throw new ConflictError(TASK_ID_UNAVAILABLE);
    }
    throw err;
  }
}

/** Fetch a task and enforce account scope + agent ownership. Throws 404 or 403 as appropriate.
 *
 * A task outside `accountId` (non-null = account-scoped caller) is a 404,
 * exactly like a missing id — never a 403 (SSP-6.5).
 *
 * Ownership is granted when any of:
 *   1. agentId is null (admin token — unrestricted)
 *   2. task.assignee === agentId (explicitly assigned)
 *   3. task.claimedBy === agentId (claimed pool task)
 *   4. task.repo is in repos (repo-scoped token with matching repo)
 */
async function requireOwnership(
  taskService: TaskServiceLike,
  id: string,
  agentId: string | null,
  repos: string[],
  accountId: string | null,
) {
  const task = await taskService.get(id, accountId);
  if (!task) throw new NotFoundError("task not found");
  if (agentId !== null) {
    const ownedByAssignee = task.assignee === agentId;
    const ownedByClaim = task.claimedBy === agentId;
    const inRepoScope = task.repo !== null && repos.includes(task.repo);
    if (!ownedByAssignee && !ownedByClaim && !inRepoScope) {
      throw new ForbiddenError("task belongs to a different agent");
    }
  }
  return task;
}

/**
 * `?fields=` catalogue for GET /tasks: every Task column plus the derived
 * `blockedBy` and session-owner fields. Cursor sort fields (createdAt, id) are
 * always selected so keyset pagination works whether or not they are requested.
 */
export const TASK_FIELDS_SPEC: FieldsSpec = {
  stored: [...TASK_PATCH_FIELDS],
  derived: {
    blockedBy: [
      "accountId",
      "status",
      "hitl",
      "blockedReason",
      "dependencies",
      "branch",
    ],
    owner: ["accountId", "session"],
    ownerId: ["accountId", "session"],
    ownerType: ["accountId", "session"],
  },
  always: ["id"],
  sortFields: ["createdAt", "id"],
  maxLimit: 1000,
};

function projectTasks<T extends object>(
  tasks: T[],
  projection: FieldsProjection | undefined,
): T[] {
  return projection
    ? (tasks.map((t) => projectRecord(t, projection)) as T[])
    : tasks;
}

// ─── Route definitions ────────────────────────────────────────────────────────

const listRoute = createRoute({
  method: "get",
  path: "/",
  tags: ["tasks"],
  summary: "List tasks",
  description:
    "Returns `{ tasks, total, limit, nextCursor, scopeDegraded }`. `nextCursor` is an opaque keyset cursor (the last row's createdAt + id) — pass it back as `?cursor=` to fetch the next page with stable ordering (createdAt, id; reversed for `sort=desc`); it is `null` on the last page. Unknown query params (including `?offset`) are a 400, and a malformed cursor is a 400. `?fields=a,b` projects each record to exactly `id` plus the named fields (unknown field: 400; `limit` up to 1000 only with `fields`) — see the `fields` parameter. `?ready=true` / `?state=blocked` responses always have `nextCursor: null`. `?ready=true` (or `?state=ready`) is an unpaginated convenience endpoint that computes over the whole dependency graph and returns only tasks that are `pending`, non-HITL, non-autonomous-plan-session, free of a fresh same-branch in-progress sibling, and fully dependency-satisfied — always oldest-first. `?state=blocked` similarly walks the whole graph to compute each task's `blockedBy` entries. Agent tokens with repo scope see the OR union of tasks assigned to them and unassigned pool tasks in their scoped repos; agent tokens without repo scope see only their own assigned tasks; admin tokens see everything matching the filters. Every result is additionally limited to the caller's account: agent tokens only ever see their own account's tasks (a client-supplied `?accountId=` is ignored), and admin tokens see all accounts unless `?accountId=` narrows them to one. Ready/blocked dependency resolution never crosses accounts — a dependency id that only exists in another account is unresolved.",
  request: {
    query: TaskListQuerySchema,
  },
  responses: {
    200: {
      description: "List of tasks with total count",
      content: { "application/json": { schema: TaskListResponseSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const createTaskRoute = createRoute({
  method: "post",
  path: "/",
  tags: ["tasks"],
  summary: "Create a task",
  description:
    "Creates a single task. `title`, `status`, and `repo` are required — the `repo` key must be present, though `null` is a valid value for tasks not scoped to a specific repository. Agent tokens leave `assignee` as supplied by the caller, defaulting to `null` (unassigned/pool task) when omitted. `accountId` is stamped from the caller, never the body: agent tokens get their own account; admin tokens get `?accountId=`, else the deployment's only account, else the one account the task's repo resolves to (account lookup by repo) — otherwise `422` listing the choices, or `503` when the lookup fails (never the default account). A task may be created blocked (`status: \"blocked\"` plus `blockedReason`) in one call so it is never briefly ready: the server stamps `blockedAt` when none is supplied (a supplied value wins), and `POST /tasks/{id}/unblock` clears both. Returns `201` with the created task, or `409` when the `id` already exists. Task ids are globally unique across accounts, so for agent tokens the `409` body is always the generic `task id unavailable` — identical whether the id is taken in the caller's account or another.",
  request: {
    query: WriteAccountQuerySchema,
    body: {
      content: { "application/json": { schema: CreateTaskBodySchema } },
    },
  },
  responses: {
    ...ACCOUNT_CHOICE_RESPONSES,
    201: {
      description: "Created task",
      content: { "application/json": { schema: TaskSchema } },
    },
    400: {
      description: "Bad request",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description:
        "Forbidden — the agent token's account scope could not be resolved",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description:
        "Conflict — the task id is unavailable (agent tokens always get the generic `task id unavailable` body)",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const bulkRoute = createRoute({
  method: "post",
  path: "/bulk",
  tags: ["tasks"],
  summary: "Bulk insert tasks",
  description: `Inserts the whole array in one transaction (TSW-1.3): a single task's id collision or a webhook delivery failure rolls back the entire batch, not just that task. At most ${MAX_BULK_TASKS} tasks per call — the transaction's budget scales with batch size, and this cap bounds it. Every task's \`accountId\` is stamped from the caller exactly as for \`POST /tasks\` — for an admin token without \`?accountId=\`, every repo in the batch must resolve to the same one account, else \`422\` naming the repos; an agent token's id collision returns the generic \`task id unavailable\` 409 body. Tasks created with \`status: "blocked"\` get \`blockedAt\` stamped by the server when none is supplied (a supplied value wins), same as \`POST /tasks\`.`,
  request: {
    query: WriteAccountQuerySchema,
    body: {
      content: { "application/json": { schema: BulkInsertBodySchema } },
    },
  },
  responses: {
    ...ACCOUNT_CHOICE_RESPONSES,
    200: {
      description: "Bulk insert result",
      content: { "application/json": { schema: BulkInsertResponseSchema } },
    },
    400: {
      description: `Bad request — malformed body, a missing repo key, or more than ${MAX_BULK_TASKS} tasks in one batch`,
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description:
        "Forbidden — the agent token's account scope could not be resolved",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description:
        "Conflict — a task id in the batch is unavailable; the entire batch was rolled back",
      content: { "application/json": { schema: ErrorSchema } },
    },
    502: {
      description: "Webhook delivery failed; the entire batch was rolled back",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const patchByPrRoute = createRoute({
  method: "patch",
  path: "/by-pr",
  tags: ["tasks"],
  summary: "Mark merged tasks deployed or released by PR number",
  description: `For automation that knows PRs, not task ids (MPD-1.2). In ONE transaction, every task of \`repo\` whose \`pr\` is in \`prNumbers\` and whose status is \`merged\` is moved to \`status\` (\`deployed\` | \`released\`) and its \`deployedAt\`/\`releasedAt\` is stamped with \`at\` (default now), with TaskEvent rows — a bundle of tasks on one PR is all-or-nothing. Tasks already at the target status are reported \`unchanged\` (idempotent); tasks in any other status are \`skipped\` with their status and never modified. At most ${MAX_PATCH_BY_PR_NUMBERS} PR numbers per call. Equivalent manual flow: \`GET /tasks?pr=&repo=\` then \`PATCH /tasks/:id\`.`,
  request: {
    body: {
      content: { "application/json": { schema: PatchTasksByPrBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Per-task outcome",
      content: {
        "application/json": { schema: PatchTasksByPrResponseSchema },
      },
    },
    400: {
      description: `Bad request — empty or more than ${MAX_PATCH_BY_PR_NUMBERS} prNumbers, non-positive-integer PR number, status not deployed|released, malformed repo or at`,
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description:
        "Forbidden — repo is outside the agent token's repo scope, or its account scope could not be resolved",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description:
        "Conflict — a task changed status concurrently; the whole call was rolled back, retry",
      content: { "application/json": { schema: ErrorSchema } },
    },
    502: {
      description: "Webhook delivery failed; the whole call was rolled back",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const distinctRoute = createRoute({
  method: "get",
  path: "/distinct",
  tags: ["tasks"],
  summary: "Get distinct session and repo values",
  description:
    "Returns distinct `sessions`, `repos` (`org/repo` strings), and `orgs` (the `org` prefix of each `repo`) across the caller's visible task set — useful for populating filter dropdowns in a UI.",
  responses: {
    200: {
      description: "Distinct values",
      content: { "application/json": { schema: DistinctResponseSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const getOneRoute = createRoute({
  method: "get",
  path: "/:id",
  tags: ["tasks"],
  summary: "Get a task by ID",
  description:
    "Fetches a single task by its ID. Returns `404` if the task doesn't exist or belongs to another account (never `403`, so existence isn't revealed); `403` if it's in the caller's account but outside the agent token's ownership/repo scope.",
  request: {
    params: TaskIdParamSchema,
  },
  responses: {
    200: {
      description: "Task",
      content: { "application/json": { schema: TaskSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const updateRoute = createRoute({
  method: "patch",
  path: "/:id",
  tags: ["tasks"],
  summary: "Update a task",
  description:
    "Applies partial task fields. Agent tokens can only update tasks within their ownership/repo scope (by `assignee`, `claimedBy`, or a `repo` in the token's scoped repos) and cannot set `claimedBy`, `claimedAt`, `heartbeatAt`, or `status: 'pending'` via this route — those are managed exclusively by `/claim` and `/release` so a generic PATCH can never bypass the atomic claim protocol. Admin tokens may set any field. A common use is setting `status: 'blocked'` alongside `blockedReason` when an agent hits an unrecoverable dead end.",
  request: {
    params: TaskIdParamSchema,
    body: {
      content: { "application/json": { schema: UpdateTaskBodySchema } },
    },
  },
  responses: {
    200: {
      description:
        "Updated task; `ignoredFields` names any malformed reporting field that was ignored",
      content: { "application/json": { schema: UpdatedTaskSchema } },
    },
    400: {
      description: "Bad request",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/:id",
  tags: ["tasks"],
  summary: "Delete a task",
  description:
    "Deletes a task and its TaskEvent audit rows. Agent tokens can only delete tasks within their ownership/repo scope (by `assignee`, `claimedBy`, or a `repo` in the token's scoped repos). Returns `204` on success; this write does not fire a `task.write` webhook, since the deleted row can't be sent as the event payload.",
  request: {
    params: TaskIdParamSchema,
  },
  responses: {
    204: {
      description: "Deleted",
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const claimRoute = createRoute({
  method: "post",
  path: "/:id/claim",
  tags: ["tasks"],
  summary: "Atomically claim a task",
  description:
    "Atomically claims a pending task via a single conditional `UPDATE ... WHERE status='pending' AND \"claimedBy\" IS NULL`, setting `status=in_progress`, `claimedBy`, `claimedAt`, `heartbeatAt`, and `startedAt` (or keeping it if already set) in one round-trip. Agent tokens send no body — the service pins `claimedBy` to the calling agent's ID server-side; admin tokens must supply `{ claimedBy: string }`. Returns `200` with the claimed task, or `409` if the task is already claimed or not in `pending` status. A DB-level CHECK constraint independently enforces that a row can never have `status='pending'` with a non-null `claimedBy` simultaneously, as defense-in-depth against any write path — including manual admin PATCHes — that might otherwise leave a task claimed-yet-pending.",
  request: {
    params: TaskIdParamSchema,
    body: {
      content: { "application/json": { schema: ClaimBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      description: "Claimed task",
      content: { "application/json": { schema: TaskSchema } },
    },
    400: {
      description: "Bad request",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description: "Conflict — already claimed",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const heartbeatRoute = createRoute({
  method: "post",
  path: "/:id/heartbeat",
  tags: ["tasks"],
  summary: "Touch heartbeatAt on a claimed task",
  description:
    "Updates `heartbeatAt` to now. Agents call this periodically to renew a claim before any long-running operation (dispatching a subagent, waiting on CI) so the stale-claim reaper doesn't reclaim the task mid-pipeline. This write is deliberately excluded from both the `task.write` webhook and the TaskEvent audit trail — it's the highest-volume write path in the service and a heartbeat-only change isn't an audit-worthy event.",
  request: {
    params: TaskIdParamSchema,
  },
  responses: {
    200: {
      description: "Updated task",
      content: { "application/json": { schema: TaskSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const completeRoute = createRoute({
  method: "post",
  path: "/:id/complete",
  tags: ["tasks"],
  summary: "Mark a task as done",
  description:
    "Sets `status=done` and `completedAt` to now, ending the task's lifecycle successfully.",
  request: {
    params: TaskIdParamSchema,
  },
  responses: {
    200: {
      description: "Updated task",
      content: { "application/json": { schema: TaskSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const failRoute = createRoute({
  method: "post",
  path: "/:id/fail",
  tags: ["tasks"],
  summary: "Mark a task as blocked",
  description:
    "Sets `status=blocked`, pausing the task (it returns to `pending` on retry). Optional body `{ reason: string }` records why.",
  request: {
    params: TaskIdParamSchema,
    body: {
      content: { "application/json": { schema: FailBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      description: "Updated task",
      content: { "application/json": { schema: TaskSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const releaseRoute = createRoute({
  method: "post",
  path: "/:id/release",
  tags: ["tasks"],
  summary: "Release a task back to pending",
  description:
    "Clears `claimedBy`, `claimedAt`, and `heartbeatAt`, and resets `status=pending`. Use when an agent stops work without completing or failing, so the task becomes claimable again.",
  request: {
    params: TaskIdParamSchema,
  },
  responses: {
    200: {
      description: "Updated task",
      content: { "application/json": { schema: TaskSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const skipRoute = createRoute({
  method: "post",
  path: "/:id/skip",
  tags: ["tasks"],
  summary: "Record a skip — increments skipCount, auto-blocks at threshold",
  description:
    'Increments `skipCount` and updates `lastSkippedAt` to now. Called by orchestrators when a task is repeatedly re-selected but produces no visible outcome ([silent] dispatch). Optional body `{ reason: string }` (SRB-1.1) is compared against the task\'s current `lastSkipReason`: a match increments `skipCount`, a difference (including from no prior reason) resets `skipCount` to 1 and stores the new reason — so only *consecutive occurrences of the same reason* count toward the threshold. `reason` defaults server-side to `"unspecified"` when omitted. When the (possibly-reset) `skipCount` crosses the threshold (3, `SPIN_DETECTION_THRESHOLD`), the task is auto-set to `status=blocked` (`hitl` is left unchanged), with `blockedReason` naming the consecutive count and reason.',
  request: {
    params: TaskIdParamSchema,
    body: {
      content: { "application/json": { schema: SkipBodySchema } },
      required: false,
    },
  },
  responses: {
    200: {
      description: "Updated task",
      content: { "application/json": { schema: TaskSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const skipResetRoute = createRoute({
  method: "post",
  path: "/:id/skip/reset",
  tags: ["tasks"],
  summary: "Reset skip tracking — skipCount back to 0",
  description:
    "Resets `skipCount` back to 0 and clears `lastSkippedAt`. Called after a human reviews and unblocks a task that was auto-blocked by the skip threshold.",
  request: {
    params: TaskIdParamSchema,
  },
  responses: {
    200: {
      description: "Updated task",
      content: { "application/json": { schema: TaskSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const unblockRoute = createRoute({
  method: "post",
  path: "/:id/unblock",
  tags: ["tasks"],
  summary:
    "Atomically unblock a task to pending, pr_open, merged, deployed or released",
  description:
    "Atomically unblocks a task via a single conditional `UPDATE ... WHERE status='blocked'`, clearing `blockedReason`, `blockedAt`, `claimedBy`, `claimedAt`, and `heartbeatAt`, and resetting `skipCount` to `0`, `lastSkippedAt` and `lastSkipReason` to `null` — all in one round-trip, for every target. The optional body `{to}` picks the resulting status (`pending`, `pr_open`, `merged`, `deployed` or `released`); every target other than `pending` requires the task to have a non-null `pr` (`400` otherwise), and terminal targets stamp `mergedAt`/`deployedAt`/`releasedAt` when still empty (`deployed` stamps `releasedAt` too). When `to` is omitted the target is inferred: no `pr` → `pending`; PR record open (or absent) → `pr_open`; PR record merged → `merged`; PR record closed without merging → `409` requiring an explicit `to`. Inference never yields `deployed` or `released`. If the task's PR record (same repo, `pr` and account) is blocked it is cleared in the same transaction, recording PullRequestEvent rows. Returns `409` if the task is not currently in `blocked` status (never a silent no-op, unlike `/release` on a non-`in_progress` task). `hitl` is never touched.",
  request: {
    params: TaskIdParamSchema,
    body: {
      required: false,
      content: { "application/json": { schema: UnblockBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Unblocked task",
      content: { "application/json": { schema: TaskSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
    400: {
      description:
        "Bad request — unknown `to`, or a non-pending `to` on a task with no `pr`",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description:
        "Conflict — task is not currently blocked, or its PR is closed without merging and no explicit `to` was given",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const gateRoute = createRoute({
  method: "post",
  path: "/:id/gate",
  tags: ["tasks"],
  summary:
    "Record a required-dispatch gate outcome for a dev-task run — report mode writes only an event; enforce mode also applies block transitions",
  description:
    'Records one gate outcome `{ phase, outcome, missing, mode, reason?, runId?, statedReasons?, stepsRan? }` for the task as a `TaskEvent` row with `field: "gate"`, `method: "recordGate"` and the outcome as JSON in `newValue`. `outcome` is `pass`, `miss` or `exempt`; a `miss` must name at least one `missing` type and `pass`/`exempt` must name none (400 otherwise). `mode` is `report` (default) or `enforce`. In `report` mode the call changes no other state. In `enforce` mode it also updates state in the same transaction, with one extra event row per changed field. The consecutive-miss count is derived from the own gate events of the task (trailing `miss` events since the last `pass`; `exempt` is ignored), so there is no counter column. A `pass` clears a block on the task PullRequest (matched by `repo` + `pr`) only when its `blockedReason` starts with `gate:`; an `exempt` changes nothing; the first `miss` for a `dev-task` phase sets `blocked=true`, `blockedReason` (`gate: dev-task missing <types>`) and `blockedAt` on the task PullRequest (a task with no PR yet only gets events); a second consecutive `miss` sets the task to `status: blocked` with a `blockedReason` naming the phase and missing types (a closed task keeps its status) and blocks the PR the same way. Concurrent gate calls on one task serialize on a row lock. In `enforce` mode the response carries the derived count after this call as `gateMissCount` (1 on a first miss, 0 after a pass). The actor is the agent token\'s agentId, or `system` for an admin token. Returns the task.',
  request: {
    params: TaskIdParamSchema,
    body: {
      content: { "application/json": { schema: GateBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      description: "Task (unchanged in report mode; updated in enforce mode)",
      content: { "application/json": { schema: TaskSchema } },
    },
    400: {
      description:
        "Bad request — unknown phase/outcome/mode, or missing types inconsistent with the outcome",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const closingMessageRoute = createRoute({
  method: "post",
  path: "/:id/closing-message",
  tags: ["tasks"],
  summary:
    "Record a run's closing message as one TaskEvent — no other state changes",
  description:
    'Records the final message of a dev-task, review or patch dispatch as one `TaskEvent` row with `field: "closingMessage"`, `method: "recordClosingMessage"` and `{ runId, phase?, message, statedReasons?, stepsRan? }` as JSON in `newValue`. The caller scrubs secret patterns and caps the message; the route only bounds its length. Transcripts are not stored. The actor is the agent token\'s agentId, or `system` for an admin token. Returns the task unchanged.',
  request: {
    params: TaskIdParamSchema,
    body: {
      content: { "application/json": { schema: ClosingMessageBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      description: "Task (unchanged)",
      content: { "application/json": { schema: TaskSchema } },
    },
    400: {
      description: "Bad request — invalid body",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const eventsRoute = createRoute({
  method: "get",
  path: "/:id/events",
  tags: ["tasks"],
  summary:
    "Fetch a task's TaskEvent audit trail, ordered by `at` ascending (oldest first)",
  description:
    "Returns `{ events, total, limit, nextCursor }` — the task's append-only `TaskEvent` rows recording field-level state transitions, oldest first. `total` counts all events regardless of `limit` (default `limit=50`). Returns `404` if the task doesn't exist or is outside the caller's scope. `nextCursor` is an opaque cursor — pass it back as `?cursor=` to fetch the next page; it is `null` on the last page. A malformed cursor is a 400.",
  request: {
    params: TaskIdParamSchema,
    query: TaskEventsQuerySchema,
  },
  responses: {
    200: {
      description: "Task's event history",
      content: { "application/json": { schema: TaskEventsResponseSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    403: {
      description: "Forbidden",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createTasksRoutes(
  taskService: TaskServiceLike,
  opts: { accountLookup?: AccountLookup } = {},
): OpenAPIHono<TaskStoreAuthEnv> {
  const app = new OpenAPIHono<TaskStoreAuthEnv>();

  // ─── List ──────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(listRoute, async (c): Promise<any> => {
    // PLU-1.1: a filter we don't recognise must 400, never silently widen.
    rejectUnknownQuery(c, TaskListQuerySchema);
    const agentId = c.get("agentId");
    const repos = c.get("repos");
    const scopeDegraded = c.get("scopeDegraded");
    const accountId = resolveAccountScope(c);
    // ACM-7.6: admin-only ?repos= narrowing (agent tokens: undefined).
    const narrowedRepos = adminReposNarrowing(c);
    const fields = parseFieldsParam(c.req.query("fields"), TASK_FIELDS_SPEC);
    if (fields) assertProjectedLimit(c.req.query("limit"), TASK_FIELDS_SPEC);
    const stateRaw = c.req.query("state");
    const prRaw = c.req.query("pr");
    const hitl =
      c.req.query("hitl") === "true"
        ? true
        : c.req.query("hitl") === "false"
          ? false
          : undefined;
    // TKD-1.1. The zod query schema already rejects anything outside the enum
    // with a 400, so a present value is always a TaskKind here.
    const kind = c.req.query("kind") as TaskKind | undefined;
    // TPG-1.3: the zod enum already 400s unknown columns.
    const column = c.req.query("column") as TaskColumn | undefined;
    // PLU-2.5: same registered-list guarantee for originKind.
    const ownerRaw = c.req.query("owner");
    const ownerIdRaw = c.req.query("ownerId");
    const originKind = c.req.query("originKind") as OriginKind | undefined;
    const originRef = c.req.query("originRef");

    // Note: ?updatedSince and ?limit are intentionally NOT
    // threaded into listReady()/listBlocked() below (?sort applies only to
    // the ?state=blocked branch). Both are convenience endpoints computed
    // over the *entire* task graph (dependency resolution needs every task,
    // not a recency-windowed or paginated subset). session/source/repo/org/
    // claimedBy/pr/branch/assignee/hitl DO apply to
    // both listReady() (TRF-1.1) and listBlocked() (ATB-1.2, HTF-1.1) — same
    // parsing as the fallback branch below, just also forwarded here.
    // ?ready=true is the legacy spelling; ?state=ready is the new form.
    // ready/blocked return bare arrays, so resolve the owner email here once
    // to report ownerLookup; the paged list() below reports its own.
    const isReady = c.req.query("ready") === "true" || stateRaw === "ready";
    let owner = ownerRaw;
    let ownerId = ownerIdRaw;
    let ownerStatus: { ownerLookup?: OwnerLookupStatus } = {};
    if (
      (isReady || stateRaw === "blocked") &&
      ownerRaw !== undefined &&
      taskService.resolveOwner
    ) {
      const resolved = await taskService.resolveOwner({
        owner: ownerRaw,
        ownerId: ownerIdRaw,
      });
      owner = undefined;
      ownerId = resolved.filters.ownerId;
      if (resolved.ownerLookup !== undefined) {
        ownerStatus = { ownerLookup: resolved.ownerLookup };
      }
    }
    if (isReady) {
      // Pass repos to listReady for repo-scoped agent tokens.
      const readyAll = await taskService.listReady(
        agentId ?? undefined,
        repos ?? undefined,
        {
          session: c.req.query("session"),
          source: c.req.query("source"),
          repo: c.req.queries("repo"),
          org: c.req.queries("org"),
          claimedBy: c.req.query("claimedBy"),
          pr: prRaw !== undefined ? Number.parseInt(prRaw, 10) : undefined,
          branch: c.req.query("branch"),
          assignee: c.req.query("assignee"),
          owner,
          ownerId,
          originKind,
          originRef,
          hitl,
          kind,
        },
        accountId,
      );
      const tasks = projectTasks(
        narrowToRepos(readyAll, narrowedRepos).map((t) => ({
          ...t,
          priority: normalizePriority(t.priority),
        })),
        fields,
      );
      return c.json(
        {
          tasks,
          total: tasks.length,
          nextCursor: null,
          scopeDegraded,
          ...ownerStatus,
        },
        200,
      );
    }

    // ?state=blocked delegates to listBlocked().
    if (stateRaw === "blocked") {
      const blockedAll = await taskService.listBlocked(
        agentId ?? undefined,
        repos !== null ? repos : undefined,
        c.req.query("sort") === "desc" ? "desc" : undefined,
        {
          session: c.req.query("session"),
          source: c.req.query("source"),
          repo: c.req.queries("repo"),
          org: c.req.queries("org"),
          claimedBy: c.req.query("claimedBy"),
          pr: prRaw !== undefined ? Number.parseInt(prRaw, 10) : undefined,
          branch: c.req.query("branch"),
          assignee: c.req.query("assignee"),
          owner,
          ownerId,
          originKind,
          originRef,
          hitl,
          kind,
        },
        accountId,
      );
      const tasks = projectTasks(
        narrowToRepos(blockedAll, narrowedRepos),
        fields,
      );
      return c.json(
        {
          tasks,
          total: tasks.length,
          nextCursor: null,
          scopeDegraded,
          ...ownerStatus,
        },
        200,
      );
    }

    const limitRaw = c.req.query("limit");
    const state =
      stateRaw === "open" || stateRaw === "closed" || stateRaw === "in_progress"
        ? stateRaw
        : undefined;

    // Agent tokens with a repos scope use agentScope (OR union of assigned + pool tasks).
    // Agent tokens without repos (repos=[]) fall back to simple assignee filter.
    // Admin tokens (repos=null) use caller-supplied ?assignee with no restriction.
    const useAgentScope =
      agentId !== null && repos !== null && repos.length > 0;

    const statusRaw = c.req.query("status");
    if (statusRaw !== undefined && !VALID_STATUSES.has(statusRaw)) {
      throw new BadRequestError(`invalid status: '${statusRaw}'`);
    }

    const cursor = c.req.query("cursor");

    // Multi-agent scope is admin-token only; an agent token must never widen
    // its own visibility with it.
    const scopeAgentIdsRaw = c.req.query("scopeAgentIds");
    const scopeReposRaw = c.req.query("scopeRepos");
    const scopeRequested =
      scopeAgentIdsRaw !== undefined || scopeReposRaw !== undefined;
    if (scopeRequested && agentId !== null) {
      throw new BadRequestError(
        "scopeAgentIds/scopeRepos are admin-token only",
      );
    }
    const splitCsv = (v: string | undefined): string[] =>
      (v ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);

    const result = await taskService.list({
      repoIn: narrowedRepos,
      ...(scopeRequested
        ? {
            scope: {
              agentIds: splitCsv(scopeAgentIdsRaw),
              repos: splitCsv(scopeReposRaw),
            },
          }
        : {}),
      status: statusRaw,
      cursor,
      state,
      source: c.req.query("source"),
      session: c.req.query("session"),
      repo: c.req.queries("repo"),
      org: c.req.queries("org"),
      claimedBy: c.req.query("claimedBy"),
      pr: prRaw !== undefined ? Number.parseInt(prRaw, 10) : undefined,
      branch: c.req.query("branch"),
      owner,
      ownerId,
      originKind,
      originRef,
      hitl,
      kind,
      column,
      fields,
      limit:
        limitRaw !== undefined
          ? Number.parseInt(limitRaw, 10) || undefined
          : undefined,
      sort: c.req.query("sort") === "desc" ? "desc" : undefined,
      updatedSince: c.req.query("updatedSince"),
      createdFrom: c.req.query("createdFrom"),
      createdTo: c.req.query("createdTo"),
      accountId,
      // Use agentScope for repo-scoped agent tokens; otherwise use assignee filter.
      // Under agentScope, an explicit caller-supplied ?assignee= further narrows
      // the already-visible OR set (assigned-to-me OR in-my-repo-pool) — safe,
      // since it can only ever return a subset of what agentScope already
      // permits seeing. This differs from the non-scoped case below, where the
      // agent has no broader visible set to narrow from, so the token's own
      // agentId always wins over any caller-supplied ?assignee=.
      ...(useAgentScope
        ? {
            agentScope: { agentId: agentId as string, repos },
            ...(c.req.query("assignee")
              ? { assignee: c.req.query("assignee") }
              : {}),
          }
        : { assignee: agentId ?? c.req.query("assignee") }),
    });
    return c.json(
      {
        ...result,
        tasks: projectTasks(result.tasks, fields),
        nextCursor: result.nextCursor ?? null,
        scopeDegraded,
      },
      200,
    );
  });

  // ─── Create ────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(createTaskRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos");
    const body = await readJson(c);
    stripRemovedFields(body);
    if (typeof body.title !== "string" || !body.title) {
      throw new BadRequestError("title is required");
    }
    if (typeof body.status !== "string" || !body.status) {
      throw new BadRequestError("status is required");
    }
    if (!("repo" in body)) {
      throw new BadRequestError(
        "repo key is required (null is valid for unscoped tasks)",
      );
    }
    validateRepo(body.repo, agentId !== null ? repos : null);
    normalizePrField(body);
    assertTaskFieldTypes(body);
    body.accountId = await accountIdForCreate(
      c,
      [body.repo],
      opts.accountLookup,
    );
    const created = await withGenericIdConflict(c, () =>
      taskService.create(body as Prisma.TaskCreateInput),
    );
    return c.json(created, 201);
  });

  // ─── Bulk insert ───────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(bulkRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new BadRequestError("body must be a JSON array of tasks");
    }
    if (!Array.isArray(body)) {
      throw new BadRequestError("body must be a JSON array of tasks");
    }
    const tasks = body as Record<string, unknown>[];
    validateBulkTasks(tasks, agentId !== null ? repos : null);
    stampAccountId(
      tasks,
      await accountIdForCreate(
        c,
        tasks.map((t) => t.repo),
        opts.accountLookup,
      ),
    );
    const result = await withGenericIdConflict(c, () =>
      taskService.bulk(body as Prisma.TaskCreateInput[]),
    );
    return c.json(result, 200);
  });

  // ─── PATCH by PR (MPD-1.2) ─────────────────────────────────────────────────
  // Must be registered before /:id routes to avoid param capture.
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(patchByPrRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos");
    const body = c.req.valid("json");
    if (!isOrgRepo(body.repo)) {
      throw new BadRequestError(
        `repo '${body.repo}' must be in org/repo format`,
      );
    }
    if (agentId !== null && !(repos ?? []).includes(body.repo)) {
      throw new ForbiddenError(
        `repo '${body.repo}' is not in this agent's scope`,
      );
    }
    if (c.get("accountId") === NO_ACCESS_ACCOUNT_ID) {
      throw new ForbiddenError(
        "account scope unavailable — cannot update tasks",
      );
    }
    const result = await taskService.markMergedByPr({
      repo: body.repo,
      prNumbers: body.prNumbers,
      status: body.status,
      at: body.at,
      accountId: resolveAccountScope(c),
    });
    return c.json(result, 200);
  });

  // ─── Distinct values ───────────────────────────────────────────────────────
  // Must be registered before /:id routes to avoid param capture.
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(distinctRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos");
    return c.json(
      await taskService.distinct(
        agentId ?? undefined,
        repos !== null ? repos : undefined,
        resolveAccountScope(c),
      ),
      200,
    );
  });

  // ─── Get one ───────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(getOneRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos") ?? [];
    const task = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos,
      resolveAccountScope(c),
    );
    return c.json(task, 200);
  });

  // ─── Update ────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(updateRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos");
    const task = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos ?? [],
      resolveAccountScope(c),
    );
    const body = await readJson(c);
    stripRemovedFields(body);
    assertKnownTaskFields(body);
    assertNoLifecycleFieldWrite(body, agentId);
    // Only admin tokens may move a task between accounts.
    if (agentId !== null && "accountId" in body) {
      throw new BadRequestError("agent tokens cannot set 'accountId'");
    }
    validateRepo(body.repo, agentId !== null ? repos : null);
    normalizePrField(body);
    // A malformed reporting field never fails the hand-off: it is dropped
    // (stored value kept) and named in the response; everything else applies.
    const ignoredFields = normalizeHandoffFields(body);
    assertTaskFieldTypes(body);
    // Prevent agent tokens from reassigning tasks outside their ownership scope.
    // Only force-assign when the acting agent is the explicit assignee or claimedBy.
    // Skip force-assign when access is purely via repo scope — the task may belong
    // to a different agent and we should not silently steal it.
    const ownedByAssignee = task.assignee === agentId;
    const ownedByClaim = task.claimedBy === agentId;
    if (
      agentId !== null &&
      task.assignee !== null &&
      (ownedByAssignee || ownedByClaim)
    ) {
      body.assignee = agentId;
    }
    const updated = await taskService.update(
      task.id,
      body as Prisma.TaskUpdateInput,
    );
    return c.json(
      ignoredFields.length > 0 ? { ...updated, ignoredFields } : updated,
      200,
    );
  });

  // ─── Delete ────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(deleteRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos") ?? [];
    const task = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos,
      resolveAccountScope(c),
    );
    await taskService.remove(task.id);
    return c.body(null, 204);
  });

  // ─── Claim (atomic) ────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(claimRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos") ?? [];
    const owned = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos,
      resolveAccountScope(c),
    );
    // Agent tokens: pin claimedBy to the token's agentId (ignore request body).
    // Admin tokens: read claimedBy from the request body (existing behaviour).
    let claimedBy: string;
    if (agentId !== null) {
      claimedBy = agentId;
    } else {
      const body = await readJson(c);
      if (typeof body.claimedBy !== "string" || !body.claimedBy) {
        throw new BadRequestError("claimedBy is required");
      }
      claimedBy = body.claimedBy;
    }
    const task = await taskService.claim(owned.id, claimedBy);
    return c.json(task, 200);
  });

  // ─── Heartbeat ─────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(heartbeatRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos") ?? [];
    const owned = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos,
      resolveAccountScope(c),
    );
    const task = await taskService.heartbeat(owned.id);
    return c.json(task, 200);
  });

  // ─── Complete ──────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(completeRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos") ?? [];
    const owned = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos,
      resolveAccountScope(c),
    );
    const task = await taskService.complete(owned.id);
    return c.json(task, 200);
  });

  // ─── Fail ──────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(failRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos") ?? [];
    const owned = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos,
      resolveAccountScope(c),
    );
    const body = await readJson(c);
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    const reasonCode =
      typeof body.reasonCode === "string" && body.reasonCode.trim() !== ""
        ? body.reasonCode.trim()
        : undefined;
    const task = await taskService.fail(owned.id, reason, reasonCode);
    return c.json(task, 200);
  });

  // ─── Release ───────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(releaseRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos") ?? [];
    const owned = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos,
      resolveAccountScope(c),
    );
    const task = await taskService.release(owned.id);
    return c.json(task, 200);
  });

  // ─── Skip ──────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(skipRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos") ?? [];
    const owned = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos,
      resolveAccountScope(c),
    );
    const body = await readJson(c);
    // SRB-1.1: default server-side so recordSkip() always compares against a
    // concrete string, never undefined.
    const reason =
      typeof body.reason === "string" ? body.reason : "unspecified";
    const task = await taskService.recordSkip(owned.id, reason);
    return c.json(task, 200);
  });

  // ─── Skip reset ────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(skipResetRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos") ?? [];
    const owned = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos,
      resolveAccountScope(c),
    );
    const task = await taskService.resetSkip(owned.id);
    return c.json(task, 200);
  });

  // ─── Unblock (atomic) ──────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(unblockRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos") ?? [];
    const owned = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos,
      resolveAccountScope(c),
    );
    // Body is optional: an absent/empty body is the legacy no-arg call.
    // `required: false` skips zod validation when no JSON content-type is
    // sent, so read defensively and let the service reject unknown targets.
    let to: UnblockTarget | undefined;
    const raw = await c.req.text();
    if (raw.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new BadRequestError("body must be valid JSON");
      }
      const result = UnblockBodySchema.safeParse(parsed);
      if (!result.success) {
        throw new BadRequestError(
          `invalid unblock body: \`to\` must be one of ${UNBLOCK_TARGETS.join(", ")}`,
        );
      }
      to = result.data.to;
    }
    const task = await taskService.unblock(owned.id, { to });
    return c.json(task, 200);
  });

  // ─── Gate ──────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(gateRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const owned = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      c.get("repos") ?? [],
      resolveAccountScope(c),
    );
    const input = c.req.valid("json");
    const error = gateInputError(input);
    if (error) throw new BadRequestError(error);
    const task = await taskService.recordGate(
      owned.id,
      input,
      agentId ?? "system",
    );
    return c.json(task, 200);
  });

  // ─── Closing message ───────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(closingMessageRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const owned = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      c.get("repos") ?? [],
      resolveAccountScope(c),
    );
    const task = await taskService.recordClosingMessage(
      owned.id,
      c.req.valid("json"),
      agentId ?? "system",
    );
    return c.json(task, 200);
  });

  // ─── Events ────────────────────────────────────────────────────────────────
  // biome-ignore lint/suspicious/noExplicitAny: service returns Prisma types; JSON serialization handles Date→string correctly at runtime
  app.openapi(eventsRoute, async (c): Promise<any> => {
    const agentId = c.get("agentId");
    const repos = c.get("repos") ?? [];
    const owned = await requireOwnership(
      taskService,
      c.req.param("id"),
      agentId,
      repos,
      resolveAccountScope(c),
    );

    const limitRaw = c.req.query("limit");
    const cursor = c.req.query("cursor");
    const limit =
      limitRaw !== undefined
        ? Number.parseInt(limitRaw, 10) || undefined
        : undefined;

    const result = await taskService.getEvents(owned.id, {
      limit,
      cursor,
    });

    return c.json(
      {
        events: result.events,
        total: result.total,
        limit: limit ?? 50,
        nextCursor: result.nextCursor ?? null,
      },
      200,
    );
  });

  return app;
}
