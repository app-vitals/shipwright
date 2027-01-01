/**
 * task-store/src/task-service.ts
 * TaskService — CRUD plus atomic claim / liveness operations for tasks.
 *
 * The claim is atomic via a single conditional UPDATE (raw SQL). Concurrent
 * claimers race on the same `WHERE status='pending'` predicate; Postgres
 * serializes the row update, so exactly one UPDATE affects a row and the rest
 * affect zero — those throw ConflictError(409).
 *
 * Timestamp fields that originate from the store.ts interface (claimedAt,
 * heartbeatAt, completedAt, etc.) are stored as ISO strings to match the
 * application contract; only createdAt/updatedAt are DateTime columns.
 */

import {
  agentScopeFromPrincipal,
  assertCanAccessTask,
  assertCanMarkMergedByPr,
  assertCanUpdateTaskFields,
  isAdmin,
  type Principal,
  scopeTaskCreates,
} from "./access-policy.ts";
import type { AccountLookup } from "./account-lookup.ts";
import { isAccountScoped, resolveCreateAccount } from "./account-scope.ts";
import {
  type BlockedByEntry,
  blockedByResolver,
  computeBlockedBy,
} from "./blocked-by.ts";
import { type Clock, SystemClock } from "./clock.ts";
import {
  CLOSING_MESSAGE_EVENT_FIELD,
  CLOSING_MESSAGE_EVENT_METHOD,
  type ClosingMessageInput,
  closingMessageEventValue,
} from "./closing-message.ts";
import { deriveCronSession } from "./cron-session.ts";
import { dependencyIds } from "./dependency.ts";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  WebhookDeliveryError,
} from "./errors.ts";
import {
  computeGateTransition,
  consecutiveGateMisses,
  GATE_EVENT_FIELD,
  GATE_EVENT_LOOKBACK,
  GATE_EVENT_METHOD,
  GATE_PR_BLOCK_FIELDS,
  type GateOutcomeInput,
  gateEventValue,
  gateFieldChanges,
  gateMissCountAfter,
  gatePrBlockChange,
} from "./gate.ts";
import {
  Prisma,
  type PrismaClient,
  type PullRequest,
  type Task,
  type TaskEvent,
  type TaskKind,
} from "./index.ts";
import { isoStringRangeVariants } from "./iso-range.ts";
import {
  cursorWhere,
  decodeCursor,
  decodeKeyCursor,
  encodeCursor,
  encodeKeyCursor,
  keyCursorWhere,
} from "./lib/cursor.ts";
import type { FieldsProjection } from "./lib/fields-projection.ts";
import { buildRepoOrgWhere } from "./lib/repo-org-filter.ts";
import { isJsonObject, mergePatch } from "./merge-patch.ts";
import type { OriginKind } from "./origin-kinds.ts";
import {
  type OwnerLookupStatus,
  type PrincipalLookup,
  resolveOwnerFilter,
  resolveOwnerFilterWithStatus,
} from "./owner-sync.ts";
import { DEFAULT_PRIORITY, normalizePriority } from "./priority.ts";
import {
  type PrKey,
  type PrOriginStamper,
  PullRequestService,
} from "./pull-request-service.ts";
import { resolveReadyTasks } from "./ready.ts";
import { cancelReplacedScanNotices } from "./scan-task.ts";
import {
  dropOwnerInput,
  hasOwnerFilter,
  ownerMatches,
  type SessionOwner,
  sessionOwnerWhere,
  withSessionOwner,
  withSessionOwners,
} from "./session-owner.ts";
import { SessionService } from "./session-service.ts";
import { CLOSED_STATUSES, OPEN_STATUSES, type TaskColumn } from "./statuses.ts";
import { assertTaskSize } from "./task-size.ts";
import {
  type BlockState,
  classifyBlockState,
  classifyTaskState,
  isUnstartedTask,
  type TaskState,
} from "./task-state.ts";

export type { TaskColumn };

import {
  type BlockWrite,
  blockWrite,
  NO_BLOCK_WRITE,
} from "./block-episode.ts";
import {
  fireTransition,
  type TransitionCallback,
} from "./block-episode-recorder.ts";
import { writeTaskEvents } from "./task-transition-diff.ts";
import type { WebhookDispatcher } from "./webhook-dispatcher.ts";

/**
 * The Prisma client surface shared by the top-level client and a
 * $transaction callback's `tx`. recordTaskTransition() accepts this so it
 * can run against either — the write path always hands it the same `tx`
 * that performed the source update, keeping the event insert(s) atomic with
 * it. Mirrors PrismaTxClient in pull-request-service.ts.
 */
type PrismaTxClient = Pick<Prisma.TransactionClient, "task" | "taskEvent">;

/**
 * The client surface bulk() writes through: tasks plus their Session rows.
 * Satisfied by a `$transaction` callback's `tx`, so a caller can run bulk()
 * inside its own transaction (PWE-3.1).
 */
export type BulkTxClient = Pick<Prisma.TransactionClient, "task" | "session">;

// Re-export so callers can import from task-service without reaching into blocked-by.
export type { BlockedByEntry };
export { CLOSED_STATUSES, OPEN_STATUSES };

/**
 * Skip-count auto-block threshold: once a task's skipCount reaches this
 * value, recordSkip() also sets status:'blocked' + blockedReason
 * so the loop orchestrator stops re-selecting it. Mirrors
 * SPIN_DETECTION_THRESHOLD in agent/src/coding/loop-orchestrator.ts:179 —
 * duplicated here (not imported) since agent/ and task-store/ are separate
 * deployables.
 */
const SKIP_BLOCK_THRESHOLD = 3;

/** The subset of a skip-trackable record's state computeSkipStreak() reads. */
interface SkipStreakState {
  skipCount: number;
  lastSkipReason: string | null;
}

/** computeSkipStreak()'s result: the next skipCount/lastSkipReason to write, plus whether this crossing trips the auto-block. */
interface SkipStreakResult {
  /**
   * The *projected* post-write skipCount — i.e. what the column will hold if
   * no concurrent skip interleaves. Used for the threshold check and the
   * blockedReason message only; callers must write `skipCountUpdate` (not
   * this) to the column.
   */
  skipCount: number;
  /**
   * The Prisma update value callers must write to the `skipCount` column: the
   * atomic `{ increment: 1 }` when the streak continues, and the literal `1`
   * when a new streak starts.
   *
   * Writing a literal computed `skipCount` on the increment branch would
   * reintroduce a lost-update race: under Postgres's default Read Committed
   * isolation two concurrent skips on the same record can both read the same
   * prior skipCount and the second write silently clobbers the first,
   * undercounting the streak and delaying the auto-block. `{ increment: 1 }`
   * compiles to SQL `"skipCount" = "skipCount" + 1`, which the DB serializes
   * per row. Mirrors PullRequestService.patch()'s consecutiveCiFailureCount
   * handling. The reset branch is a plain assignment, so a literal is correct
   * (and required) there.
   */
  skipCountUpdate: { increment: number } | number;
  lastSkipReason: string;
  blocked: boolean;
  /** Descriptive message naming the consecutive count and reason; null unless `blocked`. */
  blockedReason: string | null;
}

/**
 * The single skip reason for "a dispatch or claim ended with no progress":
 * recorded by StaleClaimReaper on a reap and by the agent's dev-task
 * no-progress path (agent/src/coding/loop-orchestrator.ts keeps a
 * parity-tested copy). Sharing it lets alternating reaps and no-progress
 * dispatches build one streak and auto-block at SKIP_BLOCK_THRESHOLD.
 */
export const NO_PROGRESS_SKIP_REASON = "dispatch:no-progress";

/**
 * SRB-1.1: pure, reason-aware skip-streak computation shared by
 * TaskService.recordSkip() and StaleClaimReaper.reap() (with reason
 * NO_PROGRESS_SKIP_REASON) so both apply identical semantics rather than
 * duplicating the increment/reset/threshold logic.
 *
 * When `reason` matches `current.lastSkipReason`, the streak continues:
 * skipCount increments by 1. When it differs — including when
 * `current.lastSkipReason` is null (no prior streak) — a new streak starts:
 * skipCount resets to 1. Either way, crossing SKIP_BLOCK_THRESHOLD (3) sets
 * `blocked:true` with a `blockedReason` naming the consecutive count and the
 * reason. A reset (skipCount back down to 1) never trips the threshold, even
 * if the prior streak's count was at/above it — matches
 * PullRequestService.patch()'s consecutiveCiFailureCount pattern.
 *
 * The increment branch returns `skipCountUpdate: { increment: 1 }` rather than
 * the literal projected `skipCount`, so the column write stays atomic at the
 * DB level and concurrent same-record skips can't lost-update each other (see
 * `SkipStreakResult.skipCountUpdate`). `skipCount` is still returned for the
 * threshold decision and the blockedReason text — those are inherently
 * read-derived, exactly as in PullRequestService.patch().
 */
export function computeSkipStreak(
  current: SkipStreakState,
  reason: string,
): SkipStreakResult {
  const continued = current.lastSkipReason === reason;
  const skipCount = continued ? current.skipCount + 1 : 1;
  const blocked = skipCount >= SKIP_BLOCK_THRESHOLD;
  return {
    skipCount,
    skipCountUpdate: continued ? { increment: 1 } : 1,
    lastSkipReason: reason,
    blocked,
    blockedReason: blocked
      ? `Auto-blocked after ${skipCount} consecutive skips for reason: ${reason}`
      : null,
  };
}

/**
 * Explicit interactive-transaction `timeout` for every write path that now
 * dispatches an outbound `task.write` webhook from inside its transaction
 * (TSW-1.2: create/update/claim/complete/fail/release/recordSkip/resetSkip).
 *
 * Prisma's default interactive-transaction `timeout` is 5000ms — the same as
 * the dispatcher's own default request timeout (`DEFAULT_WEBHOOK_TIMEOUT_MS`
 * in main.ts) — and Prisma's clock starts when the transaction *opens*, not
 * when the webhook call starts. Because the dispatcher runs after this
 * transaction's own findUnique/update/recordTaskTransition queries have
 * already spent part of that budget, a slow-but-not-yet-failing receiver
 * would trip Prisma's transaction timeout *before* the dispatcher's own
 * `AbortSignal.timeout()` fired. Prisma then throws its own
 * transaction-already-closed error, which is neither a `WebhookDeliveryError`
 * nor any other `ApiError`, so `translateNotFound()` (P2025-only) passes it
 * through and app.ts's `onError` answers a generic 500 instead of the
 * documented 502.
 *
 * Setting the transaction budget well above the webhook timeout keeps the
 * dispatcher's own AbortSignal the first clock to fire, so a slow receiver
 * always surfaces as `WebhookDeliveryError` → 502 with the transaction rolled
 * back, exactly as documented. main.ts warns at startup when a configured
 * `SHIPWRIGHT_TASK_STORE_WEBHOOK_TIMEOUT_MS` erodes that headroom (see
 * `checkWebhookTimeoutBuffer`).
 *
 * `maxWait` is deliberately left at Prisma's 2000ms default: it bounds
 * acquiring a pool connection *before* the transaction opens, which the
 * webhook call happens after and therefore cannot affect.
 */
export const WEBHOOK_TX_TIMEOUT_MS = 10_000;

/**
 * The options object handed to each dispatching `$transaction` call. Shared
 * so all eight write paths stay on one value — a per-call literal would let
 * them drift apart silently.
 */
export const WEBHOOK_TX_OPTIONS = { timeout: WEBHOOK_TX_TIMEOUT_MS } as const;

/**
 * Per-task budget added on top of `WEBHOOK_TX_TIMEOUT_MS` for `bulk()`.
 *
 * The eight single-item write paths above each do a bounded amount of work
 * (one or two queries plus the dispatcher call), so one fixed budget fits
 * them all. `bulk()` does not: since TSW-1.3 it runs N creates + N session
 * upserts inside ONE transaction before the dispatcher is even called, so
 * its work scales with `tasks.length` while the fixed budget would not.
 * Left fixed, a large-enough batch would blow the 10s budget and surface as
 * a raw Prisma transaction-timeout error — which is neither a
 * `WebhookDeliveryError` nor any other `ApiError`, so app.ts's `onError`
 * would answer a generic 500 instead of the documented 409/502.
 *
 * 100ms per task is heavy overprovisioning against a measured create +
 * upsert pair (single-digit ms on a healthy Postgres), so the batch's own
 * inserts can't be what exhausts the budget; the `WEBHOOK_TX_TIMEOUT_MS`
 * floor still covers the dispatcher round-trip exactly as before, keeping
 * the dispatcher's own AbortSignal the first clock to fire.
 */
export const BULK_TX_PER_TASK_TIMEOUT_MS = 100;

/**
 * Hard cap on tasks per `bulk()` call. Bounds the worst-case transaction
 * budget (and therefore how long one call can hold a pool connection) at
 * `WEBHOOK_TX_TIMEOUT_MS + MAX_BULK_TASKS * BULK_TX_PER_TASK_TIMEOUT_MS` —
 * without it, `bulkTxTimeoutMs()` would scale without limit. Sized well
 * above any real caller: the plan/entropy/error/security/duplication-fix
 * skills that POST /tasks/bulk file tens of tasks per call, not hundreds.
 * Over the cap is a caller error, so it's a clean 400 rather than a
 * transaction left to time out.
 */
export const MAX_BULK_TASKS = 500;

/**
 * Hard cap on `prNumbers` per `markMergedByPr()` call (MPD-1.2). Bounds the
 * single transaction's work (and its scaled budget) the same way
 * MAX_BULK_TASKS does for bulk(); over the cap is a clean 400.
 */
export const MAX_PATCH_BY_PR_NUMBERS = 100;

/** Target statuses PATCH /tasks/by-pr may move a `merged` task to. */
export const BY_PR_TARGET_STATUSES = ["deployed", "released"] as const;
export type ByPrTargetStatus = (typeof BY_PR_TARGET_STATUSES)[number];

/** Result of TaskService.markMergedByPr. */
export interface MarkMergedByPrResult {
  updated: string[];
  unchanged: string[];
  skipped: Array<{ id: string; status: string }>;
}

/**
 * Transaction budget for a `bulk()` call of `taskCount` tasks: the shared
 * single-item floor plus a per-task allowance. Exported for the
 * timeout-conformance tests.
 */
export function bulkTxTimeoutMs(taskCount: number): number {
  return (
    WEBHOOK_TX_TIMEOUT_MS + Math.max(0, taskCount) * BULK_TX_PER_TASK_TIMEOUT_MS
  );
}

/**
 * Parses an `updatedSince` filter value into a Date, matching the
 * BadRequestError(400) pattern used for `repo`/`prNumber` validation
 * elsewhere in the request stack rather than letting an unparseable value
 * surface as an Invalid Date that Prisma throws on (caught only by the
 * generic 500 handler).
 */
function parseUpdatedSince(value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestError(
      `updatedSince '${value}' is not a valid ISO timestamp`,
    );
  }
  return date;
}

/**
 * Builds the where clause for the task window anchor
 * `completedAt ?? mergedAt ?? startedAt ?? createdAt` falling in the inclusive
 * [anchorFrom, anchorTo] range. The first three are ISO-string columns
 * (compared lexically against the normalized `toISOString()` form) and
 * createdAt is a DateTime, so the coalesce is an OR of "earlier anchors null,
 * this one in range" clauses.
 */
function taskAnchorWhere(
  anchorFrom: string | undefined,
  anchorTo: string | undefined,
): Prisma.TaskWhereInput {
  const from = anchorFrom ? parseCreatedBound("anchorFrom", anchorFrom) : null;
  const to = anchorTo ? parseCreatedBound("anchorTo", anchorTo) : null;
  const date = {
    ...(from ? { gte: from } : {}),
    ...(to ? { lte: to } : {}),
  };
  const inRange = (
    field: "completedAt" | "mergedAt" | "startedAt",
  ): Prisma.TaskWhereInput => ({
    OR: isoStringRangeVariants(from, to).map((v) => ({ [field]: v })),
  });
  return {
    OR: [
      inRange("completedAt"),
      { AND: [{ completedAt: null }, inRange("mergedAt")] },
      { AND: [{ completedAt: null, mergedAt: null }, inRange("startedAt")] },
      { completedAt: null, mergedAt: null, startedAt: null, createdAt: date },
    ],
  };
}

/** Parses a `createdFrom`/`createdTo` bound; an unparseable value is a 400. */
function parseCreatedBound(name: string, value: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestError(
      `${name} '${value}' is not a valid ISO timestamp`,
    );
  }
  return date;
}

/**
 * In-memory equivalent of buildRepoOrgWhere's repo/org matching, evaluated
 * against a single already-resolved Task rather than built as a Prisma
 * where-clause fragment. Semantics are intentionally identical:
 *   - repo (string): exact match against task.repo
 *   - repo (string[]): true if task.repo is any of the listed repos
 *   - org (string | string[]): true if task.repo starts with "<org>/" for
 *     any of the listed orgs
 *   - repo AND org both present: both must match (AND, not OR)
 *   - neither present: true (no restriction)
 * Empty arrays are treated the same as absent, matching buildRepoOrgWhere.
 */
function matchesRepoOrg(
  task: { repo: string | null },
  repo: string | string[] | undefined,
  org: string | string[] | undefined,
): boolean {
  if (typeof repo === "string") {
    if (task.repo !== repo) return false;
  } else if (repo && repo.length > 0) {
    if (task.repo === null || !repo.includes(task.repo)) return false;
  }

  if (org) {
    const orgs = typeof org === "string" ? [org] : org;
    if (orgs.length > 0) {
      if (task.repo === null) return false;
      const repoValue = task.repo;
      if (!orgs.some((o) => repoValue.startsWith(`${o}/`))) return false;
    }
  }

  return true;
}

/**
 * The raw agentId/repos/accountId scope the ready/blocked/distinct reads
 * filter on, derived from the caller's Principal: an admin principal is
 * unrestricted (agentId/repos undefined), an agent principal is always scoped.
 */
function taskReadScope(principal: Principal): {
  agentId: string | undefined;
  repos: string[] | undefined;
  accountId: string | null;
} {
  return {
    agentId: principal.agentId ?? undefined,
    repos: principal.repos ?? undefined,
    accountId: principal.accountId,
  };
}

/**
 * When an agent token has no repo scope (repos undefined/empty), a
 * caller-supplied `assignee` filter must not AND-narrow on top of the
 * agentId match — doing so would silently produce an always-empty result
 * whenever the caller passes an assignee that differs from the token's own
 * agentId, instead of falling back to the token's own tasks (see
 * the original design ("assignee's combination with
 * agentId/repos scoping" section). Strips `assignee` from the filters object
 * in that case; leaves filters untouched when repos is present/non-empty
 * (repo-scoped AND-narrowing still applies) or when agentId is absent
 * (admin token — assignee applies as a standalone filter).
 */
function effectiveFilters(
  agentId: string | undefined,
  repos: string[] | undefined,
  filters: TaskListPostFilters | undefined,
): TaskListPostFilters | undefined {
  if (!filters) return filters;
  if (agentId && (repos === undefined || repos.length === 0)) {
    const { assignee: _assignee, ...rest } = filters;
    return rest;
  }
  return filters;
}

/**
 * Post-filter predicate shared by TaskService.listReady() and
 * TaskService.listBlocked() — see TaskListPostFilters' doc comment for why
 * this is applied after dependency resolution instead of being folded into
 * the initial findMany(). Every set field is AND'd together; undefined/
 * absent fields impose no restriction.
 */
function matchesTaskFilters(task: Task, filters: TaskListPostFilters): boolean {
  if (
    filters.session !== undefined &&
    task.session?.toLowerCase() !== filters.session.toLowerCase()
  )
    return false;
  if (filters.source !== undefined && task.source !== filters.source)
    return false;
  if (filters.claimedBy !== undefined && task.claimedBy !== filters.claimedBy)
    return false;
  if (filters.pr !== undefined && task.pr !== filters.pr) return false;
  if (filters.branch !== undefined && task.branch !== filters.branch)
    return false;
  if (filters.assignee !== undefined && task.assignee !== filters.assignee)
    return false;
  if (
    filters.originKind !== undefined &&
    task.originKind !== filters.originKind
  )
    return false;
  if (filters.originRef !== undefined && task.originRef !== filters.originRef)
    return false;
  if (filters.hitl !== undefined && task.hitl !== filters.hitl) return false;
  if (filters.hasPr !== undefined && (task.pr != null) !== filters.hasPr)
    return false;
  if (
    filters.agentIds !== undefined &&
    !(
      (task.assignee !== null && filters.agentIds.includes(task.assignee)) ||
      (task.claimedBy !== null && filters.agentIds.includes(task.claimedBy))
    )
  )
    return false;
  if (filters.idPrefix && !task.id.startsWith(filters.idPrefix)) return false;
  if (filters.q && !task.title.toLowerCase().includes(filters.q.toLowerCase()))
    return false;
  if (filters.kind !== undefined && task.kind !== filters.kind) return false;
  if (
    filters.excludeKind !== undefined &&
    filters.kind === undefined &&
    task.kind === filters.excludeKind
  )
    return false;
  if (
    filters.blockedReasonCode !== undefined &&
    task.blockedReasonCode !== filters.blockedReasonCode
  )
    return false;
  if (
    filters.repoIn !== undefined &&
    (task.repo === null || !filters.repoIn.includes(task.repo))
  )
    return false;
  if (!matchesRepoOrg(task, filters.repo, filters.org)) return false;
  return true;
}

const VALID_STATUSES = new Set<string>([...OPEN_STATUSES, ...CLOSED_STATUSES]);

/**
 * Parse a `status` filter: a comma-separated string (or list) of statuses,
 * any-of. One value stays a plain string so the query shape is unchanged for
 * single-status callers; an empty list or unknown status is a 400. An empty
 * array is left alone (no filter), as before.
 */
function parseStatusFilter(
  raw: string | string[],
): string | string[] | undefined {
  if (Array.isArray(raw) && raw.length === 0) return raw;
  const list = (Array.isArray(raw) ? raw : raw.split(","))
    .map((x) => x.trim())
    .filter(Boolean);
  if (list.length === 0) {
    throw new BadRequestError(`invalid status: '${String(raw)}'`);
  }
  for (const s of list) {
    if (!VALID_STATUSES.has(s))
      throw new BadRequestError(`invalid status: '${s}'`);
  }
  return list.length === 1 ? list[0] : list;
}

/**
 * Keyset-pages an already-resolved ready/blocked array by (createdAt, id) in
 * `sort` order, reusing the opaque cursor of TaskService.list. With neither
 * `limit` nor `cursor` the rows are returned as-is (same order, same array),
 * so unpaged callers see no change. `total` is the full match count.
 */
export function paginateKeyset<T extends { createdAt: Date; id: string }>(
  rows: T[],
  opts: { limit?: number; cursor?: string; sort?: "asc" | "desc" },
): { rows: T[]; total: number; nextCursor: string | null } {
  const total = rows.length;
  if (opts.limit === undefined && opts.cursor === undefined) {
    return { rows, total, nextCursor: null };
  }
  const dir = opts.sort === "desc" ? -1 : 1;
  const cmp = (a: T, b: T): number =>
    dir *
    (a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let ordered = [...rows].sort(cmp);
  if (opts.cursor !== undefined) {
    const pos = decodeCursor(opts.cursor);
    const after = { createdAt: pos.createdAt, id: pos.id } as T;
    ordered = ordered.filter((r) => cmp(r, after) > 0);
  }
  const limit = opts.limit ?? ordered.length;
  const page = ordered.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    ordered.length > limit && last
      ? encodeCursor({ createdAt: last.createdAt, id: last.id })
      : null;
  return { rows: page, total, nextCursor };
}

/** UBL-1.1: statuses `POST /tasks/:id/unblock` may land a task in. */
export const UNBLOCK_TARGETS = [
  "pending",
  "pr_open",
  "merged",
  "deployed",
  "released",
] as const;
export type UnblockTarget = (typeof UNBLOCK_TARGETS)[number];

/**
 * Partitions tasks by accountId, preserving each partition's input order, so
 * an unrestricted (admin) whole-table load still resolves every dependency
 * graph within a single account.
 */
function groupByAccount(tasks: Task[]): Map<string, Task[]> {
  const groups = new Map<string, Task[]>();
  for (const t of tasks) {
    const group = groups.get(t.accountId);
    if (group) group.push(t);
    else groups.set(t.accountId, [t]);
  }
  return groups;
}

/**
 * computeBlockedBy over a pool that may span accounts. Each task resolves only
 * within its own account (SSP-6.5); each account's id lookup is built once.
 */
function accountBlockedByResolver(
  pool: Task[],
): (task: Task) => BlockedByEntry[] {
  const resolvers = new Map(
    [...groupByAccount(pool)].map(([accountId, rows]) => [
      accountId,
      blockedByResolver(rows),
    ]),
  );
  const nothingToResolve = blockedByResolver([]);
  return (task) => (resolvers.get(task.accountId) ?? nothingToResolve)(task);
}

/** P2002 = Prisma unique-constraint violation (here: Task.id already exists). */
function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code: string }).code === "P2002"
  );
}

/**
 * A Task augmented with its computed blockedBy array and the derived `state`
 * (classifyTaskState) — the single source the admin UI renders from — and
 * `blockState` (classifyBlockState).
 */
export type TaskWithBlockedBy = Task & {
  blockedBy: BlockedByEntry[];
  /** Always set by TaskService; optional so hand-built test doubles still type. */
  state?: TaskState;
  blockState?: BlockState | null;
};

/** A Task carrying the derived `state` and `blockState`. */
export type TaskWithState = Task & {
  state?: TaskState;
  blockState?: BlockState | null;
};

/** The two derived fields of a task with its `blockedBy` resolved. */
function derivedStates(task: Task, blockedBy: BlockedByEntry[]) {
  const resolved = { ...task, blockedBy };
  return {
    state: classifyTaskState(resolved),
    blockState: classifyBlockState(resolved),
  };
}

/** Attach `blockedBy` and the states derived from it. */
function withBlockedByAndState<T extends Task>(
  task: T,
  blockedBy: BlockedByEntry[],
): T & {
  blockedBy: BlockedByEntry[];
  state: TaskState;
  blockState: BlockState | null;
} {
  return { ...task, blockedBy, ...derivedStates(task, blockedBy) };
}

/**
 * Filters shared by TaskService.listReady() and TaskService.listBlocked(),
 * applied as an in-memory post-filter over the already-resolved
 * ready/blocked array (see listReady()/listBlocked() below) — never folded
 * into the initial findMany(), since both dependency resolution and
 * computeBlockedBy need the unfiltered open tasks and their dependencies (a
 * filtered-out task may still be a dependency of an in-scope task, and must
 * still contribute a blockedBy entry for it).
 *
 * Deliberately excludes status/state/limit/sort/updatedSince/
 * agentScope: the ready/blocked sets' status semantics are structural (see
 * ready.ts / listBlocked()'s doc comment) — status/state itself is never a
 * user-settable narrowing filter here, since it's what defines the ready/
 * blocked set in the first place. Pagination/sort don't apply to these
 * whole-graph convenience endpoints (see docs/task-store.md), and
 * agentId/repos scoping already has its own dedicated parameters mirroring
 * the pre-existing signatures.
 *
 * `hitl` IS included, unlike the structural fields above: computeBlockedBy()
 * already sets a {type:"hitl"} blockedBy entry whenever task.hitl === true
 * (blocked-by.ts:66-68), so narrowing the already-resolved ready/blocked set
 * by task.hitl is a plain equality AND-filter — the same shape as the other
 * fields below (session/source/claimedBy/pr/branch/assignee), not a
 * structural change to which tasks are considered ready/blocked in the
 * first place.
 */
interface TaskListPostFilters {
  session?: string;
  source?: string;
  /** Array-any-match, mirrors buildRepoOrgWhere's `{ repo: { in: repos } }`. */
  repo?: string | string[];
  /** startsWith "<org>/" match, mirrors buildRepoOrgWhere's OR clause. Combines with `repo` via AND. */
  org?: string | string[];
  claimedBy?: string;
  pr?: number;
  branch?: string;
  assignee?: string;
  /** ACM-5.2: owner email, resolved to a principal id and matched on the task's session ownerId. */
  owner?: string;
  /** ACM-8.6: exact match on the ownerId of the task's session. */
  ownerId?: string;
  /** PLU-2.5: exact match on Task.originKind (a registered OriginKind). */
  originKind?: OriginKind;
  /** SCM-2.2: exact match on Task.originRef (cron id for cron tasks). */
  originRef?: string;
  hitl?: boolean;
  /** true: `pr` is set; false: it is not. */
  hasPr?: boolean;
  /** Agent-id any-of post-filter (assignee OR claimedBy), same meaning as TaskListFilters.agentIds. */
  agentIds?: string[];
  /** Id prefix (startsWith) post-filter, same meaning as TaskListFilters.idPrefix. */
  idPrefix?: string;
  /** Case-insensitive title substring post-filter, same meaning as TaskListFilters.q. */
  q?: string;
  /** TaskKind narrowing (TKD-1.1). Note `kind: "prd"` always yields an empty
   * ready set — ready.ts excludes that slice structurally. */
  kind?: TaskKind;
  /** Drop tasks of this kind; ignored when `kind` is set. */
  excludeKind?: TaskKind;
  /** Exact match on Task.blockedReasonCode (an open string). */
  blockedReasonCode?: string;
  /**
   * ACM-7.6 admin narrowing: only tasks whose repo is in this set (empty =
   * none). Same meaning as TaskListFilters.repoIn; ANDed with every other
   * filter.
   */
  repoIn?: string[];
}

/** Filters accepted by TaskService.list. */
/**
 * Admin-only multi-agent visibility scope shared by the list and the single
 * read: a task matches iff its `assignee` is in `agentIds` OR its `repo` is in
 * `repos`. An empty scope matches nothing.
 */
export interface TaskReadScope {
  agentIds: string[];
  repos: string[];
}

export interface TaskListFilters {
  /**
   * One status, or a list matching any of them (`where.status = { in }`).
   * Takes precedence over `state`. A string may be a comma-separated list;
   * every value is validated (400 on an unknown status) by TaskService.list.
   */
  status?: string | string[];
  /** Task id startsWith match (case-sensitive). */
  idPrefix?: string;
  /** Case-insensitive title substring match. */
  q?: string;
  /**
   * High-level lifecycle filter: "open" | "closed" | "in_progress", or the
   * whole-graph "ready" | "blocked" sets (see TaskService.list).
   */
  state?: "open" | "closed" | "in_progress" | "ready" | "blocked";
  source?: string;
  session?: string;
  /**
   * Repo filter. A single string preserves the original exact-match
   * behavior (`where.repo = repo`, unchanged for back-compat); an array
   * matches any repo in the list (`where.repo = { in: repos }` via
   * buildRepoOrgWhere).
   */
  repo?: string | string[];
  /**
   * Org filter — matches any repo whose `org/repo` string starts with
   * `"<org>/"`. Combines with `repo` (both narrow the same AND-scoped
   * result) via buildRepoOrgWhere.
   */
  org?: string | string[];
  assignee?: string;
  claimedBy?: string;
  /**
   * Agent-id any-of filter: a task matches iff its `assignee` OR `claimedBy`
   * is in the list. An empty list matches nothing; undefined is no filter.
   * Narrows only (ANDed with everything else), so it is safe for any token.
   */
  agentIds?: string[];
  pr?: number;
  branch?: string;
  owner?: string;
  ownerId?: string;
  originKind?: OriginKind;
  originRef?: string;
  hitl?: boolean;
  /** `?hasPr=true` → `pr` is set; `?hasPr=false` → `pr` is null. */
  hasPr?: boolean;
  /** TaskKind narrowing (TKD-1.1) — `?kind=dev` / `?kind=prd`. */
  kind?: TaskKind;
  /** Drop tasks of this kind; ignored when `kind` is set. */
  excludeKind?: TaskKind;
  /** Exact match on Task.blockedReasonCode (an open string, e.g. `main_red`). */
  blockedReasonCode?: string;
  /**
   * TPG-1.3: board-column membership, computed server-side so it matches the
   * bucketTaskColumn (task-state.ts) exactly (see columnWhere).
   */
  column?: TaskColumn;
  limit?: number;
  /**
   * Parsed `?fields=` projection (lib/fields-projection.ts). When set, the page
   * query selects only the needed columns and derived fields (blockedBy,
   * owner*) are computed only when requested. Rows come back with the keyset
   * sort fields still present; the route strips them from the output.
   */
  fields?: FieldsProjection;
  /**
   * Opaque keyset cursor (see lib/cursor.ts): return rows strictly after the
   * encoded (createdAt, id) position in the current sort order. Malformed →
   * BadRequestError.
   */
  cursor?: string;
  /** Order results by createdAt. Defaults to "asc" (existing behavior). */
  sort?: "asc" | "desc";
  /**
   * ISO timestamp. Only return tasks with updatedAt >= this value. A
   * conservative pre-filter (not a precise sync anchor) — see
   * planning/task-store-date-filtering/PLAN.md for the root-cause/design
   * rationale. Omitting it preserves current (unfiltered) behavior.
   */
  updatedSince?: string;
  /** SCM-8.3: only tasks with createdAt >= this ISO timestamp (inclusive). */
  createdFrom?: string;
  /** SCM-8.3: only tasks with createdAt <= this ISO timestamp (inclusive). */
  createdTo?: string;
  /**
   * Window anchor lower bound (inclusive): only tasks whose anchor
   * (`completedAt ?? mergedAt ?? startedAt ?? createdAt`) is >= this ISO
   * timestamp. Mirrors the metrics client's taskAnchor/inWindow.
   */
  anchorFrom?: string;
  /** Window anchor upper bound (inclusive): anchor <= this ISO timestamp. */
  anchorTo?: string;
  /**
   * Admin multi-agent visibility scope. A task matches iff its `assignee` is in
   * `agentIds` OR its `repo` is in `repos` (assignee only — not claimedBy,
   * mirroring the principal's agent scope). An empty scope matches nothing. ANDed with every
   * other filter; combines with the agent-scope/repo-org ORs under `where.AND`.
   */
  scope?: TaskReadScope;
  /** ACM-7.6 admin narrowing: only tasks whose repo is in this set (empty = none). ANDed with every other filter. */
  repoIn?: string[];
}

/** Paginated list result from TaskService.list. */
export interface TaskListResult {
  tasks: TaskWithBlockedBy[];
  total: number;
  /** The page size; absent for state=ready|blocked (unpaged unless limit/cursor sent). */
  limit?: number;
  /** Cursor for the next page; null on the last page. TaskService always sets it; test doubles may omit (route coerces to null). */
  nextCursor?: string | null;
  /** Set only when an `owner` filter was sent: whether it resolved to a principal. */
  ownerLookup?: OwnerLookupStatus;
}

/** Result from TaskService.getEvents. */
interface GetTaskEventsResult {
  events: TaskEvent[];
  total: number;
  /** Cursor for the next page; null on the last page. Route coerces undefined to null. */
  nextCursor?: string | null;
}

/**
 * A create/bulk input. `accountId` is optional and always IGNORED by
 * TaskService.create()/bulk(): the account comes from the Principal (scoped)
 * or `TaskCreateOptions.accountOverride` / the account lookup (unscoped).
 */
export type TaskCreateData = Omit<Prisma.TaskCreateInput, "accountId"> & {
  accountId?: string;
};

/** Data a create/bulk caller passes for account resolution. */
export interface TaskCreateOptions {
  /**
   * Admin's explicit `?accountId=` override (edge-parsed from the query
   * string, or an internal caller's already-resolved account); ignored for
   * scoped principals. The only way an unscoped principal names an account:
   * an `accountId` carried on the create input itself is always ignored.
   */
  accountOverride?: string;
  /** Resolves an unscoped create's account by repo when no override is given. */
  accountLookup?: AccountLookup;
  /**
   * bulk() with a caller-owned `tx` only: receives the after-commit work (the
   * onTransition calls for the created rows). The caller runs it once its
   * transaction has committed, and drops it if it rolled back.
   */
  deferAfterCommit?: (run: () => Promise<void>) => void;
}

/** The subset of TaskService the routes depend on. */
export interface TaskServiceLike {
  list(
    principal: Principal,
    filters?: TaskListFilters,
  ): Promise<TaskListResult>;
  /**
   * Resolve an `owner` email filter to `ownerId` once, plus the lookup
   * outcome, so the ready/blocked routes can report `ownerLookup` (their
   * service calls return bare arrays). Optional: without it the route passes
   * `owner` through and listReady/listBlocked resolve it themselves.
   */
  resolveOwner?(filters: { owner?: string; ownerId?: string }): Promise<{
    filters: { ownerId?: string };
    ownerLookup?: OwnerLookupStatus;
  }>;
  listReady(
    principal: Principal,
    filters?: TaskListPostFilters,
  ): Promise<TaskWithState[]>;
  listBlocked(
    principal: Principal,
    sort?: "asc" | "desc",
    filters?: TaskListPostFilters,
    select?: Prisma.TaskSelect,
  ): Promise<TaskWithBlockedBy[]>;
  distinct(
    principal: Principal,
  ): Promise<{ sessions: string[]; repos: string[]; orgs: string[] }>;
  /**
   * Account-scoped, ownership-checked read. Throws NotFoundError (missing or
   * out-of-account) / ForbiddenError (not owned) per assertCanAccessTask.
   */
  get(
    principal: Principal,
    id: string,
    scope?: TaskReadScope,
  ): Promise<TaskWithBlockedBy>;
  create(
    principal: Principal,
    data: TaskCreateData,
    options?: TaskCreateOptions,
  ): Promise<Task>;
  bulk(
    principal: Principal,
    tasks: TaskCreateData[],
    tx?: BulkTxClient,
    options?: TaskCreateOptions,
  ): Promise<{ inserted: number; updated: number; skipped: string[] }>;
  markMergedByPr(
    principal: Principal,
    params: {
      repo: string;
      prNumbers: number[];
      status: ByPrTargetStatus;
      /** ISO timestamp for deployedAt/releasedAt; defaults to now. */
      at?: string;
    },
  ): Promise<MarkMergedByPrResult>;
  update(
    principal: Principal,
    id: string,
    data: Prisma.TaskUpdateInput,
  ): Promise<Task>;
  remove(principal: Principal, id: string): Promise<void>;
  claim(principal: Principal, id: string, claimedBy?: string): Promise<Task>;
  heartbeat(principal: Principal, id: string): Promise<Task>;
  complete(principal: Principal, id: string): Promise<Task>;
  fail(
    principal: Principal,
    id: string,
    reason?: string,
    reasonCode?: string,
  ): Promise<Task>;
  release(principal: Principal, id: string): Promise<Task>;
  recordSkip(principal: Principal, id: string, reason?: string): Promise<Task>;
  resetSkip(principal: Principal, id: string): Promise<Task>;
  unblock(
    principal: Principal,
    id: string,
    opts?: { to?: UnblockTarget },
  ): Promise<Task>;
  /**
   * Cancel a task nobody has started (isUnstartedTask), recording `reason`
   * as its note (patrol-self-cleanup-3.1). 409 (ConflictError) when the task
   * is started, has a PR or is closed; 404 when missing.
   */
  closeUnstarted(
    principal: Principal,
    id: string,
    reason: string,
  ): Promise<Task>;
  /**
   * Record one required-dispatch gate outcome (review-dispatch-gate-3.3):
   * appends a TaskEvent with field "gate" and returns the task. Report mode
   * changes no other state; enforce mode also applies the gate transition
   * (see gate.ts). 404 (NotFoundError) when the task is missing.
   */
  recordGate(
    principal: Principal,
    id: string,
    input: GateOutcomeInput,
    actor: string,
  ): Promise<Task>;
  /**
   * Record a run's closing message (adherence-reasons-5.3): appends one
   * TaskEvent (field "closingMessage") and changes nothing else. 404
   * (NotFoundError) when the task is missing.
   */
  recordClosingMessage(
    principal: Principal,
    id: string,
    input: ClosingMessageInput,
    actor: string,
  ): Promise<Task>;
  getEvents(
    principal: Principal,
    id: string,
    opts?: { limit?: number; cursor?: string },
  ): Promise<GetTaskEventsResult>;
}

/** Task columns an enforce-mode gate call can change; each gets an event row. */
const GATE_TASK_FIELDS = ["status", "blockedReason", "blockedAt"] as const;

/** A transition waiting for its transaction to commit: before, after, method, actor. */
type QueuedTransition = [Task | null, Task, string, string | null, BlockWrite];

/**
 * Prisma rejects a bare JSON `null` for a nullable Json column; it wants
 * `Prisma.DbNull`. Rewrite the explicit-null case (in place) for the
 * dedicated Json column(s) the API lets a caller clear.
 */
function nullJsonToDbNull(data: object): void {
  const d = data as Record<string, unknown>;
  if (d.specComplianceResult === null) d.specComplianceResult = Prisma.DbNull;
}

/**
 * The columns reapStale()'s UPDATE ... RETURNING reports — the only columns
 * that can possibly have changed, since the SET clause touches nothing else.
 */
interface ReapedTaskRow {
  id: string;
  status: Task["status"];
  claimedBy: Task["claimedBy"];
  claimedAt: Task["claimedAt"];
  heartbeatAt: Task["heartbeatAt"];
  startedAt: Task["startedAt"];
}

/** Generic id-collision message for account-scoped callers (SSP-6.5). */
export const TASK_ID_UNAVAILABLE = "task id unavailable";

/**
 * Task.id is a global primary key (Phase 1 limitation), so a create can
 * collide with a task in another account. For an account-scoped (agent) principal any
 * ConflictError is replaced with one fixed body so the response never reveals
 * whether, or in which account, the id exists. Admin principals keep the
 * detailed message, including an admin narrowed by `?accountId=` (keyed on
 * agentId, not accountId, to match the pre-service route behavior).
 */
export async function withGenericIdConflict<T>(
  principal: Principal,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ConflictError && principal.agentId !== null) {
      throw new ConflictError(TASK_ID_UNAVAILABLE);
    }
    throw err;
  }
}

/**
 * For an unscoped principal, resolves the ONE account for the whole call
 * (`options.accountOverride`, else the account lookup by repo) and stamps it
 * on copies, discarding any `accountId` the input carries. Scoped principals
 * pass through unchanged — scopeTaskCreates stamps their own account.
 */
export async function stampCreateAccounts(
  principal: Principal,
  inputs: TaskCreateData[],
  options: TaskCreateOptions,
): Promise<Prisma.TaskCreateInput[]> {
  // Scoped: scopeTaskCreates stamps the principal's own account right after.
  if (principal.accountId !== null) return inputs as Prisma.TaskCreateInput[];
  if (inputs.length === 0) return [];
  const accountId = await resolveCreateAccount(
    null,
    options.accountOverride,
    inputs.map((t) => (t as { repo?: unknown }).repo),
    options.accountLookup,
  );
  return inputs.map((t) => ({ ...t, accountId }));
}

export class TaskService implements TaskServiceLike {
  private queues = new WeakMap<object, QueuedTransition[]>();
  private sessionService: SessionService;

  constructor(
    private prisma: PrismaClient,
    private clock: Clock = SystemClock(),
    // Injected outbound event dispatcher (TSW-1.1). Defaults to a no-op so
    // existing call sites (`new TaskService(prisma)` /
    // `new TaskService(prisma, clock)`) are unaffected. Not yet invoked from
    // any method here — wiring specific task-store events to fire it is
    // future work.
    private webhookDispatcher: WebhookDispatcher = async () => {},
    // POM-1.1: the origin-stamping dependency update() calls on a pr_open
    // transition. Defaults to a real PullRequestService built over the same
    // `prisma`/`clock` — mirrors SessionService's internally-constructed
    // pattern above, so every existing `new TaskService(prisma)` /
    // `new TaskService(prisma, clock)` call site is unaffected. Tests can
    // inject a minimal PrOriginStamper double instead of a full
    // PullRequestServiceLike fake.
    private pullRequestService: PrOriginStamper = new PullRequestService(
      prisma,
      clock,
    ),
    /** ACM-5.2: resolves an `owner` email filter to a principal id. */
    private lookupPrincipal?: PrincipalLookup,
    /**
     * Optional after-commit hook (pipeline-friction 1.3), called once per
     * recorded transition after the update has committed, never inside the
     * transaction. Errors it throws are logged as warnings and swallowed.
     */
    private onTransition?: TransitionCallback<Task>,
  ) {
    this.sessionService = new SessionService(prisma, clock);
  }

  // ─── Reads ─────────────────────────────────────────────────────────────────

  async resolveOwner(filters: { owner?: string; ownerId?: string }): Promise<{
    filters: { ownerId?: string };
    ownerLookup?: OwnerLookupStatus;
  }> {
    return resolveOwnerFilterWithStatus(filters, this.lookupPrincipal);
  }

  /**
   * The GET /tasks read. `filters.state` ready|blocked resolves the whole
   * task graph (listReady/listBlocked), then keyset-pages the result only when
   * `limit`/`cursor` are sent; an `owner` email is resolved once so
   * `ownerLookup` is reported. Every other state (or none) is the paged
   * Prisma-filtered list. `status`, `fields`, `column`, `scope` and the date
   * bounds apply to the paged branch only.
   */
  async list(
    principal: Principal,
    filters: TaskListFilters = {},
  ): Promise<TaskListResult> {
    if (filters.state !== "ready" && filters.state !== "blocked") {
      return this.listPage(
        principal,
        filters.status === undefined
          ? filters
          : { ...filters, status: parseStatusFilter(filters.status) },
      );
    }
    const {
      state,
      owner: ownerRaw,
      ownerId: ownerIdRaw,
      limit,
      cursor,
      sort,
    } = filters;
    // The ready/blocked arrays can't report ownerLookup themselves, so
    // resolve the owner email here and hand them the resolved ownerId.
    let owner = ownerRaw;
    let ownerId = ownerIdRaw;
    let ownerLookup: OwnerLookupStatus | undefined;
    if (ownerRaw !== undefined) {
      const resolved = await this.resolveOwner({
        owner: ownerRaw,
        ownerId: ownerIdRaw,
      });
      owner = undefined;
      ownerId = resolved.filters.ownerId;
      ownerLookup = resolved.ownerLookup;
    }
    const post: TaskListPostFilters = {
      session: filters.session,
      source: filters.source,
      repo: filters.repo,
      org: filters.org,
      claimedBy: filters.claimedBy,
      pr: filters.pr,
      branch: filters.branch,
      assignee: filters.assignee,
      ...(filters.agentIds && filters.agentIds.length > 0
        ? { agentIds: filters.agentIds }
        : {}),
      idPrefix: filters.idPrefix,
      q: filters.q,
      owner,
      ownerId,
      originKind: filters.originKind,
      originRef: filters.originRef,
      hitl: filters.hitl,
      hasPr: filters.hasPr,
      kind: filters.kind,
      excludeKind: filters.excludeKind,
      blockedReasonCode: filters.blockedReasonCode,
      repoIn: filters.repoIn,
    };
    const ownerStatus = ownerLookup !== undefined ? { ownerLookup } : {};
    if (state === "ready") {
      const page = paginateKeyset(await this.listReady(principal, post), {
        limit,
        cursor,
      });
      return {
        // Ready rows carry the states but no blockedBy (they are unblocked by
        // definition) — the response shape predates TaskListResult.
        tasks: page.rows.map((t) => ({
          ...t,
          priority: normalizePriority(t.priority),
        })) as unknown as TaskWithBlockedBy[],
        total: page.total,
        nextCursor: page.nextCursor,
        ...ownerStatus,
      };
    }
    const dir = sort === "desc" ? "desc" : "asc";
    const page = paginateKeyset(
      await this.listBlocked(
        principal,
        sort === "desc" ? "desc" : undefined,
        post,
      ),
      { limit, cursor, sort: dir },
    );
    return {
      tasks: page.rows,
      total: page.total,
      nextCursor: page.nextCursor,
      ...ownerStatus,
    };
  }

  private async listPage(
    principal: Principal,
    rawFilters: TaskListFilters,
  ): Promise<TaskListResult> {
    // Multi-agent scope is admin-only: enforced here, not in the route, so
    // every caller of the service gets the same rule.
    if (rawFilters.scope !== undefined && !isAdmin(principal)) {
      throw new BadRequestError(
        "scopeAgentIds/scopeRepos are admin-token only",
      );
    }
    const { filters, ownerLookup } = await resolveOwnerFilterWithStatus(
      rawFilters,
      this.lookupPrincipal,
    );
    const accountId = principal.accountId;
    const ownerStatus = ownerLookup !== undefined ? { ownerLookup } : {};
    const where: Prisma.TaskWhereInput = {};
    if (Array.isArray(filters.status) && filters.status.length > 0) {
      // status takes precedence over state when both are provided
      where.status =
        filters.status.length === 1
          ? (filters.status[0] as Task["status"])
          : { in: filters.status as Task["status"][] };
    } else if (typeof filters.status === "string" && filters.status) {
      where.status = filters.status as Task["status"];
    } else if (filters.state === "open") {
      where.status = { in: [...OPEN_STATUSES] };
    } else if (filters.state === "closed") {
      where.status = { in: [...CLOSED_STATUSES] };
    } else if (filters.state === "in_progress") {
      where.status = { in: ["in_progress", "pr_open", "approved"] };
    }
    if (filters.source) where.source = filters.source;
    if (filters.idPrefix) where.id = { startsWith: filters.idPrefix };
    if (filters.q) where.title = { contains: filters.q, mode: "insensitive" };
    if (filters.session)
      where.session = { equals: filters.session, mode: "insensitive" };
    if (filters.claimedBy) where.claimedBy = filters.claimedBy;
    if (filters.pr !== undefined) where.pr = filters.pr;
    if (filters.branch !== undefined) where.branch = filters.branch;
    if (filters.hitl !== undefined) where.hitl = filters.hitl;
    if (filters.kind !== undefined) where.kind = filters.kind;
    else if (filters.excludeKind !== undefined)
      where.kind = { not: filters.excludeKind };
    if (filters.blockedReasonCode !== undefined)
      where.blockedReasonCode = filters.blockedReasonCode;
    if (hasOwnerFilter(filters)) {
      // ACM-8.6: the owner is the session's, matched within the task's account.
      const ownerWhere = await sessionOwnerWhere(
        this.prisma,
        filters,
        accountId,
      );
      where.AND = [
        ...(Array.isArray(where.AND)
          ? where.AND
          : where.AND
            ? [where.AND]
            : []),
        ownerWhere,
      ];
    }
    if (filters.originKind !== undefined) where.originKind = filters.originKind;
    if (filters.originRef !== undefined) where.originRef = filters.originRef;
    if (filters.updatedSince) {
      where.updatedAt = { gte: parseUpdatedSince(filters.updatedSince) };
    }
    if (filters.createdFrom || filters.createdTo) {
      where.createdAt = {
        ...(filters.createdFrom
          ? { gte: parseCreatedBound("createdFrom", filters.createdFrom) }
          : {}),
        ...(filters.createdTo
          ? { lte: parseCreatedBound("createdTo", filters.createdTo) }
          : {}),
      };
    }

    // Agent tokens with a repo scope see the OR union of assigned + pool
    // tasks; agents without repos fall back to an assignee-only filter (their
    // own id always wins over a caller-supplied assignee); admin principals
    // use the caller-supplied assignee unrestricted.
    const agentScope = agentScopeFromPrincipal(principal);
    const useAgentScope =
      agentScope !== undefined && agentScope.repos.length > 0;
    if (agentScope && useAgentScope) {
      // Repo-scoped visibility: include tasks explicitly assigned to the agent,
      // OR any task whose repo is in the agent's scope (regardless of assignee).
      // Write access is still enforced separately via requireOwnership.
      where.OR = [
        { assignee: agentScope.agentId },
        { repo: { in: agentScope.repos } },
      ];
    }
    // A ?repo=X or ?assignee=X filter still applies as an additional AND
    // condition on top of agentScope's OR — narrowing an already-visible set
    // is always safe, even though widening it (peeking at an unscoped
    // assignee) is not.
    //
    // A single-string `repo` preserves the original exact-match shape
    // (`where.repo = "org/repo"`) for back-compat with existing callers/
    // tests. Anything else (an array, or an `org` filter) is routed through
    // buildRepoOrgWhere. That fragment can itself carry a top-level `OR` (org
    // matching is `repo: { startsWith }` OR'd across orgs) — spreading it
    // directly onto `where` would silently clobber agentScope's `where.OR`
    // if both are present, so in that case the two OR clauses are combined
    // under `where.AND` instead; otherwise the fragment is spread directly
    // onto `where`, matching the plain `{ repo: { in: [...] } }` /
    // `{ OR: [...] }` shape asserted by the unit tests.
    if (typeof filters.repo === "string") {
      where.repo = filters.repo;
    } else if (filters.repo || filters.org) {
      const repoOrgWhere = buildRepoOrgWhere({
        repos: filters.repo,
        orgs: typeof filters.org === "string" ? [filters.org] : filters.org,
      });
      if ("OR" in repoOrgWhere && where.OR) {
        where.AND = [{ OR: where.OR }, repoOrgWhere];
        where.OR = undefined;
      } else {
        Object.assign(where, repoOrgWhere);
      }
    }
    // Under the agent scope an explicit caller assignee further narrows the
    // already-visible OR set; without repos the token's own agentId wins.
    const assignee = useAgentScope
      ? filters.assignee
      : (principal.agentId ?? filters.assignee);
    if (assignee) where.assignee = assignee;
    if (isAccountScoped(accountId)) where.accountId = accountId;
    if (filters.repoIn) {
      const existingAnd = where.AND
        ? Array.isArray(where.AND)
          ? where.AND
          : [where.AND]
        : [];
      where.AND = [...existingAnd, { repo: { in: filters.repoIn } }];
    }
    if (filters.hasPr !== undefined) {
      // Appended after the repo/org block, which can reassign where.AND.
      // Under AND so it composes with an explicit `pr` filter, not overwrites it.
      where.AND = [
        ...(Array.isArray(where.AND)
          ? where.AND
          : where.AND
            ? [where.AND]
            : []),
        { pr: filters.hasPr ? { not: null } : null },
      ];
    }
    if (filters.anchorFrom || filters.anchorTo) {
      // Appended after the repo/org block, which can reassign where.AND.
      where.AND = [
        ...(Array.isArray(where.AND)
          ? where.AND
          : where.AND
            ? [where.AND]
            : []),
        taskAnchorWhere(filters.anchorFrom, filters.anchorTo),
      ];
    }

    if (filters.scope) {
      const branches: Prisma.TaskWhereInput[] = [];
      if (filters.scope.agentIds.length > 0) {
        branches.push({ assignee: { in: filters.scope.agentIds } });
      }
      if (filters.scope.repos.length > 0) {
        branches.push({ repo: { in: filters.scope.repos } });
      }
      // `OR: []` matches nothing in Prisma, so an empty scope is empty, never everything.
      const existingAnd = where.AND
        ? Array.isArray(where.AND)
          ? where.AND
          : [where.AND]
        : [];
      where.AND = [...existingAnd, { OR: branches }];
    }
    if (filters.agentIds) {
      const existingAnd = where.AND
        ? Array.isArray(where.AND)
          ? where.AND
          : [where.AND]
        : [];
      where.AND = [
        ...existingAnd,
        {
          // An empty list stays empty: `in: []` matches no row, whereas a bare
          // `OR: []` nested under AND is not treated as "match nothing".
          OR: [
            { assignee: { in: filters.agentIds } },
            { claimedBy: { in: filters.agentIds } },
          ],
        },
      ];
    }
    if (filters.column) {
      // ANDed in (never spread onto where.OR/where.AND wholesale) so it can't
      // clobber agentScope's OR or the repo/org fragment. `total` and the
      // page query both see it, so per-column totals are exact.
      const columnWhere = await this.columnWhere(filters.column, accountId);
      const existing = where.AND
        ? Array.isArray(where.AND)
          ? where.AND
          : [where.AND]
        : [];
      where.AND = [...existing, columnWhere];
    }

    const limit = filters.limit ?? 50;
    const sort = filters.sort ?? "asc";

    // The cursor is only a position — never a row lookup — so a deleted or
    // filtered-out cursor row is irrelevant. It is ANDed in (not spread onto
    // where.OR) so it can't clobber agentScope's OR. `total` keeps counting
    // the whole filtered set, so it uses `where` without the cursor clause.
    let pageWhere: Prisma.TaskWhereInput = where;
    if (filters.cursor !== undefined) {
      const existing = where.AND
        ? Array.isArray(where.AND)
          ? where.AND
          : [where.AND]
        : [];
      pageWhere = {
        ...where,
        AND: [...existing, cursorWhere(decodeCursor(filters.cursor), sort)],
      };
    }

    // pageTasks and total run in parallel, outside a $transaction: a batch
    // transaction must get a pool connection within Prisma's 2000ms maxWait,
    // so under pool pressure GET /tasks failed where a plain query would have
    // queued. `total` may be off by a write that lands between the two, which
    // is acceptable for a paged list. Dependencies are looked up afterwards,
    // by id, from the page rows — never by loading the whole table.
    // Fetch limit+1 rows to learn whether another page exists.
    const fields = filters.fields;
    const [fetched, total] = await Promise.all([
      this.prisma.task.findMany({
        where: pageWhere,
        // Projection pushes down to the query; cursor sort fields are always
        // part of `select` (see parseFields).
        ...(fields ? { select: fields.select as Prisma.TaskSelect } : {}),
        orderBy: [{ createdAt: sort }, { id: sort }],
        take: limit + 1,
      }),
      this.prisma.task.count({ where }),
    ]);
    const hasMore = fetched.length > limit;
    const pageTasks = hasMore ? fetched.slice(0, limit) : fetched;
    const last = pageTasks[pageTasks.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursor({ createdAt: last.createdAt, id: last.id })
        : null;

    if (fields) {
      // Derived fields are computed only when requested. Rows carry just the
      // selected columns, hence the cast back to the full row type.
      let rows = pageTasks as unknown as (Task & Partial<SessionOwner>)[];
      if (
        fields.derived.has("owner") ||
        fields.derived.has("ownerId") ||
        fields.derived.has("ownerType")
      ) {
        rows = await withSessionOwners(this.prisma, rows);
      }
      if (
        ["blockedBy", "state", "blockState"].some((f) => fields.derived.has(f))
      ) {
        const projDepIds = [
          ...new Set(rows.flatMap((t) => dependencyIds(t.dependencies))),
        ];
        const projDeps = projDepIds.length
          ? await this.prisma.task.findMany({
              where: { id: { in: projDepIds } },
            })
          : [];
        const blockedByOf = accountBlockedByResolver(projDeps);
        rows = rows.map((t) =>
          withBlockedByAndState(t, blockedByOf(t)),
        ) as typeof rows;
      }
      return {
        tasks: rows as unknown as TaskWithBlockedBy[],
        total,
        limit,
        nextCursor,
        ...ownerStatus,
      };
    }

    const depIds = [
      ...new Set(pageTasks.flatMap((t: Task) => dependencyIds(t.dependencies))),
    ];
    const allTasks = depIds.length
      ? await this.prisma.task.findMany({ where: { id: { in: depIds } } })
      : [];

    // Dependencies only ever resolve within the dependent's own account —
    // a same-id row in another account must never satisfy (or even
    // describe) the dependency (SSP-6.5).
    // ACM-8.6: owners come from the sessions, resolved in one batched query.
    const pageWithOwners = await withSessionOwners(this.prisma, pageTasks);
    const blockedByOf = accountBlockedByResolver(allTasks);
    const tasks: TaskWithBlockedBy[] = pageWithOwners.map((t) =>
      withBlockedByAndState(t, blockedByOf(t)),
    );

    return { tasks, total, limit, nextCursor, ...ownerStatus };
  }

  /**
   * Prisma where-fragment selecting exactly the tasks task-state.ts's
   * bucketTaskColumn places in
   * `column`. Precedence mirrors it: closed → kind initiative/idea → blocked
   * (status blocked | hitl | unmet dependency | joined PR blocked) →
   * in-flight → unclaimed pending.
   *
   * Two of the blocked signals are not columns on Task, so they are resolved
   * up front and fed in as id / (repo, pr) lists: unmet dependencies (via
   * computeBlockedBy, within each task's own account) and PullRequest.blocked
   * (joined on repo + prNumber, as the board does).
   */
  private async columnWhere(
    column: TaskColumn,
    accountId?: string | null,
  ): Promise<Prisma.TaskWhereInput> {
    const open: Prisma.TaskWhereInput = {
      status: { notIn: [...CLOSED_STATUSES] },
    };
    if (column === "planning") return { AND: [open, { kind: "initiative" }] };
    if (column === "ideas") return { AND: [open, { kind: "idea" }] };

    const accountWhere: Prisma.TaskWhereInput = isAccountScoped(accountId)
      ? { accountId }
      : {};
    const withDeps = await this.prisma.task.findMany({
      where: {
        ...accountWhere,
        ...open,
        dependencies: { isEmpty: false },
      },
    });
    const depIds = [
      ...new Set(withDeps.flatMap((t: Task) => dependencyIds(t.dependencies))),
    ];
    const depRows = depIds.length
      ? await this.prisma.task.findMany({ where: { id: { in: depIds } } })
      : [];
    const blockedByOf = accountBlockedByResolver(depRows);
    const depBlockedIds = withDeps
      .filter((t: Task) => blockedByOf(t).some((b) => b.type === "dependency"))
      .map((t: Task) => t.id);

    const blockedPrs = await this.prisma.pullRequest.findMany({
      where: {
        blocked: true,
        ...(isAccountScoped(accountId) ? { accountId } : {}),
      },
      select: { repo: true, prNumber: true, accountId: true },
    });

    const isBlocked: Prisma.TaskWhereInput = {
      OR: [
        { status: "blocked" },
        { hitl: true },
        ...(depBlockedIds.length ? [{ id: { in: depBlockedIds } }] : []),
        ...blockedPrs.map((p) => ({
          accountId: p.accountId,
          repo: p.repo,
          pr: p.prNumber,
        })),
      ],
    };
    // The exact complement of isBlocked. Not `NOT: isBlocked`: hitl, pr and
    // repo are nullable and SQL's NOT(NULL = x) is NULL, which would silently
    // drop every task with a null hitl/pr from the non-blocked columns.
    const notBlocked: Prisma.TaskWhereInput = {
      AND: [
        { status: { not: "blocked" } },
        { OR: [{ hitl: null }, { hitl: false }] },
        ...(depBlockedIds.length ? [{ id: { notIn: depBlockedIds } }] : []),
        ...blockedPrs.map((p) => ({
          OR: [
            { pr: null },
            { pr: { not: p.prNumber } },
            { repo: null },
            { repo: { not: p.repo } },
            { accountId: { not: p.accountId } },
          ],
        })),
      ],
    };
    // kind is non-nullable (default dev), so notIn needs no null branch.
    const board: Prisma.TaskWhereInput = {
      AND: [open, { kind: { notIn: ["initiative", "idea"] } }],
    };
    if (column === "blocked") return { AND: [board, isBlocked] };
    if (column === "in_progress") {
      return {
        AND: [
          board,
          notBlocked,
          { status: { in: ["in_progress", "pr_open", "approved"] } },
        ],
      };
    }
    // queued: pending and unclaimed. ("claimed" pending tasks have their own
    // bucket; no other open status can fall through to "queued".)
    return {
      AND: [board, notBlocked, { status: "pending", claimedBy: null }],
    };
  }

  /**
   * Ready tasks: status === "pending" AND all dependency IDs resolve to tasks
   * with a satisfied status. Ports resolveReadyTasks from store.ts.
   *
   * The task-store has no GitHub access, so cross-branch pr_open deps are never
   * treated as merged (isPrMerged resolves to false).
   *
   * When `repos` is provided (repo-scoped agent token), unassigned pool tasks
   * whose repo is in the repos list are also included.
   *
   * `filters` (session/source/repo/org/claimedBy/pr/branch/assignee) is
   * applied as an additional AND condition, strictly *after*
   * resolveReadyTasks() has resolved the graph — see TaskListPostFilters'
   * doc comment for why this can't be folded into the initial findMany().
   * repo/org matching mirrors buildRepoOrgWhere's semantics (array-any-match
   * for repo; startsWith "<org>/" for org; AND between the two), just
   * evaluated in-memory against already-resolved Task objects rather than
   * built as a Prisma where-clause.
   *
   * Tasks are returned in ascending createdAt order (oldest first) to ensure
   * deterministic selection regardless of insertion order.
   */
  async listReady(
    principal: Principal,
    rawFilters?: TaskListPostFilters,
  ): Promise<TaskWithState[]> {
    const { agentId, repos, accountId } = taskReadScope(principal);
    const filters = rawFilters
      ? await resolveOwnerFilter(rawFilters, this.lookupPrincipal)
      : undefined;
    // Load the open tasks of the caller's account (or of every account, for
    // an unrestricted admin caller) plus the tasks they depend on, then filter
    // the result set to the caller's agent if one is specified. The accountId
    // filter is applied BEFORE resolution (SSP-6.5) — and an unrestricted load
    // is still resolved per account — so one tenant's task ids can never
    // satisfy another tenant's dependencies or same-branch exclusivity check.
    const tasks = await this.findOpenTasks(accountId, "asc");
    const dependencies = await this.findDependencies(tasks, accountId);
    const readyState = new Map<string, ReturnType<typeof derivedStates>>();
    const pool = [...tasks, ...dependencies];
    for (const accountTasks of groupByAccount(pool).values()) {
      const blockedByOf = blockedByResolver(accountTasks);
      const accountReady = await resolveReadyTasks(
        accountTasks,
        async () => false,
        () => this.clock.now(),
      );
      for (const t of accountReady) {
        // Same classifiers as every other task read, so the states here can
        // never disagree with GET /tasks or GET /tasks/:id.
        readyState.set(t.id, derivedStates(t as Task, blockedByOf(t)));
      }
    }
    // Re-derive from `tasks` to keep the global ascending createdAt order.
    const ready: TaskWithState[] = tasks.flatMap((t) => {
      const states = readyState.get(t.id);
      return states ? [{ ...t, ...states }] : [];
    });
    const scoped = agentId
      ? ready.filter(
          (t) =>
            t.assignee === agentId ||
            (repos !== undefined &&
              t.assignee === null &&
              t.repo !== null &&
              repos.includes(t.repo)),
        )
      : ready;
    const effective = effectiveFilters(agentId, repos, filters);
    const matched = effective
      ? scoped.filter((t) => matchesTaskFilters(t, effective))
      : scoped;
    return this.withOwnersFiltered(matched, filters);
  }

  /**
   * Blocked tasks: status === "blocked" OR (status is open/non-terminal AND
   * blockedBy.length > 0).
   *
   * Captures explicitly blocked tasks, HITL-gated tasks, and dep-blocked tasks
   * at any non-terminal status (pending, in_progress, pr_open, approved) — not
   * just "pending". A task can be claimed and moved to in_progress/pr_open
   * while still hitl-gated (dispatch's resolveReadyTasks already excludes
   * hitl:true tasks regardless of status), so listBlocked must surface that
   * signal at any open status too, not silently drop it. Terminal statuses
   * (CLOSED_STATUSES) are always excluded even if blockedBy is non-empty.
   *
   * Loads the open tasks plus the tasks they depend on, so computeBlockedBy can
   * resolve all dependency IDs; closed history nothing depends on is not read.
   *
   * Agent tokens are scoped to their own tasks: pass agentId to filter by assignee.
   *
   * `filters` (session/source/repo/org/claimedBy/pr/branch/assignee) is
   * applied as an additional AND condition, strictly *after* the dependency
   * graph is loaded and computeBlockedBy has resolved it — see
   * TaskListPostFilters' doc comment for why this can't be folded into the
   * initial findMany(). repo/org matching mirrors buildRepoOrgWhere's
   * semantics (array-any-match for repo; startsWith "<org>/" for org; AND
   * between the two), just evaluated in-memory against already-resolved Task
   * objects rather than built as a Prisma where-clause.
   */
  async listBlocked(
    principal: Principal,
    sort?: "asc" | "desc",
    rawFilters?: TaskListPostFilters,
    select?: Prisma.TaskSelect,
  ): Promise<TaskWithBlockedBy[]> {
    const { agentId, repos, accountId } = taskReadScope(principal);
    const filters = rawFilters
      ? await resolveOwnerFilter(rawFilters, this.lookupPrincipal)
      : undefined;
    // accountId narrows the graph BEFORE computeBlockedBy (SSP-6.5); an
    // unrestricted load still resolves each task within its own account.
    // `select` narrows the columns read (every open task is loaded, so a
    // caller that needs a few columns should not pay for every text column).
    // It must name everything the dependency graph, the post-filters and the
    // caller read: id, accountId, status, session, repo, branch, pr, kind,
    // hitl, dependencies, claimedBy, assignee, source, originKind/Ref, title,
    // blockedReason, blockedReasonCode, releasedAt, deployedAt, createdAt.
    const tasks = await this.findOpenTasks(accountId, sort ?? "asc", select);
    const dependencies = await this.findDependencies(tasks, accountId, select);
    const blockedByOf = accountBlockedByResolver([...tasks, ...dependencies]);
    const useRepoScope =
      agentId !== undefined && repos !== undefined && repos.length > 0;
    const effective = effectiveFilters(agentId, repos, filters);
    const blocked = tasks
      .map((t: Task) => withBlockedByAndState(t, blockedByOf(t)))
      .filter((t: TaskWithBlockedBy) => {
        if (agentId) {
          const ownedByAssignee = t.assignee === agentId;
          const inRepoScope =
            useRepoScope && t.repo !== null && repos?.includes(t.repo);
          if (!ownedByAssignee && !inRepoScope) return false;
        }
        if (effective && !matchesTaskFilters(t, effective)) return false;
        // status "blocked" always carries its own blockedBy entry.
        return t.blockedBy.length > 0;
      });
    return this.withOwnersFiltered(blocked, filters);
  }

  /** Every non-closed task the account scope can see, in createdAt order. */
  private async findOpenTasks(
    accountId: string | null | undefined,
    order: "asc" | "desc",
    select?: Prisma.TaskSelect,
  ): Promise<Task[]> {
    return (await this.prisma.task.findMany({
      where: {
        ...(isAccountScoped(accountId) ? { accountId } : {}),
        status: { notIn: [...CLOSED_STATUSES] },
      },
      orderBy: { createdAt: order },
      ...(select ? { select } : {}),
    })) as Task[];
  }

  /**
   * The tasks `tasks` depend on that are not among them (closed ones, when
   * `tasks` is the open set). For dependency lookup only, never for results.
   */
  private async findDependencies(
    tasks: Task[],
    accountId: string | null | undefined,
    select?: Prisma.TaskSelect,
  ): Promise<Task[]> {
    const loaded = new Set(tasks.map((t) => t.id));
    const missing = [
      ...new Set(tasks.flatMap((t) => dependencyIds(t.dependencies))),
    ].filter((id) => !loaded.has(id));
    if (missing.length === 0) return [];
    return (await this.prisma.task.findMany({
      where: {
        id: { in: missing },
        ...(isAccountScoped(accountId) ? { accountId } : {}),
      },
      ...(select ? { select } : {}),
    })) as Task[];
  }

  /**
   * ACM-8.6: fill owner/ownerId/ownerType on the rows from their sessions (one
   * batched query), then apply an owner/ownerId filter against those owners.
   */
  private async withOwnersFiltered<T extends Task>(
    rows: T[],
    filters?: { ownerId?: string },
  ): Promise<T[]> {
    const withOwners = await withSessionOwners(this.prisma, rows);
    const f = filters ?? {};
    return (
      hasOwnerFilter(f)
        ? withOwners.filter((t) => ownerMatches(t as SessionOwner, f))
        : withOwners
    ) as T[];
  }

  async distinct(
    principal: Principal,
  ): Promise<{ sessions: string[]; repos: string[]; orgs: string[] }> {
    const { agentId, repos: scopeRepos, accountId } = taskReadScope(principal);
    const useRepoScope =
      agentId !== undefined &&
      scopeRepos !== undefined &&
      scopeRepos.length > 0;
    let where: Prisma.TaskWhereInput = {};
    if (agentId) {
      where = useRepoScope
        ? { OR: [{ assignee: agentId }, { repo: { in: scopeRepos } }] }
        : { assignee: agentId };
    }
    if (isAccountScoped(accountId)) where = { ...where, accountId };
    const rows = await this.prisma.task.findMany({
      where,
      select: { session: true, repo: true },
    });
    const sessions = [
      ...new Set(
        rows.map((r) => r.session).filter((s): s is string => s !== null),
      ),
    ]
      .sort()
      .slice(0, 100);
    const repos = [
      ...new Set(
        rows.map((r) => r.repo).filter((r): r is string => r !== null),
      ),
    ]
      .sort()
      .slice(0, 100);
    // Derived from the same (already-capped) repos list — the "org" segment
    // is whatever precedes the first `/` in each `org/repo` string. A repo
    // string with no `/` has no org segment and is skipped.
    const orgs = [
      ...new Set(
        repos
          .filter((r) => r.includes("/"))
          .map((r) => r.split("/", 1)[0] as string),
      ),
    ].sort();
    return { sessions, repos, orgs };
  }

  /**
   * The bare task row for `id`, account-scoped and ownership-checked for
   * `principal` (see get()). The shared first step of every single-record op.
   * STI-1.3: ids resolve case-insensitively (backed by STI-1.1's lower(id)
   * unique index, so at most one row can match); callers use the returned
   * row's canonical `id` for any follow-up write.
   */
  private async loadAccessible(
    principal: Principal,
    id: string,
  ): Promise<Task> {
    const accountId = principal.accountId;
    // A row in another account reads as missing (filtered in the query).
    const task = await this.prisma.task.findFirst({
      where: {
        id: { equals: id, mode: "insensitive" },
        ...(isAccountScoped(accountId) ? { accountId } : {}),
      },
    });
    if (!task) throw new NotFoundError("task not found");
    assertCanAccessTask(principal, task);
    return task;
  }

  /**
   * Account-scoped, ownership-checked read (SSP-6.5). A task outside the
   * principal's account reads as missing (NotFoundError), never forbidden, so
   * its existence isn't revealed; a task in scope but not owned is a
   * ForbiddenError. SYSTEM_PRINCIPAL is unrestricted.
   */
  async get(
    principal: Principal,
    id: string,
    scope?: TaskReadScope,
  ): Promise<TaskWithBlockedBy> {
    // Same admin-only rule as the list's scope, enforced here for every caller.
    if (scope !== undefined && !isAdmin(principal)) {
      throw new BadRequestError(
        "scopeAgentIds/scopeRepos are admin-token only",
      );
    }
    const task = await this.loadAccessible(principal, id);
    // Out of scope reads as the same not-found as a missing task. An empty
    // scope matches nothing (mirrors the list's `OR: []`).
    if (
      scope !== undefined &&
      !(
        (task.assignee !== null && scope.agentIds.includes(task.assignee)) ||
        (task.repo !== null && scope.repos.includes(task.repo))
      )
    ) {
      throw new NotFoundError("task not found");
    }
    // Scope the dependency lookup to only the IDs this task depends on —
    // avoids a full-table scan when GET /tasks/:id is called frequently.
    const allTasks = task.dependencies?.length
      ? await this.prisma.task.findMany({
          where: {
            id: { in: dependencyIds(task.dependencies) },
            accountId: task.accountId,
          },
        })
      : [];
    const withOwner = await withSessionOwner(this.prisma, task);
    return withBlockedByAndState(withOwner, computeBlockedBy(task, allTasks));
  }

  // ACM-8.6: single-task responses carry the owner of the task's session.
  /**
   * The repo must be inside the principal's scope (400), a no-access agent
   * cannot create (403), and an account-scoped principal's account is
   * stamped over whatever the body carries. An unrestricted principal's
   * account is the `options.accountOverride`, else resolved by repo via
   * the account lookup (422 when unclear, 503 on a failed lookup) — never
   * taken from the input. An account-scoped principal's ConflictError is
   * masked as a generic "task id unavailable".
   */
  async create(
    principal: Principal,
    input: TaskCreateData,
    options: TaskCreateOptions = {},
  ): Promise<Task> {
    return withGenericIdConflict(principal, async () => {
      const [stamped] = await stampCreateAccounts(principal, [input], options);
      const [scoped] = scopeTaskCreates(principal, [
        stamped as Prisma.TaskCreateInput,
      ]);
      return withSessionOwner(
        this.prisma,
        await this.createRow(scoped as Prisma.TaskCreateInput),
      );
    });
  }

  async update(
    principal: Principal,
    id: string,
    data: Prisma.TaskUpdateInput,
  ): Promise<Task> {
    const task = await this.loadAccessible(principal, id);
    assertCanUpdateTaskFields(principal, data as Record<string, unknown>);
    if (principal.agentId !== null) {
      // Only admin/system callers may move a task between accounts.
      if ("accountId" in data) {
        throw new BadRequestError("agent tokens cannot set 'accountId'");
      }
      // Prevent agent tokens from reassigning tasks outside their ownership
      // scope. Only force-assign when the acting agent is the explicit
      // assignee or claimedBy. Skip when access is purely via repo scope — the
      // task may belong to a different agent and we must not silently steal it.
      if (
        task.assignee !== null &&
        (task.assignee === principal.agentId ||
          task.claimedBy === principal.agentId)
      ) {
        data = { ...data, assignee: principal.agentId };
      }
    }
    return withSessionOwner(this.prisma, await this.updateRow(task.id, data));
  }

  /**
   * An agent principal's claimedBy is pinned to its own agentId (the argument
   * is ignored); an admin/system principal must supply `claimedBy`.
   */
  async claim(
    principal: Principal,
    id: string,
    claimedBy?: string,
  ): Promise<Task> {
    const task = await this.loadAccessible(principal, id);
    const claimer = principal.agentId ?? claimedBy;
    if (typeof claimer !== "string" || !claimer) {
      throw new BadRequestError("claimedBy is required");
    }
    return withSessionOwner(this.prisma, await this.claimRow(task.id, claimer));
  }

  async heartbeat(principal: Principal, id: string): Promise<Task> {
    const task = await this.loadAccessible(principal, id);
    return withSessionOwner(this.prisma, await this.heartbeatRow(task.id));
  }

  async complete(principal: Principal, id: string): Promise<Task> {
    const task = await this.loadAccessible(principal, id);
    return withSessionOwner(this.prisma, await this.completeRow(task.id));
  }

  async fail(
    principal: Principal,
    id: string,
    reason?: string,
    reasonCode?: string,
  ): Promise<Task> {
    const task = await this.loadAccessible(principal, id);
    return withSessionOwner(
      this.prisma,
      await this.failRow(task.id, reason, reasonCode),
    );
  }

  async release(principal: Principal, id: string): Promise<Task> {
    const task = await this.loadAccessible(principal, id);
    return withSessionOwner(this.prisma, await this.releaseRow(task.id));
  }

  async recordSkip(
    principal: Principal,
    id: string,
    reason?: string,
  ): Promise<Task> {
    const task = await this.loadAccessible(principal, id);
    return withSessionOwner(
      this.prisma,
      await this.recordSkipRow(task.id, reason),
    );
  }

  /**
   * Bulk-reset stale in_progress claims back to pending (StaleClaimReaper's
   * task half; TCS-1.3 / SRB-1.1). A claim is stale when its heartbeatAt is
   * older than `cutoffIso`, or — never having beaten — its claimedAt is.
   * System-only: requires the unrestricted principal.
   *
   * Everything runs in ONE transaction so no row can be claimed or change
   * shape mid-reap: pre-select the candidates (the audit "before"),
   * `UPDATE ... RETURNING` the same rows (the claim-reset "after"), then per
   * reaped row feed the reason-aware skip-streak counter recordSkip() uses
   * (`computeSkipStreak` with `NO_PROGRESS_SKIP_REASON`) and write the TaskEvent
   * audit rows via `writeTaskEvents` (method "reap", no actor, stamped `at`).
   * Transitions fire to `onTransition` only after the commit.
   *
   * Returns the number of tasks reaped.
   */
  async reapStale(
    principal: Principal,
    cutoffIso: string,
    at: string,
  ): Promise<number> {
    if (!isAdmin(principal)) {
      throw new ForbiddenError("reapStale requires an unrestricted principal");
    }
    return this.transact(async (tx) => {
      const staleTasks = await tx.task.findMany({
        where: {
          status: "in_progress",
          OR: [
            { heartbeatAt: { not: null, lt: cutoffIso } },
            { heartbeatAt: null, claimedAt: { not: null, lt: cutoffIso } },
          ],
        },
      });

      if (staleTasks.length === 0) return 0;

      const beforeById = new Map<string, Task>(
        staleTasks.map((task) => [task.id, task]),
      );

      const reapedTasks = await tx.$queryRaw<ReapedTaskRow[]>`
        UPDATE "Task"
        SET status = 'pending',
            "claimedBy" = NULL,
            "claimedAt" = NULL,
            "heartbeatAt" = NULL,
            "startedAt" = NULL,
            "updatedAt" = now()
        WHERE status = 'in_progress'
          AND (
            ("heartbeatAt" IS NOT NULL AND "heartbeatAt" < ${cutoffIso})
            OR
            ("heartbeatAt" IS NULL AND "claimedAt" IS NOT NULL AND "claimedAt" < ${cutoffIso})
          )
        RETURNING id, status, "claimedBy", "claimedAt", "heartbeatAt", "startedAt"
      `;

      for (const returned of reapedTasks) {
        const before = beforeById.get(returned.id) ?? null;
        // RETURNING only reports the 5 SET columns, not the full Task shape —
        // computeTaskTransitionDiff diffs every TASK_AUDITED_FIELDS entry, so
        // a bare `returned` would read `undefined` for every other field and
        // misreport them as changed. Overlay the returned columns onto the
        // full `before` row: untouched fields compare equal.
        let after: Task = before
          ? { ...before, ...returned }
          : ({ ...returned } as Task);

        // SRB-1.1: the same reason-aware skip streak recordSkip() uses, with
        // the fixed reason NO_PROGRESS_SKIP_REASON. `skipCountUpdate` is an
        // atomic `{ increment: 1 }` (or a literal 1 on reset) so a concurrent
        // recordSkip() can't lost-update this write under Read Committed.
        const streak = computeSkipStreak(
          {
            skipCount: before?.skipCount ?? 0,
            lastSkipReason: before?.lastSkipReason ?? null,
          },
          NO_PROGRESS_SKIP_REASON,
        );
        const skipData: Prisma.TaskUpdateInput = {
          skipCount: streak.skipCountUpdate,
          lastSkippedAt: at,
          lastSkipReason: streak.lastSkipReason,
        };
        if (streak.blocked) {
          skipData.status = "blocked";
          skipData.blockedReason = streak.blockedReason;
          // The reaped task was in_progress, so this enters `blocked`.
          skipData.blockedAt = at;
        }
        const skipUpdated = await tx.task.update({
          where: { id: returned.id },
          data: skipData,
        });
        after = { ...after, ...skipUpdated };

        await writeTaskEvents(tx, before, after, "reap", null, at);
        this.queueTransition(
          tx,
          before,
          after,
          "reap",
          null,
          blockWrite(skipData),
        );
      }

      return reapedTasks.length;
    }, WEBHOOK_TX_OPTIONS);
  }

  async resetSkip(principal: Principal, id: string): Promise<Task> {
    const task = await this.loadAccessible(principal, id);
    return withSessionOwner(this.prisma, await this.resetSkipRow(task.id));
  }

  async unblock(
    principal: Principal,
    id: string,
    opts: { to?: UnblockTarget } = {},
  ): Promise<Task> {
    const task = await this.loadAccessible(principal, id);
    return withSessionOwner(this.prisma, await this.unblockRow(task.id, opts));
  }

  /**
   * Cancel a task nobody has started, for a patrol whose finding is gone
   * (patrol-self-cleanup-3.1). The row is locked (SELECT ... FOR UPDATE) and
   * re-read before isUnstartedTask decides, so a concurrent claim either
   * lands first (this call then 409s) or waits and finds the task cancelled
   * (claim's conditional UPDATE then 409s): a claimed task is never cancelled.
   * Sets status `cancelled`, `cancelledAt` and `note` = reason, with a
   * TaskEvent (method "closeUnstarted") and the task.write webhook.
   */
  async closeUnstarted(
    principal: Principal,
    id: string,
    reason: string,
  ): Promise<Task> {
    const { id: taskId } = await this.loadAccessible(principal, id);
    const now = this.clock.now().toISOString();
    const task = await this.transact(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`;
      const before = await tx.task.findUnique({ where: { id: taskId } });
      if (!before) throw new NotFoundError("task not found");
      if (!isUnstartedTask(before)) {
        throw new ConflictError(
          "task has been started, has a PR or is closed; it is left unchanged",
        );
      }
      const after = await tx.task.update({
        where: { id: taskId },
        data: {
          status: "cancelled",
          cancelledAt: now,
          note: reason,
          blockedReasonCode: null,
        },
      });
      await this.recordTaskTransition(
        tx,
        before,
        after,
        "closeUnstarted",
        principal.agentId ?? "system",
        NO_BLOCK_WRITE,
      );
      await this.webhookDispatcher("task.write", [after]);
      return after;
    }, WEBHOOK_TX_OPTIONS);
    return withSessionOwner(this.prisma, task);
  }

  /**
   * Record a required-dispatch gate outcome as one TaskEvent row
   * (`field: "gate"`, `newValue` = gateEventValue(input)). `report` mode is
   * the event alone. `enforce` mode applies computeGateTransition() through
   * the regular blocking columns, with the consecutive-miss count derived
   * from this task's earlier gate events, all in one transaction with the
   * event writes. The task row is locked (SELECT ... FOR UPDATE) first so
   * concurrent gate calls on one task serialize and none loses a miss:
   *   - first dev-task miss: blocked=true + blockedReason `gate: ...` +
   *     blockedAt on the task's PullRequest (task.pr + repo + account). A task
   *     with no PR yet has nowhere to block: only the events change.
   *   - second consecutive miss: status 'blocked' + blockedReason + blockedAt
   *     on the task (a closed task keeps its status) and the same on the PR.
   *   - pass: clears the PR's block only when its blockedReason starts with
   *     `gate:`.
   *   - a `review` first miss has no task-level state (reviewState lives on
   *     the PR; use POST /prs/:id/gate).
   * Mirrors PullRequestService.recordGate().
   */
  async recordClosingMessage(
    principal: Principal,
    requestedId: string,
    input: ClosingMessageInput,
    actor: string,
  ): Promise<Task> {
    const { id } = await this.loadAccessible(principal, requestedId);
    return await this.transact(async (tx) => {
      const found = await tx.task.findUnique({ where: { id } });
      if (!found) throw new NotFoundError("task not found");
      await tx.taskEvent.create({
        data: {
          taskId: id,
          field: CLOSING_MESSAGE_EVENT_FIELD,
          oldValue: null,
          newValue: closingMessageEventValue(input),
          actor,
          method: CLOSING_MESSAGE_EVENT_METHOD,
          at: this.clock.now().toISOString(),
        },
      });
      return found;
    });
  }

  async recordGate(
    principal: Principal,
    requestedId: string,
    input: GateOutcomeInput,
    actor: string,
  ): Promise<Task> {
    const { id } = await this.loadAccessible(principal, requestedId);
    // The PR-side block writes, reported to the PR's callback after commit.
    const prWrites: [
      before: PullRequest,
      after: PullRequest,
      write: BlockWrite,
    ][] = [];
    const task = await this.transact(async (tx) => {
      const enforce = input.mode === "enforce";
      if (enforce) {
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "Task" WHERE id = ${id} FOR UPDATE
        `;
        if (locked.length === 0) throw new NotFoundError("task not found");
      }
      const found = await tx.task.findUnique({ where: { id } });
      if (!found) throw new NotFoundError("task not found");
      const at = this.clock.now().toISOString();
      // Derived before this call's own event is written.
      const priorMisses = enforce
        ? consecutiveGateMisses(
            await tx.taskEvent.findMany({
              where: {
                taskId: id,
                field: GATE_EVENT_FIELD,
                method: GATE_EVENT_METHOD,
              },
              orderBy: [{ at: "desc" }, { createdAt: "desc" }, { id: "desc" }],
              take: GATE_EVENT_LOOKBACK,
              select: { newValue: true },
            }),
          )
        : 0;
      await tx.taskEvent.create({
        data: {
          taskId: id,
          field: GATE_EVENT_FIELD,
          oldValue: null,
          newValue: gateEventValue(input),
          actor,
          method: GATE_EVENT_METHOD,
          at,
        },
      });
      if (!enforce) return found;

      // The response carries the derived count as `gateMissCount` (the
      // column is no longer written); the agent's reaction reads it.
      const gateMissCount = gateMissCountAfter(input.outcome, priorMisses);
      const t = computeGateTransition({
        phase: input.phase,
        outcome: input.outcome,
        missing: input.missing,
        consecutiveMisses: priorMisses,
      });
      if (t.action === "none" || t.action === "withdraw-review") {
        return { ...found, gateMissCount };
      }

      let after = found;
      if (
        t.action === "block" &&
        !(CLOSED_STATUSES as readonly string[]).includes(found.status)
      ) {
        const blockData = {
          status: "blocked" as const,
          blockedReason: t.reason,
          blockedAt: at,
        };
        after = await tx.task.update({ where: { id }, data: blockData });
        this.queueTransition(
          tx,
          found,
          after,
          "recordGate",
          actor,
          blockWrite(blockData),
        );
        for (const change of gateFieldChanges(found, after, GATE_TASK_FIELDS)) {
          await tx.taskEvent.create({
            data: {
              taskId: id,
              ...change,
              actor,
              method: GATE_EVENT_METHOD,
              at,
            },
          });
        }
      }

      // The PR-side block: set on a dev-task first miss or any later miss,
      // cleared on a pass (only when a gate wrote it).
      if (found.repo && found.pr !== null) {
        const pr = await tx.pullRequest.findUnique({
          where: {
            accountId_repo_prNumber: {
              accountId: found.accountId,
              repo: found.repo,
              prNumber: found.pr,
            },
          },
        });
        if (pr) {
          const data = gatePrBlockChange(pr, t, at);
          if (data) {
            const prAfter = await tx.pullRequest.update({
              where: { id: pr.id },
              data,
            });
            prWrites.push([pr, prAfter, blockWrite(data)]);
            for (const change of gateFieldChanges(
              pr,
              prAfter,
              GATE_PR_BLOCK_FIELDS,
            )) {
              await tx.pullRequestEvent.create({
                data: {
                  prRecordId: pr.id,
                  ...change,
                  actor,
                  method: GATE_EVENT_METHOD,
                  at,
                },
              });
            }
          }
        }
      }
      return { ...after, gateMissCount };
    }, WEBHOOK_TX_OPTIONS);
    for (const [before, after, write] of prWrites) {
      await this.pullRequestService.fireBlockTransition?.(
        before,
        after,
        "recordGate",
        actor,
        write,
      );
    }
    return withSessionOwner(this.prisma, task);
  }

  // ─── Writes ────────────────────────────────────────────────────────────────

  /**
   * Wrapped in a $transaction so a non-blank `data.session` upserts the
   * corresponding Session row (create-if-missing, un-archive-on-write —
   * see SessionService.upsert()) atomically with the task create. A blank
   * session (null/undefined/whitespace-only) is a no-op for the Session
   * table, so this is functionally unchanged for callers not using session.
   */
  private async createRow(input: Prisma.TaskCreateInput): Promise<Task> {
    assertTaskSize(input);
    const data = this.withCronSession(
      this.withDefaultPriority(
        this.withBlockedAtOnCreate(dropOwnerInput(input)),
      ),
    );
    nullJsonToDbNull(data);
    const created = await this.prisma.$transaction(async (tx) => {
      let task: Task;
      await this.assertNoCaseOnlyIdCollision(tx, data.id);
      try {
        task = await tx.task.create({ data });
      } catch (err: unknown) {
        // Same P2002 → 409 translation as bulk() below (SSP-6.5): previously
        // an id collision here surfaced as an unhandled 500.
        if (isUniqueViolation(err)) {
          throw new ConflictError(`task '${data.id}' already exists`);
        }
        throw err;
      }
      // SSP-6.7: the Session row belongs to the task's own account.
      await this.sessionService.upsert(tx, task.session, task.accountId);
      // Fires after the task row + its session upsert have both landed, still
      // inside this transaction — a thrown WebhookDeliveryError propagates
      // uncaught here, so Prisma rolls back the create (and the session
      // upsert) rather than leaving a task row an undelivered webhook never
      // announced.
      await this.webhookDispatcher("task.write", [task]);
      return task;
    }, WEBHOOK_TX_OPTIONS);
    await this.fireCreated([created]);
    await this.warnOnPrCollision(created);
    return created;
  }

  /** onTransition for committed new rows, so one created blocked gets its episode. */
  private async fireCreated(rows: Task[]): Promise<void> {
    for (const row of rows) {
      await fireTransition(
        this.onTransition,
        null,
        row,
        "create",
        row.claimedBy ?? "system",
        // A new row holds only what this create wrote.
        blockWrite(row),
      );
    }
  }

  /**
   * Cron-origin tasks with no explicit session get a derived one (see
   * deriveCronSession); the caller's subsequent SessionService.upsert()
   * creates the Session row in the same transaction.
   */
  private withCronSession(
    data: Prisma.TaskCreateInput,
  ): Prisma.TaskCreateInput {
    const session = deriveCronSession(data);
    return session ? { ...data, session } : data;
  }

  /**
   * New tasks default to 'medium' when priority is absent/null. Any provided
   * string is kept as-is (strict validation is not enforced here).
   */
  private withDefaultPriority(
    data: Prisma.TaskCreateInput,
  ): Prisma.TaskCreateInput {
    if (data.priority !== undefined && data.priority !== null) return data;
    return { ...data, priority: DEFAULT_PRIORITY };
  }

  /**
   * PCR-1.3: a task created with status 'blocked' gets blockedAt stamped
   * server-side unless the caller supplied one (a supplied value wins), so
   * waiting/alert views keyed off blockedAt see it like block()/fail() rows.
   */
  private withBlockedAtOnCreate(
    data: Prisma.TaskCreateInput,
  ): Prisma.TaskCreateInput {
    if (data.status !== "blocked" || data.blockedAt) return data;
    return { ...data, blockedAt: this.clock.now().toISOString() };
  }

  /**
   * TLH-2.1: best-effort, warn-only check run AFTER a write that set `pr` has
   * committed. Logs when another non-terminal task in the same repo/account
   * already holds this PR number on a different `branch` (same-branch
   * bundle-mates, terminal tasks, other repos and the task itself are
   * ignored). Compares Task.branch — never PR headRef, which is null on open,
   * unclaimed PRs. Never throws: a failure here must not fail the write.
   */
  private async warnOnPrCollision(task: Task): Promise<void> {
    if (task.pr === null || task.repo === null) return;
    try {
      const holders = await this.prisma.task.findMany({
        where: {
          accountId: task.accountId,
          repo: task.repo,
          pr: task.pr,
          id: { not: task.id },
          status: { notIn: [...CLOSED_STATUSES] },
        },
        select: { id: true, branch: true },
      });
      const colliding = holders.filter((h) => h.branch !== task.branch);
      if (colliding.length === 0) return;
      console.warn(
        `[task-store] pr collision: task ${task.id} (branch: ${task.branch ?? "none"}) set pr #${task.pr} in ${task.repo}, already held by non-terminal task(s) on a different branch: ${colliding
          .map((h) => `${h.id} (${h.branch ?? "none"})`)
          .join(", ")}`,
      );
    } catch (err: unknown) {
      console.error(
        "[task-store] pr collision check failed for task %s:",
        task.id,
        err,
      );
    }
  }

  /**
   * TSW-1.3: the whole bulk call runs inside ONE $transaction — not one
   * $transaction per item (that was the pre-existing partial-success
   * behavior, which this replaces). Every task's create() + its Session
   * upsert are attempted in order; a P2002 collision on any single task
   * (translated to ConflictError below, mirroring
   * PullRequestService.claim()'s create-path P2002 handling) propagates
   * uncaught out of the transaction callback, so Prisma rolls back every
   * insert already made earlier in the same call — the whole batch is
   * all-or-nothing. There is no more partial-success/skip outcome: a
   * collision anywhere in the batch fails the entire call with 409, and the
   * caller is expected to fix the collision and retry the whole batch (the
   * skills that call this endpoint already treat a non-2xx response as
   * "log, stop, rerun is idempotent" — see TSW-1.3 planning notes).
   *
   * Once every task has been created successfully, the dispatcher is called
   * exactly once with the full array of created rows — mirrors create()'s
   * single-item `webhookDispatcher("task.write", [task])` call, just with
   * N rows instead of one. A thrown WebhookDeliveryError from that call also
   * propagates uncaught, rolling back the entire batch (same rollback-on-
   * throw contract as create()/update()/claim() above).
   *
   * Unlike the single-item write paths, this one does NOT use the shared
   * fixed `WEBHOOK_TX_OPTIONS`: the amount of work inside the transaction
   * now scales with `tasks.length`, so the budget scales with it too (see
   * `bulkTxTimeoutMs`), bounded by the `MAX_BULK_TASKS` cap enforced below.
   *
   * PWE-3.1: pass `tx` to run inside a caller-owned transaction (POST
   * /sessions/{slug}/plan). bulk() then opens no transaction of its own: the
   * caller owns commit, rollback and the transaction budget, and a thrown
   * ConflictError/WebhookDeliveryError rolls back the caller's whole
   * transaction. The post-commit PR-collision warning is skipped in that
   * mode, because the rows are not committed when bulk() returns; the
   * onTransition calls go to `options.deferAfterCommit` for the caller to run.
   */
  async bulk(
    principal: Principal,
    inputs: TaskCreateData[],
    tx?: BulkTxClient,
    options: TaskCreateOptions = {},
  ): Promise<{ inserted: number; updated: number; skipped: string[] }> {
    // With a caller-owned `tx` the caller (e.g. the plan write) owns error
    // shaping, so the scoped-principal id-conflict masking applies only to
    // bulk()'s own transaction.
    if (tx) return this.bulkRows(principal, inputs, tx, options);
    return withGenericIdConflict(principal, () =>
      this.bulkRows(principal, inputs, undefined, options),
    );
  }

  private async bulkRows(
    principal: Principal,
    inputs: TaskCreateData[],
    tx: BulkTxClient | undefined,
    options: TaskCreateOptions,
  ): Promise<{ inserted: number; updated: number; skipped: string[] }> {
    const tasks = scopeTaskCreates(
      principal,
      await stampCreateAccounts(principal, inputs, options),
    );
    // Rejected before the transaction opens: an over-cap batch is a caller
    // error, and answering 400 up front is strictly better than opening a
    // transaction whose budget we've deliberately declined to extend that
    // far (which would time out into a generic 500 instead).
    if (tasks.length > MAX_BULK_TASKS) {
      throw new BadRequestError(
        `bulk insert accepts at most ${MAX_BULK_TASKS} tasks per call (received ${tasks.length}) — split the batch`,
      );
    }
    // Every task is checked before the first row is written.
    for (const task of tasks) assertTaskSize(task);
    if (tx) {
      const rows = await this.bulkInsert(tx, tasks);
      options.deferAfterCommit?.(() => this.fireCreated(rows));
      return { inserted: rows.length, updated: 0, skipped: [] };
    }
    const createdRows = await this.prisma.$transaction(
      (ownTx) => this.bulkInsert(ownTx, tasks),
      { timeout: bulkTxTimeoutMs(tasks.length) },
    );
    await this.fireCreated(createdRows);
    for (const row of createdRows) await this.warnOnPrCollision(row);
    // skipped is always [] on success now — kept only for response-shape
    // backward compatibility (AC4); collisions hard-fail the whole batch via
    // ConflictError above instead of populating it.
    return { inserted: createdRows.length, updated: 0, skipped: [] };
  }

  /**
   * STI-1.3: a new id that differs from an existing one only by case would
   * trip STI-1.1's lower(id) unique index, which aborts the Postgres
   * transaction and can't name the existing row. Look it up first so the
   * 409 names the existing id (and, thrown inside the caller's transaction,
   * rolls back the whole batch). Exact-id collisions are left to the P2002
   * handlers at the call sites.
   */
  private async assertNoCaseOnlyIdCollision(
    tx: Pick<BulkTxClient, "task">,
    id: string | undefined,
  ): Promise<void> {
    if (!id) return;
    const existing = await tx.task.findFirst({
      where: { id: { equals: id, mode: "insensitive" } },
      select: { id: true },
    });
    if (existing && existing.id !== id) {
      throw new ConflictError(
        `task id '${id}' collides case-insensitively with existing task '${existing.id}' — bulk writes are all-or-nothing, the whole batch was rolled back`,
      );
    }
  }

  /** bulk()'s transaction body: create each task + its session row in order, then dispatch once. */
  private async bulkInsert(
    tx: BulkTxClient,
    tasks: Prisma.TaskCreateInput[],
  ): Promise<Task[]> {
    const rows: Task[] = [];
    for (const task of tasks) {
      let created: Task;
      await this.assertNoCaseOnlyIdCollision(tx, task.id);
      try {
        const data = this.withCronSession(
          this.withDefaultPriority(
            this.withBlockedAtOnCreate(dropOwnerInput(task)),
          ),
        );
        nullJsonToDbNull(data);
        created = await tx.task.create({ data });
      } catch (err: unknown) {
        // P2002 = unique constraint violation (id already exists) —
        // translate to ConflictError so it propagates uncaught and rolls
        // back the whole transaction, rather than being swallowed/skipped.
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            `task '${task.id}' already exists — bulk() is all-or-nothing, the whole batch was rolled back`,
          );
        }
        throw err;
      }
      await this.sessionService.upsert(tx, created.session, created.accountId);
      rows.push(created);
    }
    // Fires once for the whole batch, after every row has landed, still
    // inside the transaction — see bulk()'s JSDoc.
    await this.webhookDispatcher("task.write", rows);
    return rows;
  }

  /**
   * MPD-1.2: move every `merged` task linked to the given PRs of `repo` to
   * `deployed`/`released`, stamping deployedAt/releasedAt (= `at` or now).
   * One $transaction covers the lookup, every update, the TaskEvent rows and
   * the single webhook dispatch, so a bundle of tasks on one PR is
   * all-or-nothing. Tasks already at the target status are `unchanged`
   * (idempotent); tasks in any other status are `skipped` and never touched.
   * A concurrent status change between the lookup and an update (the update
   * is guarded on status='merged') aborts the whole call with 409.
   */
  async markMergedByPr(
    principal: Principal,
    params: {
      repo: string;
      prNumbers: number[];
      status: ByPrTargetStatus;
      at?: string;
    },
  ): Promise<MarkMergedByPrResult> {
    const { repo, prNumbers, status } = params;
    assertCanMarkMergedByPr(principal, repo);
    const accountId = principal.accountId;
    if (prNumbers.length === 0) {
      throw new BadRequestError("prNumbers must not be empty");
    }
    if (prNumbers.length > MAX_PATCH_BY_PR_NUMBERS) {
      throw new BadRequestError(
        `prNumbers accepts at most ${MAX_PATCH_BY_PR_NUMBERS} entries per call (received ${prNumbers.length}) — split the batch`,
      );
    }
    let stamp: string;
    if (params.at !== undefined) {
      const parsed = new Date(params.at);
      if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestError(
          `at '${params.at}' is not a valid ISO timestamp`,
        );
      }
      stamp = parsed.toISOString();
    } else {
      stamp = this.clock.now().toISOString();
    }
    const stampField = status === "deployed" ? "deployedAt" : "releasedAt";

    return this.transact(
      async (tx) => {
        const matched = await tx.task.findMany({
          where: {
            repo,
            pr: { in: prNumbers },
            ...(isAccountScoped(accountId) ? { accountId } : {}),
          },
          orderBy: [{ pr: "asc" }, { id: "asc" }],
        });
        const result: MarkMergedByPrResult = {
          updated: [],
          unchanged: [],
          skipped: [],
        };
        const rows: Task[] = [];
        for (const before of matched) {
          if (before.status === status) {
            result.unchanged.push(before.id);
            continue;
          }
          if (before.status !== "merged") {
            result.skipped.push({ id: before.id, status: before.status });
            continue;
          }
          const claimed = await tx.task.updateMany({
            where: { id: before.id, status: "merged" },
            data: {
              status,
              [stampField]: stamp,
              // Skipping `released` stamps it too (see updateRow).
              ...(status === "deployed" ? { releasedAt: stamp } : {}),
            },
          });
          if (claimed.count === 0) {
            throw new ConflictError(
              `task '${before.id}' changed status concurrently — retry`,
            );
          }
          const after = await tx.task.findUnique({ where: { id: before.id } });
          if (!after) throw new NotFoundError("task not found");
          await this.recordTaskTransition(
            tx,
            before,
            after,
            "patch-by-pr",
            before.claimedBy ?? "system",
            NO_BLOCK_WRITE,
          );
          result.updated.push(before.id);
          rows.push(after);
        }
        // Same rollback-on-throw contract as bulk(): one dispatch for the
        // whole batch, a WebhookDeliveryError rolls everything back.
        if (rows.length > 0) {
          await this.webhookDispatcher("task.write", rows);
        }
        return result;
      },
      { timeout: bulkTxTimeoutMs(MAX_PATCH_BY_PR_NUMBERS) },
    );
  }

  private async updateRow(
    id: string,
    input: Prisma.TaskUpdateInput,
  ): Promise<Task> {
    const data = dropOwnerInput(input);
    // PATCH bodies are plain JSON (never Prisma's `{ set: value }` operation
    // wrapper form), so reading fields off `data` as a loose record is safe
    // here, mirroring how routes/tasks.ts already treats PATCH bodies.
    const patch = data as Record<string, unknown>;
    assertTaskSize({ description: patch.description }, id);
    nullJsonToDbNull(data);
    let updated: Task;
    try {
      updated = await this.transact(async (tx) => {
        // Lock the row when metadata is being merged (the read-merge-write
        // below must not interleave with another writer's: each writer owns
        // one top-level key, so merges commute only if serialized) or
        // causedByPr is being written (first-write-wins, see below).
        if (
          patch.metadata !== undefined ||
          patch.causedByPr !== undefined ||
          patch.pluginVersion !== undefined ||
          patch.stampModel !== undefined
        ) {
          await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${id} FOR UPDATE`;
        }
        const existing = await tx.task.findUnique({ where: { id } });
        // quality-recording 7.1: causedByPr is first-write-wins — once set it
        // is never changed (the rest of the PATCH still applies). The row lock
        // above makes two concurrent first writes serialize.
        if (patch.causedByPr !== undefined && existing?.causedByPr != null) {
          delete data.causedByPr;
        }
        // The plugin stamp is first-write-wins as a unit: a task that already
        // holds a stamp keeps it (the rest of the PATCH still applies).
        if (
          (patch.pluginVersion !== undefined ||
            patch.stampModel !== undefined) &&
          (existing?.pluginVersion != null || existing?.stampModel != null)
        ) {
          delete data.pluginVersion;
          delete data.stampModel;
        }
        if (patch.metadata !== undefined) {
          if (!isJsonObject(patch.metadata)) {
            throw new BadRequestError(
              "metadata must be a JSON object (merge-patch); null is not allowed",
            );
          }
          if (existing) {
            data.metadata = mergePatch(
              existing.metadata,
              patch.metadata,
            ) as Prisma.InputJsonObject;
            // The merged value is what gets stored.
            assertTaskSize({ metadata: data.metadata }, id);
          }
        }

        // POM-1.1: the resulting (status, pr, repo) after this PATCH is
        // applied — "resulting" merges an explicitly-supplied field with
        // whatever is already on the row (undefined in the PATCH means
        // "leave it as-is"; an explicit null is a real value).
        const resultingStatus =
          patch.status !== undefined ? patch.status : existing?.status;
        const resultingPr: number | null =
          patch.pr !== undefined
            ? (patch.pr as number | null)
            : (existing?.pr ?? null);
        const resultingRepo =
          patch.repo !== undefined
            ? (patch.repo as string | null)
            : (existing?.repo ?? null);

        // Closes the invariant PullRequestService.stampOrigin() below
        // depends on holding forever (not just by convention): a PATCH must
        // never leave status='pr_open' with pr null — neither newly
        // supplied in this PATCH nor already present on the row.
        if (resultingStatus === "pr_open" && resultingPr === null) {
          throw new BadRequestError(
            "status: 'pr_open' requires a non-null pr — supply pr in this PATCH or ensure the task already has one",
          );
        }

        // Edge gates key off releasedAt/deployedAt (dependency.ts): a task
        // that moves on to `deployed` keeps its releasedAt; one that skips
        // `released` gets both stamped. Explicit values in the PATCH win.
        if (
          existing &&
          (resultingStatus === "released" || resultingStatus === "deployed")
        ) {
          const stampNow = this.clock.now().toISOString();
          if (patch.releasedAt === undefined && !existing.releasedAt) {
            patch.releasedAt = stampNow;
          }
          if (
            resultingStatus === "deployed" &&
            patch.deployedAt === undefined &&
            !existing.deployedAt
          ) {
            patch.deployedAt = stampNow;
          }
        }

        // A PATCH that moves the task into `blocked` stamps blockedAt, so views
        // keyed off it see when the block started. A caller-supplied value
        // wins; a stale value left by an earlier block is replaced; a task
        // that was already blocked keeps its own.
        if (
          existing &&
          patch.status === "blocked" &&
          existing.status !== "blocked" &&
          patch.blockedAt === undefined
        ) {
          data.blockedAt = this.clock.now().toISOString();
        }

        // Lifting a block drops its code unless the caller sets one in the same write.
        if (
          patch.status !== undefined &&
          patch.status !== "blocked" &&
          patch.blockedReasonCode === undefined
        ) {
          data.blockedReasonCode = null;
        }

        const record = await tx.task.update({
          where: { id },
          data,
        });
        // A session set by PATCH needs its Session row too, or the sessions
        // list (which starts from Session rows) would never show it.
        if (typeof patch.session === "string") {
          await this.sessionService.upsert(
            tx,
            record.session,
            record.accountId,
          );
        }
        // update() has no single owning actor the way claim/release/recordSkip
        // do (a generic PATCH may be issued by any caller) — attribute to the
        // task's current claimant if one holds it, else "system". Mirrors
        // recordSkip()/resetSkip()'s ?? "system" fallback pattern in
        // pull-request-service.ts. A missing task is caught by update()'s own
        // P2025 below, translated to NotFoundError — no separate existence
        // check needed.
        await this.recordTaskTransition(
          tx,
          existing,
          record,
          "update",
          existing?.claimedBy ?? "system",
          blockWrite(patch),
        );
        // Same rollback-on-throw contract as create() above: a
        // WebhookDeliveryError here propagates uncaught and Prisma rolls
        // back the update.
        await this.webhookDispatcher("task.write", [record]);

        // POM-1.1: TaskService.update() is the first of three stampOrigin()
        // call sites (POM-1.2 wires the third) — dev-task.md's initial
        // pr_open PATCH (status+pr both supplied) and unblock.md's
        // re-affirm-only PATCH (status alone, pr already on the row) both
        // send exactly the payload shape that triggers this: fires only
        // when THIS PATCH explicitly set status:'pr_open' (not on every
        // unrelated PATCH to an already-pr_open task), with a resolvable
        // non-null pr and repo, in the SAME transaction as the task write —
        // no separate API call from either command.
        if (
          patch.status === "pr_open" &&
          resultingPr !== null &&
          typeof resultingRepo === "string"
        ) {
          // SSP-6.3: the PR row belongs to the task's own account.
          await this.pullRequestService.stampOrigin(
            resultingRepo,
            resultingPr,
            { origin: "shipwright", taskId: record.id },
            tx,
            record.accountId,
          );
        }

        return record;
      }, WEBHOOK_TX_OPTIONS);
    } catch (err: unknown) {
      throw this.translateNotFound(err, "task not found");
    }
    if (patch.pr !== undefined) await this.warnOnPrCollision(updated);
    return updated;
  }

  /**
   * Delete a task. TaskEvent's FK is ON DELETE RESTRICT (TCS-1.1) — a task
   * that has ever been claimed/updated/etc. has audit rows referencing it, so
   * its TaskEvent rows must be deleted first, in the same transaction, or the
   * delete would fail with a foreign-key violation. Unlike an incidental
   * cascade, this is the one call path that explicitly removes a task
   * (`DELETE /tasks/:id`), so deliberately wiping its audit trail here is the
   * caller's explicit intent, not an accidental side effect elsewhere.
   *
   * TSW-1.2: deliberately does NOT call webhookDispatcher — by the time this
   * transaction commits, the Task row is gone, so there's no surviving row
   * to send as `data: [task]`; a "this task was deleted" event is a
   * different, not-yet-specified event shape, not `task.write`.
   */
  async remove(principal: Principal, id: string): Promise<void> {
    const { id: taskId } = await this.loadAccessible(principal, id);
    try {
      await this.prisma.$transaction([
        this.prisma.taskEvent.deleteMany({ where: { taskId } }),
        this.prisma.task.delete({ where: { id: taskId } }),
      ]);
    } catch (err: unknown) {
      throw this.translateNotFound(err, "task not found");
    }
  }

  // ─── Claim / liveness ────────────────────────────────────────────────────────

  /**
   * Atomically claim a pending task.
   *
   * Single conditional UPDATE — `WHERE id = $1 AND status = 'pending' AND "claimedBy" IS NULL`.
   * If 0 rows are affected the task is either missing or already claimed: distinguish the
   * two with a follow-up read so callers get 404 vs 409.
   *
   * Wrapped in an interactive $transaction (rather than a bare $executeRaw)
   * so the before/after reads and the TaskEvent audit insert land atomically
   * with the conditional UPDATE — mirrors PullRequestService.claim()'s
   * pattern. The conditional UPDATE's WHERE-guard/conflict-detection
   * semantics are unchanged: Postgres, holding the row lock inside the
   * transaction, is still the sole arbiter of a concurrent claim, and a
   * losing writer still observes affected===0 and 404s/409s exactly as
   * before.
   */
  private async claimRow(id: string, claimedBy: string): Promise<Task> {
    const now = this.clock.now().toISOString();
    try {
      return await this.transact(async (tx) => {
        const before = await tx.task.findUnique({ where: { id } });

        const affected = await tx.$executeRaw`
          UPDATE "Task"
          SET status = 'in_progress',
              "claimedBy" = ${claimedBy},
              "claimedAt" = ${now},
              "heartbeatAt" = ${now},
              "startedAt" = COALESCE("startedAt", ${now}),
              "updatedAt" = now()
          WHERE id = ${id} AND status = 'pending' AND "claimedBy" IS NULL
        `;

        if (affected === 0) {
          if (!before) throw new NotFoundError("task not found");
          throw new ConflictError("task is already claimed");
        }

        const after = await tx.task.findUnique({ where: { id } });
        if (!after) throw new NotFoundError("task not found");

        await this.recordTaskTransition(
          tx,
          before,
          after,
          "claim",
          claimedBy,
          NO_BLOCK_WRITE,
        );

        // Same rollback-on-throw contract as create()/update() above.
        await this.webhookDispatcher("task.write", [after]);

        return after;
      }, WEBHOOK_TX_OPTIONS);
    } catch (err: unknown) {
      if (
        err instanceof NotFoundError ||
        err instanceof ConflictError ||
        err instanceof WebhookDeliveryError
      ) {
        throw err;
      }
      // The Aug 29 500-on-reclaim didn't come from the documented
      // ConflictError/NotFoundError path above — log unexpected claim()
      // failures with enough context (task id + attempted claimedBy) to
      // diagnose a repeat instead of guessing at it.
      console.error(
        "[task-store] claim() failed unexpectedly for task %s (claimedBy: %s):",
        id,
        claimedBy,
        err,
      );
      throw err;
    }
  }

  /**
   * Touch heartbeatAt for liveness. Errors if the task is missing.
   *
   * Deliberately writes NO audit event and stays outside a $transaction: a
   * bare heartbeat only ever changes heartbeatAt, which is excluded from the
   * audit trail (see computeTaskTransitionDiff), so recordTaskTransition()
   * would be a guaranteed no-op here. Skipping it entirely keeps this hot
   * liveness path a single cheap UPDATE. Mirrors
   * PullRequestService.heartbeat()'s identical rationale.
   *
   * TSW-1.2: deliberately does NOT call webhookDispatcher either, for the
   * same reason it's excluded from the TaskEvent audit trail above — it's
   * the hottest-volume write path in the service (every claimed task across
   * the whole agent fleet touches it on a tight interval) and a
   * heartbeatAt-only change is not an audit-worthy event for downstream
   * consumers to react to.
   */
  private async heartbeatRow(id: string): Promise<Task> {
    const now = this.clock.now().toISOString();
    try {
      return await this.prisma.task.update({
        where: { id },
        data: { heartbeatAt: now },
      });
    } catch (err: unknown) {
      throw this.translateNotFound(err, "task not found");
    }
  }

  /** Mark a task done. */
  private async completeRow(id: string): Promise<Task> {
    const now = this.clock.now().toISOString();
    try {
      return await this.transact(async (tx) => {
        // Capture the before-state up front — the actor is the current
        // claimant that completed the task. A missing task is caught by
        // update()'s own P2025 below, translated to NotFoundError.
        const before = await tx.task.findUnique({ where: { id } });
        const record = await tx.task.update({
          where: { id },
          data: { status: "done", completedAt: now },
        });
        await this.recordTaskTransition(
          tx,
          before,
          record,
          "complete",
          before?.claimedBy ?? "system",
          NO_BLOCK_WRITE,
        );
        // Same rollback-on-throw contract as create()/update()/claim() above.
        await this.webhookDispatcher("task.write", [record]);
        return record;
      }, WEBHOOK_TX_OPTIONS);
    } catch (err: unknown) {
      throw this.translateNotFound(err, "task not found");
    }
  }

  /** Mark a task failed (status=blocked + reason). */
  private async failRow(
    id: string,
    reason?: string,
    reasonCode?: string,
  ): Promise<Task> {
    const now = this.clock.now().toISOString();
    try {
      return await this.transact(async (tx) => {
        const before = await tx.task.findUnique({ where: { id } });
        const failData = {
          status: "blocked" as const,
          blockedAt: now,
          ...(reason ? { blockedReason: reason } : {}),
          ...(reasonCode ? { blockedReasonCode: reasonCode } : {}),
        };
        const record = await tx.task.update({ where: { id }, data: failData });
        await this.recordTaskTransition(
          tx,
          before,
          record,
          "fail",
          before?.claimedBy ?? "system",
          blockWrite(failData),
        );
        // Same rollback-on-throw contract as create()/update()/claim() above.
        await this.webhookDispatcher("task.write", [record]);
        return record;
      }, WEBHOOK_TX_OPTIONS);
    } catch (err: unknown) {
      throw this.translateNotFound(err, "task not found");
    }
  }

  /**
   * Unclaim a task — always clears claim fields (claimedBy/claimedAt/heartbeatAt).
   * status is reset to 'pending' only if it is 'in_progress'; a terminal status
   * is left untouched.
   */
  private async releaseRow(id: string): Promise<Task> {
    try {
      return await this.transact(async (tx) => {
        const before = await tx.task.findUnique({ where: { id } });
        const updateData: Prisma.TaskUpdateInput = {
          claimedBy: null,
          claimedAt: null,
          heartbeatAt: null,
        };
        if (before?.status === "in_progress") {
          updateData.status = "pending";
        }
        const record = await tx.task.update({
          where: { id },
          data: updateData,
        });
        // Actor is whoever held the claim being given up.
        await this.recordTaskTransition(
          tx,
          before,
          record,
          "release",
          before?.claimedBy ?? "system",
          NO_BLOCK_WRITE,
        );
        // Same rollback-on-throw contract as create()/update()/claim() above.
        await this.webhookDispatcher("task.write", [record]);
        return record;
      }, WEBHOOK_TX_OPTIONS);
    } catch (err: unknown) {
      throw this.translateNotFound(err, "task not found");
    }
  }

  /**
   * Record a skip: reason-aware streak update (SRB-1.1) via
   * computeSkipStreak(). When `reason` (defaults to "unspecified" — the
   * route also defaults it, this is a defense-in-depth fallback for direct
   * callers) matches the task's current lastSkipReason, skipCount
   * increments; when it differs (including from no prior reason), a new
   * streak starts at skipCount=1. Either way sets lastSkippedAt to now. When
   * the (possibly-reset) skipCount crosses SKIP_BLOCK_THRESHOLD (3), also
   * sets status:'blocked' (hitl untouched) and a blockedReason naming the
   * consecutive count and reason, in the same update — mirrors fail()'s
   * status=blocked+reason pattern above. Every call re-evaluates the streak
   * from the task's current state (not a guard), so a prior resetSkip() or a
   * reason change correctly restarts counting from 1.
   *
   * The column write uses `streak.skipCountUpdate` — Prisma's atomic
   * `{ increment: 1 }` on the continue branch, a literal `1` on the reset
   * branch — so two concurrent skips on the same task can't lost-update each
   * other under Read Committed. See `SkipStreakResult.skipCountUpdate`.
   */
  private async recordSkipRow(id: string, reason?: string): Promise<Task> {
    const effectiveReason = reason ?? "unspecified";
    const now = this.clock.now().toISOString();
    try {
      return await this.transact(async (tx) => {
        // Snapshot before the update — both for the audit diff and to read
        // the current skipCount/lastSkipReason the streak computation needs.
        const before = await tx.task.findUnique({ where: { id } });
        if (!before) throw new NotFoundError("task not found");
        const streak = computeSkipStreak(
          {
            skipCount: before.skipCount,
            lastSkipReason: before.lastSkipReason,
          },
          effectiveReason,
        );
        const data: Prisma.TaskUpdateInput = {
          skipCount: streak.skipCountUpdate,
          lastSkippedAt: now,
          lastSkipReason: streak.lastSkipReason,
        };
        if (streak.blocked) {
          data.status = "blocked";
          data.blockedReason = streak.blockedReason;
          // Entering `blocked` stamps the block time; an already-blocked
          // task keeps its own.
          if (before.status !== "blocked") data.blockedAt = now;
        }
        const updated = await tx.task.update({ where: { id }, data });
        // Actor is the claim holder if any; recordSkip can fire on unclaimed
        // tasks (no actor in scope at the route), in which case attribute to
        // "system".
        await this.recordTaskTransition(
          tx,
          before,
          updated,
          "recordSkip",
          before?.claimedBy ?? "system",
          blockWrite(data),
        );
        // Same rollback-on-throw contract as create()/update()/claim() above.
        await this.webhookDispatcher("task.write", [updated]);
        return updated;
      }, WEBHOOK_TX_OPTIONS);
    } catch (err: unknown) {
      throw this.translateNotFound(err, "task not found");
    }
  }

  /** Reset skip tracking — sets skipCount back to 0, lastSkippedAt/lastSkipReason back to null. */
  private async resetSkipRow(id: string): Promise<Task> {
    try {
      return await this.transact(async (tx) => {
        const before = await tx.task.findUnique({ where: { id } });
        const record = await tx.task.update({
          where: { id },
          data: { skipCount: 0, lastSkippedAt: null, lastSkipReason: null },
        });
        await this.recordTaskTransition(
          tx,
          before,
          record,
          "resetSkip",
          before?.claimedBy ?? "system",
          NO_BLOCK_WRITE,
        );
        // Same rollback-on-throw contract as create()/update()/claim() above.
        await this.webhookDispatcher("task.write", [record]);
        return record;
      }, WEBHOOK_TX_OPTIONS);
    } catch (err: unknown) {
      throw this.translateNotFound(err, "task not found");
    }
  }

  /**
   * Atomically unblock a blocked task (UBL-1.1).
   *
   * Single conditional UPDATE — `WHERE id = $1 AND status = 'blocked'` —
   * mirroring claim()'s pattern, with the target status parameterized. If 0
   * rows are affected the task is either missing or not currently blocked:
   * distinguish the two with a follow-up read so callers get 404 vs 409.
   * Never a silent no-op on a non-blocked task.
   *
   * Target: explicit `opts.to`, else inferred from task.pr and the
   * PullRequest row (see inferUnblockTarget). Targets other than 'pending'
   * need a non-null task.pr (400). Terminal targets stamp
   * mergedAt/deployedAt/releasedAt when still empty.
   *
   * Every target clears blockedReason/blockedAt, claimedBy/claimedAt/
   * heartbeatAt and the skip triple in the same statement, so the row can
   * never violate the DB-level status='pending' => claimedBy IS NULL CHECK
   * (see task-claim-status-invariant.integration.test.ts).
   */
  private async unblockRow(
    id: string,
    opts: { to?: UnblockTarget } = {},
  ): Promise<Task> {
    const requested = opts.to;
    if (requested !== undefined && !UNBLOCK_TARGETS.includes(requested)) {
      throw new BadRequestError(
        `invalid unblock target '${String(requested)}' — expected one of ${UNBLOCK_TARGETS.join(", ")}`,
      );
    }
    let prAfterCommit: (() => Promise<void>) | undefined;
    const task = await this.transact(async (tx) => {
      const after = await this.unblockRowInTx(tx, id, requested);
      // Symmetric unblock: a blocked PR record for the same (repo, pr,
      // account) is cleared in this same transaction. A task without a pr, or
      // a PR record that is absent or not blocked, changes nothing here.
      if (after.repo && after.pr !== null) {
        const cleared = await this.pullRequestService.unblockBlockedPrInTx?.(
          tx,
          { repo: after.repo, prNumber: after.pr, accountId: after.accountId },
        );
        prAfterCommit = cleared?.afterCommit;
      }
      return after;
    }, WEBHOOK_TX_OPTIONS);
    await prAfterCommit?.();
    return task;
  }

  /** Interactive-transaction options a caller of unblockLinkedTasksInTx must use. */
  readonly txOptions = WEBHOOK_TX_OPTIONS;

  /**
   * Unblock every blocked task linked to a PR (same repo, `pr` and account;
   * all tasks of a bundle) inside the caller's transaction — the PR-entry half
   * of a symmetric unblock. Destinations are inferred (no explicit `to`), so a
   * linked task of a PR closed without merging throws the same 409 as
   * POST /tasks/:id/unblock and the caller's transaction rolls back. The
   * caller must run its transaction with WEBHOOK_TX_OPTIONS (see
   * `txOptions`) and await `afterCommit` once it has committed so the task
   * onTransition callbacks (block episodes) fire.
   */
  async unblockLinkedTasksInTx(
    tx: Prisma.TransactionClient,
    key: PrKey,
  ): Promise<{ tasks: Task[]; afterCommit: () => Promise<void> }> {
    const queue: QueuedTransition[] = [];
    this.queues.set(tx, queue);
    const blocked = await tx.task.findMany({
      where: {
        repo: key.repo,
        pr: key.prNumber,
        accountId: key.accountId,
        status: "blocked",
      },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    const tasks: Task[] = [];
    for (const { id } of blocked) {
      tasks.push(await this.unblockRowInTx(tx, id, undefined));
    }
    await this.replaceScanNotices(tx, queue);
    return {
      tasks,
      afterCommit: async () => {
        for (const transition of queue) {
          await fireTransition(this.onTransition, ...transition);
        }
      },
    };
  }

  /** unblockRow()'s transaction body: guarded UPDATE, TaskEvent rows, webhook dispatch. */
  private async unblockRowInTx(
    tx: Prisma.TransactionClient,
    id: string,
    requested: UnblockTarget | undefined,
  ): Promise<Task> {
    const before = await tx.task.findUnique({ where: { id } });
    if (!before) throw new NotFoundError("task not found");
    if (before.status !== "blocked") {
      throw new ConflictError("task is not currently blocked");
    }

    let target: UnblockTarget;
    if (requested !== undefined) {
      if (requested !== "pending" && before.pr === null) {
        throw new BadRequestError(
          `cannot unblock to '${requested}': task has no pr`,
        );
      }
      target = requested;
    } else if (before.pr === null) {
      target = "pending";
    } else {
      const prRow = before.repo
        ? await tx.pullRequest.findFirst({
            where: {
              repo: before.repo,
              prNumber: before.pr,
              accountId: before.accountId,
            },
            select: { state: true },
          })
        : null;
      if (prRow?.state === "closed") {
        throw new ConflictError(
          "PR is closed without merging — pass an explicit `to` target",
        );
      }
      target = prRow?.state === "merged" ? "merged" : "pr_open";
    }

    const now = this.clock.now().toISOString();
    const stampMerged = ["merged", "deployed", "released"].includes(target)
      ? now
      : null;
    const stampDeployed = ["deployed", "released"].includes(target)
      ? now
      : null;
    const stampReleased = ["deployed", "released"].includes(target)
      ? now
      : null;

    const affected = await tx.$executeRaw`
      UPDATE "Task"
      SET status = ${target}::"TaskStatus",
          "blockedReason" = NULL,
          "blockedReasonCode" = NULL,
          "blockedAt" = NULL,
          "claimedBy" = NULL,
          "claimedAt" = NULL,
          "heartbeatAt" = NULL,
          "skipCount" = 0,
          "lastSkippedAt" = NULL,
          "lastSkipReason" = NULL,
          "mergedAt" = COALESCE("mergedAt", ${stampMerged}),
          "deployedAt" = COALESCE("deployedAt", ${stampDeployed}),
          "releasedAt" = COALESCE("releasedAt", ${stampReleased}),
          "updatedAt" = now()
      WHERE id = ${id} AND status = 'blocked'
    `;

    if (affected === 0) {
      // Lost a race between the read above and the guarded UPDATE.
      throw new ConflictError("task is not currently blocked");
    }

    const after = await tx.task.findUnique({ where: { id } });
    if (!after) throw new NotFoundError("task not found");

    await this.recordTaskTransition(
      tx,
      before,
      after,
      "unblock",
      before.claimedBy ?? "system",
      NO_BLOCK_WRITE,
    );

    // Same rollback-on-throw contract as create()/update()/claim() above.
    await this.webhookDispatcher("task.write", [after]);

    return after;
  }

  /**
   * Fetch a task's TaskEvent audit trail (TCS-1.2), ordered by `at` ascending
   * (oldest first) — uses the (taskId, at) index (TCS-1.1). Existence-checks
   * the task first (mirrors PullRequestService.getEvents()) so a missing task
   * surfaces as a clean NotFoundError rather than an empty result being
   * indistinguishable from "task exists but has zero events".
   */
  async getEvents(
    principal: Principal,
    requestedId: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<GetTaskEventsResult> {
    const { id } = await this.loadAccessible(principal, requestedId);

    const limit = opts.limit ?? 50;
    const pageWhere: Prisma.TaskEventWhereInput =
      opts.cursor !== undefined
        ? {
            AND: [
              { taskId: id },
              keyCursorWhere(decodeKeyCursor(opts.cursor), "asc", "at"),
            ],
          }
        : { taskId: id };

    // Fetch limit+1 rows to learn whether another page exists.
    const [fetched, total] = await this.prisma.$transaction([
      this.prisma.taskEvent.findMany({
        where: pageWhere,
        orderBy: [{ at: "asc" }, { id: "asc" }],
        take: limit + 1,
      }),
      this.prisma.taskEvent.count({ where: { taskId: id } }),
    ]);
    const hasMore = fetched.length > limit;
    const events = hasMore ? fetched.slice(0, limit) : fetched;
    const last = events[events.length - 1];
    const nextCursor =
      hasMore && last ? encodeKeyCursor({ key: last.at, id: last.id }) : null;

    return { events, total, nextCursor };
  }

  /**
   * Write the audit trail for a single mutation: diff `before` vs `after` and
   * insert one TaskEvent row per changed, auditable field. Runs on the same
   * `tx` the source update ran on, so the event rows land atomically with the
   * field change (or not at all). Mirrors
   * PullRequestService.recordTransition() exactly. Delegates the actual
   * diff+write to the shared `writeTaskEvents` helper (also used by
   * StaleClaimReaper, TCS-1.3) so the two call sites can't drift.
   *
   * heartbeatAt-only changes produce zero rows (see
   * computeTaskTransitionDiff); a create-path `before === null` also produces
   * zero rows. Every row is stamped with the same `at` timestamp from the
   * injected Clock so an entire transition's rows share one instant, and
   * carries the `method` name and `actor` that drove the write for later
   * diagnostics.
   */
  private async recordTaskTransition(
    tx: PrismaTxClient,
    before: Task | null,
    after: Task,
    method: string,
    actor: string | null,
    write: BlockWrite,
  ): Promise<void> {
    const at = this.clock.now().toISOString();
    await writeTaskEvents(tx, before, after, method, actor, at);
    this.queueTransition(tx, before, after, method, actor, write);
  }

  /**
   * For each queued status change, cancel the blocked scan tasks the finished
   * one replaces (scan-task.ts), record those transitions and dispatch them.
   * Runs after the write that queued the change, so its webhook goes first.
   */
  private async replaceScanNotices(
    tx: Prisma.TransactionClient,
    queue: readonly QueuedTransition[],
  ): Promise<void> {
    // A copy: recording a cancellation appends to the queue.
    for (const [before, after] of [...queue]) {
      if (!before || before.status === after.status) continue;
      const replaced = await cancelReplacedScanNotices(
        tx,
        after,
        this.clock.now().toISOString(),
      );
      if (replaced.length === 0) continue;
      for (const notice of replaced) {
        await this.recordTaskTransition(
          tx,
          notice.before,
          notice.after,
          "replace",
          "system",
          NO_BLOCK_WRITE,
        );
      }
      await this.webhookDispatcher(
        "task.write",
        replaced.map((notice) => notice.after),
      );
    }
  }

  /**
   * Run `fn` in a `$transaction`, then — only once it has committed — hand each
   * transition queued on its `tx` to `onTransition`. A rollback queues nothing
   * and fires nothing. Callback failures never reach the caller (see
   * fireTransition). Before the commit, replaceScanNotices() runs over what
   * `fn` queued.
   */
  private async transact<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    opts?: { timeout?: number },
  ): Promise<T> {
    const queue: QueuedTransition[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      this.queues.set(tx, queue);
      const value = await fn(tx);
      await this.replaceScanNotices(tx, queue);
      return value;
    }, opts);
    for (const transition of queue) {
      await fireTransition(this.onTransition, ...transition);
    }
    return result;
  }

  /** Queue a transition for `transact` to act on and fire after commit. */
  private queueTransition(
    tx: object,
    before: Task | null,
    after: Task,
    method: string,
    actor: string | null,
    write: BlockWrite,
  ): void {
    this.queues.get(tx)?.push([before, after, method, actor, write]);
  }

  /** Map Prisma's P2025 (record not found) to a NotFoundError; re-throw the rest. */
  private translateNotFound(err: unknown, message: string): unknown {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code: string }).code === "P2025"
    ) {
      return new NotFoundError(message);
    }
    return err;
  }
}
