/**
 * task-store/src/session-service.ts
 * SessionService — upserts Session rows in lockstep with Task writes.
 *
 * Task.session (String?) is a free-text field that maps to Session.slug
 * whenever it's non-blank — a task write with a blank/absent session performs
 * no Session write at all (see isBlankSession below).
 *
 * Account keying (SSP-6.7): a Session row is identified by [accountId, slug],
 * and its tasks are those with `task.session === slug AND task.accountId ===
 * session.accountId`. Two accounts may use the same slug without sharing a
 * title, archive state or rollup. Every method takes the account it operates
 * in; the upsert hook stamps the writing task's own accountId.
 *
 * Cross-session dependencies (RCD-1.1): a task's `dependencies` may name
 * tasks in another session of the SAME account. list()/get() collect the
 * dependency ids not in the session's own task set and fetch them with one
 * batched task.findMany per call (skipped when there are none), then hand
 * them to computeSessionRollup as `externalTasks` — used only to resolve
 * dependencies for the "waiting" classification, never counted. Lookups are
 * keyed by (accountId, id), so another account's same-id task never resolves
 * a dependency. Unknown ids stay unmet.
 *
 * upsert() is designed to run inside the SAME transaction as the Task write
 * that triggers it: it accepts an explicit tx-compatible client
 * (PrismaTxClient, mirrors the identically-named alias in task-service.ts /
 * pull-request-service.ts) rather than always reaching for `this.prisma`, so
 * TaskService.create()/bulk() can hand it the same `tx` their task write ran
 * on and get one atomic write across both tables.
 */

import {
  agentScopeFromPrincipal,
  isAdmin,
  type Principal,
} from "./access-policy.ts";
import { resolveReadAccount } from "./account-scope.ts";
import type { Clock } from "./clock.ts";
import { SystemClock } from "./clock.ts";
import { dependencyIds } from "./dependency.ts";
import type { PlanDocumentView } from "./document-derived.ts";
import { withDerivedFields } from "./document-derived.ts";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.ts";
import type {
  PlanDocument,
  Prisma,
  PrismaClient,
  Session,
  Task,
} from "./index.ts";
import { decodeOffsetCursor, encodeOffsetCursor } from "./lib/cursor.ts";
import {
  type OwnerLookupStatus,
  type PrincipalLookup,
  resolveOwnerFilterWithStatus,
  resolveSessionOwnerFields,
} from "./owner-sync.ts";
import type { OwnerType } from "./owner-types.ts";
import {
  computeSessionRollup,
  type SessionRollupCounts,
  type SessionRollupState,
  type WaitingTaskEntry,
} from "./session-rollup.ts";

/**
 * The Prisma client surface shared by the top-level client and a
 * $transaction callback's `tx`. Mirrors PrismaTxClient in task-service.ts /
 * pull-request-service.ts — upsert() accepts this so it can run against
 * either, though in practice its only caller (TaskService) always hands it
 * the same `tx` the paired task write ran on.
 */
export type PrismaTxClient = Pick<Prisma.TransactionClient, "session">;

/**
 * Batched (accountId, repo, prNumber) → blocked-prNumbers lookup, mirroring
 * PullRequestService.lookupBlockedPrNumbers()'s signature exactly (SESH-2.2).
 * Injected as a plain function (rather than a PullRequestServiceLike
 * dependency) to keep SessionService decoupled from pull-request-service.ts —
 * main.ts wires the real implementation in; the default below is a no-op so
 * every existing caller of `new SessionService(prisma, clock)` (TaskService)
 * is unaffected.
 */
type LookupBlockedPrNumbers = (
  pairs: { accountId: string; repo: string; prNumber: number }[],
) => Promise<Set<number>>;

/**
 * One PR linked to a session, with its Perfect PR verdict. The verdict fields
 * follow the merged-state rule: only a merged PR carries one (`perfectPr` =
 * verdictOutcome, `strictPerfect` derived, `missedParts`); otherwise they are
 * null / null / [].
 */
export interface SessionPrVerdict {
  repo: string;
  prNumber: number;
  state: string;
  perfectPr: string | null;
  strictPerfect: boolean | null;
  missedParts: string[];
}

/**
 * Resolves the PRs linked to a session's tasks (by stored taskId or by the
 * task's repo + pr) with the merged-only verdict applied. Injected like
 * LookupBlockedPrNumbers; the default is a no-op so existing callers are
 * unaffected.
 */
type LookupSessionPrVerdicts = (
  accountId: string,
  tasks: { id: string; repo: string | null; pr: number | null }[],
) => Promise<SessionPrVerdict[]>;

/**
 * Filters accepted by SessionService.list(). `agentScope` (auth) is distinct
 * from `agentId` (a caller-supplied narrowing filter) — see list()'s doc
 * comment.
 */
export interface SessionListFilters {
  state?: "waiting" | "active" | "closed" | "empty" | "archived" | "all";
  /** Order results. Defaults to "lastActivityAt" desc (nulls last). "createdAt" is newest-created first. */
  sort?: "waitingSince" | "lastActivityAt" | "createdAt";
  /**
   * Caller filter: only sessions whose rollup.agentIds includes this agent, or
   * any of these agents when an array is given (any-of). Applied before
   * `total` and paging, so both stay correct.
   */
  agentId?: string | string[];
  /** Caller filter: only sessions whose rollup.repos includes any of these repos. */
  repo?: string | string[];
  /** Caller filter: only sessions with a repo whose `org/repo` org segment matches any of these orgs. */
  org?: string | string[];
  /** Case-insensitive substring match against slug OR title. */
  q?: string;
  /** Owner email: resolved to a principal id and matched on ownerId (ACM-5.2). */
  owner?: string;
  /** ACM-3.3: exact match on the session's ownerId. */
  ownerId?: string;
  limit?: number;
  /**
   * Opaque cursor from a previous page's `nextCursor`. Session order is
   * derived in memory (rollup activity), so it wraps an internal offset.
   */
  cursor?: string;
  /**
   * AUTH scope for agent tokens — separate from the `agentId` filter above.
   * When set, a session is visible only if at least one of its tasks
   * satisfies `task.assignee === agentScope.agentId OR (task.repo !== null &&
   * agentScope.repos.includes(task.repo))`. Undefined (admin tokens) sees
   * every session unconditionally. PLU-2.3: a session is ALSO visible when
   * one of its documents has its home repo or any target repo in `repos`
   * (so a spec registered before any task exists is readable); only
   * documents the token can see are returned in `documents`.
   */
  agentScope?: { agentId: string; repos: string[] };
  /**
   * ACM-7.6 admin narrowing: a session is returned only when it has at least
   * one task and EVERY task repo is in this set. Empty set matches nothing.
   */
  repoScope?: string[];
  /**
   * Account scope (SSP-6.7). A string restricts to that account's sessions;
   * null/undefined (admin token without ?accountId) lists every account's
   * sessions, each labeled by its `accountId`. Either way a session's rollup
   * only ever counts tasks from its own account.
   */
  accountId?: string | null;
}

/**
 * A Session row's own fields flattened together with its computed rollup
 * (SESH-2.1's computeSessionRollup) into one flat object — never nested under
 * a `rollup` key.
 */
export interface SessionListItem {
  slug: string;
  accountId: string;
  title: string | null;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
  archivedBy: string | null;
  /** Deprecated (ACM-5.2): the email is no longer stored; always null. */
  owner: string | null;
  /** ACM-3.1: the session's owner principal, null until set. */
  ownerId: string | null;
  ownerType: string | null;
  /** PLU-2.3: org/repo the planning files live in, null until set. */
  homeRepo: string | null;
  /** PLU-2.3: the session's planning documents (scope-filtered for agent tokens). */
  documents: PlanDocumentView[];
  state: SessionRollupState;
  waitingSince: string | null;
  lastActivityAt: string | null;
  counts: SessionRollupCounts;
  agentIds: string[];
  repos: string[];
  waitingTasks: WaitingTaskEntry[];
  archived: boolean;
  totalHours: number;
  distinctLayers: number;
  /**
   * Task count per status (every status present, e.g. pending, done).
   * Returned by the single-session read only; absent from list items.
   */
  taskCounts?: Record<string, number>;
  /**
   * The PRs linked to the session's tasks with their merged-only verdict.
   * Returned by the single-session read only; absent from list items.
   */
  prs?: SessionPrVerdict[];
}

/** Paginated list result from SessionService.list. */
export interface SessionListResult {
  sessions: SessionListItem[];
  total: number;
  limit: number;
  /** Cursor for the next page; null on the last page. Route coerces undefined to null. */
  nextCursor?: string | null;
  /** Set only when an `owner` filter was sent: whether it resolved to a principal. */
  ownerLookup?: OwnerLookupStatus;
}

/**
 * Patch accepted by SessionService.update() (SESH-3.1). Each field is
 * independently optional/omittable. Title and archive state are no longer
 * patchable (SAR-1.2): archiving belongs to the retention reaper, un-archiving
 * to a task write (upsert).
 */
export interface SessionUpdatePatch {
  /** Owner email: resolved to ownerId/ownerType, never stored; null clears. */
  owner?: string | null;
  /** ACM-3.1: principal id for the owner; null clears. */
  ownerId?: string | null;
  ownerType?: OwnerType | null;
  /** PLU-2.3: home repo (org/repo); null clears. */
  homeRepo?: string | null;
}

/**
 * How long a planning lock lives before it expires on its own (PLU-2.4). The
 * schema stores only the expiry, so "time taken" is derived as expiry - TTL.
 */
export const PLANNING_LOCK_TTL_MS = 15 * 60 * 1000;

/** A held planning lock as returned by acquirePlanningLock(). */
export interface PlanningLock {
  holder: string;
  acquiredAt: Date;
  expiresAt: Date;
}

/** Structured detail carried by the 409 when a lock is already held. */
export type PlanningLockHeldDetails = {
  holder: string;
  acquiredAt: string;
  expiresAt: string;
};

/**
 * The 409 for a planning lock held (unexpired) by someone else, naming the
 * holder and when it was taken. Shared by acquirePlanningLock() and POST
 * /sessions/{slug}/plan (PWE-3.1) so both answer with the same body.
 */
export function planningLockHeldError(
  row: Pick<Session, "planningLockHolder" | "planningLockExpiresAt">,
): ConflictError {
  const heldExpiry = row.planningLockExpiresAt as Date;
  const acquiredAt = new Date(heldExpiry.getTime() - PLANNING_LOCK_TTL_MS);
  const details: PlanningLockHeldDetails = {
    holder: row.planningLockHolder as string,
    acquiredAt: acquiredAt.toISOString(),
    expiresAt: heldExpiry.toISOString(),
  };
  return new ConflictError(
    `planning lock held by ${details.holder} since ${details.acquiredAt}`,
    details,
  );
}

/**
 * The where-clause for "the planning lock is free to `holder` at `now`": no
 * holder, expired, or already held by `holder`. Shared by
 * acquirePlanningLock() and the plan endpoint's lock check.
 */
export function planningLockFreeTo(
  holder: string,
  now: Date,
): Prisma.SessionWhereInput {
  return {
    OR: [
      { planningLockHolder: null },
      { planningLockExpiresAt: null },
      { planningLockExpiresAt: { lte: now } },
      { planningLockHolder: holder },
    ],
  };
}

/** The subset of SessionService the routes depend on. */
export interface SessionServiceLike {
  list(
    filters: SessionListFilters,
    principal: Principal,
  ): Promise<SessionListResult>;
  get(
    slug: string,
    agentScope: { agentId: string; repos: string[] } | undefined,
    accountId: string,
  ): Promise<SessionListItem | null>;
  update(
    slug: string,
    patch: SessionUpdatePatch,
    actor: string,
    accountId: string,
  ): Promise<SessionListItem>;
  /** PLU-2.4: take the session's planning lock; 409 when held and unexpired. */
  acquirePlanningLock(
    slug: string,
    holder: string,
    accountId: string,
  ): Promise<PlanningLock>;
  /** PLU-2.4: release the lock; 403 when held (unexpired) by someone else. */
  releasePlanningLock(
    slug: string,
    holder: string,
    accountId: string,
  ): Promise<void>;
  /**
   * multi-account-3.2: the accounts holding a session with this slug
   * (case-insensitive), so an admin can open a session without naming its
   * account when only one has it. Optional: without it, admin lookups keep
   * the default account.
   */
  accountsForSlug?(slug: string): Promise<string[]>;
}

/** Retention operations are internal-only: require the unrestricted principal. */
function assertSystemPrincipal(principal: Principal, op: string): void {
  if (!isAdmin(principal)) {
    throw new ForbiddenError(`${op} requires an unrestricted principal`);
  }
}

/** Map key joining a Session row to its tasks: same account AND same slug. */
function sessionKey(accountId: string, slug: string): string {
  return `${accountId}\u0000${slug}`;
}

/** True when at least one task satisfies the agentScope OR-visibility rule
 * shared by list() and get() — assignee match OR repo-scope match. Mirrors
 * TaskService's agentScope OR shape exactly (assignee only, not claimedBy). */
function hasQualifyingTask(
  tasks: Pick<Task, "assignee" | "repo">[],
  agentScope: { agentId: string; repos: string[] },
): boolean {
  return tasks.some(
    (t) =>
      t.assignee === agentScope.agentId ||
      (t.repo !== null && agentScope.repos.includes(t.repo)),
  );
}

/** True when a document is visible to an agent scope: its home repo or any
 * target repo is in the token's repo scope (PLU-2.3). */
function documentVisible(
  doc: Pick<PlanDocument, "repo" | "repos">,
  agentScope: { agentId: string; repos: string[] },
): boolean {
  return (
    agentScope.repos.includes(doc.repo) ||
    doc.repos.some((r) => agentScope.repos.includes(r))
  );
}

/** -Infinity for null (sorts last in a descending sort); otherwise epoch ms. */
function activityTime(value: string | null): number {
  return value === null ? Number.NEGATIVE_INFINITY : new Date(value).getTime();
}

/** Extract the (accountId, repo, prNumber) keys lookupBlockedPrNumbers()
 * needs from a task set — only tasks with both repo and pr set can ever be
 * "pr_blocked". Each key carries the task's own accountId so a blocked PR in
 * another account never matches (SSP-6.3). */
function toBlockedLookupKeys(
  tasks: Task[],
): { accountId: string; repo: string; prNumber: number }[] {
  return tasks
    .filter(
      (t): t is Task & { repo: string; pr: number } =>
        t.repo !== null && t.pr !== null,
    )
    .map((t) => ({ accountId: t.accountId, repo: t.repo, prNumber: t.pr }));
}

/**
 * Fetch the tasks named by `tasks[].dependencies` that are not themselves in
 * `tasks`, in ONE findMany (skipped when none). Returns a map keyed by the
 * depending task's accountId → the fetched tasks of that account, so
 * cross-account isolation holds even when `accountIds` spans several accounts.
 */
async function fetchExternalDependencies(
  prisma: PrismaClient,
  tasks: Task[],
): Promise<Map<string, Task[]>> {
  const own = new Set(tasks.map((t) => sessionKey(t.accountId, t.id)));
  const wanted = new Map<string, Set<string>>();
  for (const task of tasks) {
    for (const depId of dependencyIds(task.dependencies)) {
      if (own.has(sessionKey(task.accountId, depId))) continue;
      const ids = wanted.get(task.accountId);
      if (ids) ids.add(depId);
      else wanted.set(task.accountId, new Set([depId]));
    }
  }
  const byAccount = new Map<string, Task[]>();
  if (wanted.size === 0) return byAccount;

  const fetched = await prisma.task.findMany({
    where: {
      OR: [...wanted].map(([accountId, ids]) => ({
        accountId,
        id: { in: [...ids] },
      })),
    },
  });
  for (const task of fetched) {
    const bucket = byAccount.get(task.accountId);
    if (bucket) bucket.push(task);
    else byAccount.set(task.accountId, [task]);
  }
  return byAccount;
}

/** The tasks named by `sessionTasks[].dependencies` that are not part of
 * `sessionTasks`, looked up by (accountId, id) in `knownById`. */
function resolveExternalTasks(
  sessionTasks: Task[],
  knownById: Map<string, Task>,
): Task[] {
  const own = new Set(sessionTasks.map((t) => t.id));
  const external = new Map<string, Task>();
  for (const task of sessionTasks) {
    for (const depId of dependencyIds(task.dependencies)) {
      if (own.has(depId)) continue;
      const dep = knownById.get(sessionKey(task.accountId, depId));
      if (dep) external.set(dep.id, dep);
    }
  }
  return [...external.values()];
}

/**
 * True when `session` should be treated as absent for the purposes of the
 * Session upsert hook: null, undefined, or a string that is empty or
 * whitespace-only. Pure logic, no I/O — kept as a standalone export so it
 * has its own fast unit test (session-service.unit.test.ts) distinct from
 * the DB-backed integration coverage of upsert() itself.
 */
export function isBlankSession(session: string | null | undefined): boolean {
  return (
    session === null || session === undefined || session.trim().length === 0
  );
}

/** An account id, or a lazy resolver run only once the scope gate needs it. */
export type SessionAccountRef = string | (() => Promise<string>);

const resolveAccountRef = (ref: SessionAccountRef): Promise<string> =>
  typeof ref === "function" ? ref() : Promise.resolve(ref);

/**
 * Agent principals must be able to see the session (same rule as
 * GET /sessions/:slug): not visible (or another account's) => 404. The
 * unrestricted principal passes without a lookup.
 */
export async function assertSessionVisible(
  sessions: Pick<SessionServiceLike, "get">,
  principal: Principal,
  slug: string,
  account: SessionAccountRef,
): Promise<void> {
  if (isAdmin(principal)) return;
  const visible = await sessions.get(
    slug,
    agentScopeFromPrincipal(principal),
    await resolveAccountRef(account),
  );
  if (!visible) throw new NotFoundError("session not found");
}

/**
 * PWE-1.1: gate a session write on the principal's scope. The unrestricted
 * principal passes. For an agent: not visible (GET rule, own account only)
 * => 404 so existence never leaks; visible => every repo in the session
 * (task repos, document home + target repos) must be in its scope, and a
 * session with no repos is admin-only => 403.
 */
export async function assertSessionWritable(
  sessions: Pick<SessionServiceLike, "get">,
  principal: Principal,
  slug: string,
  account: SessionAccountRef,
): Promise<void> {
  if (isAdmin(principal)) return;
  const accountId = await resolveAccountRef(account);
  const scope = principal.repos ?? [];

  const visible = await sessions.get(
    slug,
    agentScopeFromPrincipal(principal),
    accountId,
  );
  if (!visible) throw new NotFoundError("session not found");

  // Unscoped read: the visible view above filters documents to the agent's
  // scope, which would hide exactly the out-of-scope repos we must check.
  const full = await sessions.get(slug, undefined, accountId);
  if (!full) throw new NotFoundError("session not found");
  const repos = new Set(full.repos);
  for (const d of full.documents) {
    repos.add(d.repo);
    for (const r of d.repos) repos.add(r);
  }
  if (repos.size === 0) {
    throw new ForbiddenError(
      "session has no repos; only admin tokens may update it",
    );
  }
  const outside = [...repos].filter((r) => !scope.includes(r));
  if (outside.length > 0) {
    throw new ForbiddenError(
      `session spans repos outside this token's scope: ${outside.join(", ")}`,
    );
  }
}

export class SessionService implements SessionServiceLike {
  constructor(
    private prisma: PrismaClient,
    private clock: Clock = SystemClock(),
    private lookupBlockedPrNumbers: LookupBlockedPrNumbers = async () =>
      new Set<number>(),
    /** ACM-8.1: resolves an owner email to a principal; absent means no lookup. */
    private lookupPrincipal?: PrincipalLookup,
    private lookupPrVerdicts: LookupSessionPrVerdicts = async () => [],
  ) {}

  // ─── Scope gates (principal-required) ────────────────────────────────────────

  /** 404 unless the principal can see the session (see assertSessionVisible). */
  assertVisible(
    principal: Principal,
    slug: string,
    account: SessionAccountRef,
  ): Promise<void> {
    return assertSessionVisible(this, principal, slug, account);
  }

  /** PWE-1.1 write gate (see assertSessionWritable). */
  assertWritable(
    principal: Principal,
    slug: string,
    account: SessionAccountRef,
  ): Promise<void> {
    return assertSessionWritable(this, principal, slug, account);
  }

  // ─── Reads (SESH-2.2) ────────────────────────────────────────────────────────

  /**
   * List sessions, each flattened with its computeSessionRollup() result.
   *
   * `state` semantics (see SessionListFilters):
   *   - omitted: archived===false AND rollup.state !== "closed"
   *   - "waiting"|"active"|"closed"|"empty": rollup.state === value (NOT
   *     additionally archived-filtered — an explicit state request overrides
   *     the default archived-exclusion)
   *   - "archived": archived === true (rollup state ignored)
   *   - "all": no state/archived filtering at all
   *
   * `agentScope` (auth) is applied before every other filter — a session
   * with zero tasks is never visible under a scoped token. `agentId`/`repo`/
   * `org` are separate, caller-supplied narrowing filters applied afterward.
   */
  async list(
    callerFilters: SessionListFilters,
    principal: Principal,
  ): Promise<SessionListResult> {
    // The account scope comes from the principal (agent: pinned; admin: its
    // ?accountId= narrowing, else every account); `callerFilters.accountId`
    // is only an unrestricted admin's explicit override.
    const rawFilters: SessionListFilters = {
      ...callerFilters,
      accountId: resolveReadAccount(principal, callerFilters.accountId),
    };
    const { filters, ownerLookup } = await resolveOwnerFilterWithStatus(
      rawFilters,
      this.lookupPrincipal,
    );
    const where: Prisma.SessionWhereInput = {};
    if (filters.accountId != null) where.accountId = filters.accountId;
    if (filters.ownerId !== undefined) where.ownerId = filters.ownerId;
    if (filters.q) {
      where.OR = [
        { slug: { contains: filters.q, mode: "insensitive" } },
        { title: { contains: filters.q, mode: "insensitive" } },
      ];
    }

    const sessionRows = await this.prisma.session.findMany({ where });
    // Over-fetch on accountId × slug, then keep only tasks whose exact
    // (accountId, slug) pair has a Session row — a task in account B never
    // lands in account A's same-slug bucket.
    const slugs = [...new Set(sessionRows.map((s) => s.slug))];
    const accountIds = [...new Set(sessionRows.map((s) => s.accountId))];
    const sessionKeys = new Set(
      sessionRows.map((s) => sessionKey(s.accountId, s.slug)),
    );
    const fetched = slugs.length
      ? await this.prisma.task.findMany({
          where: { session: { in: slugs }, accountId: { in: accountIds } },
        })
      : [];

    const tasks: Task[] = [];
    const tasksBySession = new Map<string, Task[]>();
    for (const task of fetched) {
      if (task.session === null) continue;
      const key = sessionKey(task.accountId, task.session);
      if (!sessionKeys.has(key)) continue;
      tasks.push(task);
      const bucket = tasksBySession.get(key);
      if (bucket) bucket.push(task);
      else tasksBySession.set(key, [task]);
    }

    const documentRows = slugs.length
      ? await this.prisma.planDocument.findMany({
          where: { session: { in: slugs }, accountId: { in: accountIds } },
          orderBy: [{ kind: "asc" }, { number: "asc" }],
        })
      : [];
    const derivedDocuments = await withDerivedFields(
      this.prisma,
      documentRows.filter(
        (doc) =>
          sessionKeys.has(sessionKey(doc.accountId, doc.session)) &&
          (!filters.agentScope || documentVisible(doc, filters.agentScope)),
      ),
    );
    const documentsBySession = new Map<string, PlanDocumentView[]>();
    for (const doc of derivedDocuments) {
      const key = sessionKey(doc.accountId, doc.session);
      if (!sessionKeys.has(key)) continue;
      if (filters.agentScope && !documentVisible(doc, filters.agentScope)) {
        continue;
      }
      const bucket = documentsBySession.get(key);
      if (bucket) bucket.push(doc);
      else documentsBySession.set(key, [doc]);
    }

    const prBlockedSet = await this.lookupBlockedPrNumbers(
      toBlockedLookupKeys(tasks),
    );

    const externalByAccount = await fetchExternalDependencies(
      this.prisma,
      tasks,
    );
    // Dependencies may also live in another session already loaded above, so
    // index every known task by (accountId, id) before resolving per session.
    const knownById = new Map<string, Task>();
    for (const t of [...tasks, ...[...externalByAccount.values()].flat()]) {
      knownById.set(sessionKey(t.accountId, t.id), t);
    }

    let items: SessionListItem[] = sessionRows.map((session) => {
      const sessionTasks =
        tasksBySession.get(sessionKey(session.accountId, session.slug)) ?? [];
      const rollup = computeSessionRollup(
        sessionTasks,
        prBlockedSet,
        this.clock,
        { archivedAt: session.archivedAt },
        resolveExternalTasks(sessionTasks, knownById),
      );
      return {
        ...session,
        owner: null,
        ...rollup,
        documents:
          documentsBySession.get(sessionKey(session.accountId, session.slug)) ??
          [],
      };
    });

    if (filters.agentScope) {
      const agentScope = filters.agentScope;
      items = items.filter(
        (item) =>
          item.documents.length > 0 ||
          hasQualifyingTask(
            tasksBySession.get(sessionKey(item.accountId, item.slug)) ?? [],
            agentScope,
          ),
      );
    }

    if (filters.repoScope !== undefined) {
      const allowed = new Set(filters.repoScope);
      items = items.filter(
        (item) =>
          item.repos.length > 0 && item.repos.every((r) => allowed.has(r)),
      );
    }

    if (filters.state === undefined) {
      items = items.filter((item) => !item.archived && item.state !== "closed");
    } else if (filters.state === "archived") {
      items = items.filter((item) => item.archived);
    } else if (filters.state !== "all") {
      const state = filters.state;
      items = items.filter((item) => item.state === state);
    }

    if (filters.agentId !== undefined) {
      const agentIdList = Array.isArray(filters.agentId)
        ? filters.agentId
        : [filters.agentId];
      items = items.filter((item) =>
        item.agentIds.some((id) => agentIdList.includes(id)),
      );
    }

    if (filters.repo !== undefined) {
      const repoList = Array.isArray(filters.repo)
        ? filters.repo
        : [filters.repo];
      items = items.filter((item) =>
        item.repos.some((repo) => repoList.includes(repo)),
      );
    }

    if (filters.org !== undefined) {
      const orgList = Array.isArray(filters.org) ? filters.org : [filters.org];
      items = items.filter((item) =>
        item.repos.some((repo) => orgList.includes(repo.split("/")[0])),
      );
    }

    if (filters.sort === "waitingSince") {
      const waiting = items.filter((item) => item.state === "waiting");
      const nonWaiting = items.filter((item) => item.state !== "waiting");
      waiting.sort(
        (a, b) =>
          new Date(a.waitingSince as string).getTime() -
          new Date(b.waitingSince as string).getTime(),
      );
      nonWaiting.sort(
        (a, b) =>
          activityTime(b.lastActivityAt) - activityTime(a.lastActivityAt),
      );
      items = [...waiting, ...nonWaiting];
    } else if (filters.sort === "createdAt") {
      items = [...items].sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
      );
    } else {
      items = [...items].sort(
        (a, b) =>
          activityTime(b.lastActivityAt) - activityTime(a.lastActivityAt),
      );
    }

    const total = items.length;
    const limit = filters.limit ?? 50;
    const offset =
      filters.cursor !== undefined ? decodeOffsetCursor(filters.cursor) : 0;
    const end = offset + limit;
    const sessions = items.slice(offset, end);

    return {
      sessions,
      total,
      limit,
      nextCursor: end < total ? encodeOffsetCursor(end) : null,
      ...(ownerLookup !== undefined ? { ownerLookup } : {}),
    };
  }

  /**
   * Fetch a single session by (accountId, slug), flattened with its rollup
   * computed from that account's tasks only. Returns null when missing OR
   * when an agentScope is set and no task in the session qualifies (mirrors
   * list()'s visibility rule) — both map to a route-level 404,
   * indistinguishable to the caller by design.
   */
  async get(
    slug: string,
    agentScope: { agentId: string; repos: string[] } | undefined,
    accountId: string,
  ): Promise<SessionListItem | null> {
    // Case-insensitive (STI-1.2): resolve to the canonical stored slug, then
    // use it for the exact-match task/document lookups below. The STI-1.1
    // unique index on (accountId, lower(slug)) guarantees at most one row.
    const session = await this.prisma.session.findFirst({
      where: { accountId, slug: { equals: slug, mode: "insensitive" } },
    });
    if (!session) return null;
    slug = session.slug;

    const tasks = await this.prisma.task.findMany({
      where: { session: slug, accountId },
    });

    const allDocuments = await this.prisma.planDocument.findMany({
      where: { session: slug, accountId },
      orderBy: [{ kind: "asc" }, { number: "asc" }],
    });
    const documents = agentScope
      ? allDocuments.filter((d) => documentVisible(d, agentScope))
      : allDocuments;
    const documentViews = await withDerivedFields(this.prisma, documents);

    if (
      agentScope &&
      documents.length === 0 &&
      !hasQualifyingTask(tasks, agentScope)
    ) {
      return null;
    }

    const prBlockedSet = await this.lookupBlockedPrNumbers(
      toBlockedLookupKeys(tasks),
    );

    const externalByAccount = await fetchExternalDependencies(
      this.prisma,
      tasks,
    );

    const rollup = computeSessionRollup(
      tasks,
      prBlockedSet,
      this.clock,
      { archivedAt: session.archivedAt },
      externalByAccount.get(accountId) ?? [],
    );

    const taskCounts: Record<string, number> = {};
    for (const t of tasks) {
      taskCounts[t.status] = (taskCounts[t.status] ?? 0) + 1;
    }
    const prs = await this.lookupPrVerdicts(accountId, tasks);

    return {
      ...session,
      owner: null,
      ...rollup,
      documents: documentViews,
      taskCounts,
      prs,
    };
  }

  /**
   * Upsert the [accountId, slug] Session row implied by a task write's
   * `session` value. `accountId` is the writing task's own account
   * (required — never null).
   *
   * - Blank (see isBlankSession): a pure no-op — does not touch the DB at
   *   all, so tasks with session: null/""/"   " never create a Session row.
   * - Create is `createMany({ skipDuplicates: true })` — a single
   *   `INSERT ... ON CONFLICT DO NOTHING` statement, not a findUnique-then-
   *   create. That matters under concurrency: two overlapping task writes
   *   into the same brand-new slug both running a plain create() would race,
   *   and a caught P2002 from *inside* a Prisma interactive transaction
   *   doesn't actually recover it — Postgres marks the whole transaction
   *   aborted after any failed statement, so a subsequent COMMIT silently
   *   discards it (including the already-successful Task insert). ON
   *   CONFLICT DO NOTHING has no such window. It is deliberately
   *   target-less (unlike a native upsert's `ON CONFLICT ("accountId",
   *   "slug")`) so it stays correct however the [accountId, slug] unique is
   *   named; with the slug-only primary key gone (SSP-6.9), a second account
   *   writing a slug another account owns gets its own row.
   * - The create sets only `slug` + `accountId` — this call site has no
   *   title to provide, so `title` is left null and `createdAt`/`updatedAt`
   *   fall back to their schema defaults.
   * - The follow-up `updateMany` sets only `archivedAt: null` on this
   *   account's row — `title` and `createdAt` are never touched, so a second
   *   write into the same session can't overwrite an already-set title or
   *   reset createdAt. It un-archives a currently-archived row and is a
   *   value-wise no-op otherwise (still bumping `updatedAt`); another
   *   account's same-slug row is never matched.
   *
   * The pre-write `findUnique` read below exists solely to decide whether to
   * log an un-archive transition (mirroring StaleClaimReaper's console.log
   * convention — no TaskEvent-style audit row for v1); it never gates the
   * write's correctness, so a stale read under concurrency can at worst
   * suppress or emit one log line, never corrupt data.
   */
  async upsert(
    client: PrismaTxClient,
    session: string | null | undefined,
    accountId: string,
  ): Promise<void> {
    if (isBlankSession(session)) return;
    // Non-null/undefined per isBlankSession's guard above.
    const slug = session as string;

    const existing = await client.session.findUnique({
      where: { accountId_slug: { accountId, slug } },
    });

    if (!existing) {
      await client.session.createMany({
        data: [{ slug, accountId }],
        skipDuplicates: true,
      });
    }
    await client.session.updateMany({
      where: { accountId, slug },
      data: { archivedAt: null },
    });

    if (existing?.archivedAt) {
      console.log(
        `[session-service] un-archived session "${slug}" (account "${accountId}") on task write at ${this.clock.now().toISOString()}`,
      );
    }
  }

  // ─── Write (SESH-3.1) ────────────────────────────────────────────────────────

  /**
   * Update owner / home repo of the [accountId, slug] session — another
   * account's same-slug session is never touched. Scope-gated at the route
   * layer (routes/sessions.ts, PWE-1.1, which passes ?accountId or the default
   * account) — `actor` is the caller's identity (the agent id, or "admin").
   *
   * Throws NotFoundError when (accountId, slug) has no Session row — Prisma's own
   * P2025 (record not found) on the update is translated, mirroring
   * TaskService.update()'s translateNotFound() convention.
   *
   * The returned SessionListItem is produced by re-running get() against
   * the now-written row rather than duplicating its flatten-with-rollup
   * logic here.
   */
  async update(
    slug: string,
    patch: SessionUpdatePatch,
    actor: string,
    accountId: string,
  ): Promise<SessionListItem> {
    const data: Prisma.SessionUpdateInput = {};
    if ("owner" in patch || "ownerId" in patch || "ownerType" in patch) {
      // ACM-8.1: resolve the owner email to ownerId/ownerType before the
      // write, outside any transaction (ACM-5.2: the email is not stored).
      Object.assign(
        data,
        await resolveSessionOwnerFields(patch, this.lookupPrincipal),
      );
    }
    if ("homeRepo" in patch) data.homeRepo = patch.homeRepo ?? null;

    try {
      await this.prisma.session.update({
        where: { accountId_slug: { accountId, slug } },
        data,
      });
    } catch (err: unknown) {
      throw this.translateNotFound(err, "session not found");
    }

    // The row we just wrote unconditionally exists and this read is unscoped
    // (the route already enforced the caller's scope), so get() cannot
    // legitimately return null here — the fallback exists only to satisfy the type checker.
    const updated = await this.get(slug, undefined, accountId);
    if (!updated) throw new NotFoundError("session not found");

    console.log(
      `[session-service] session "${slug}" (account "${accountId}") updated by ${actor}: ` +
        `counts=${JSON.stringify(updated.counts)}`,
    );

    return updated;
  }

  // ─── Planning lock (PLU-2.4) ─────────────────────────────────────────────────

  /**
   * Take the planning lock. One conditional UPDATE (free = no holder, expired,
   * or already held by the same holder, which just extends it) so two racing
   * acquirers cannot both win. When nothing matched, a read distinguishes a
   * missing session (NotFoundError) from a live lock held by someone else
   * (ConflictError naming the holder and the time it was taken).
   */
  // ─── Retention (system-only; SessionRetentionReaper) ─────────────────────────

  /** Every non-archived Session row, across accounts. System-only. */
  async listUnarchived(principal: Principal): Promise<Session[]> {
    assertSystemPrincipal(principal, "listUnarchived");
    return this.prisma.session.findMany({ where: { archivedAt: null } });
  }

  /**
   * The tasks belonging to one session: same slug AND same account (SSP-6.7),
   * so another account's tasks under the same slug never count. System-only.
   */
  async listTasksForSession(
    principal: Principal,
    accountId: string,
    slug: string,
  ): Promise<Task[]> {
    assertSystemPrincipal(principal, "listTasksForSession");
    return this.prisma.task.findMany({ where: { session: slug, accountId } });
  }

  /**
   * Archive one session by its [accountId, slug] key: `archivedAt = at`,
   * `archivedBy = "system"`. Reversible — upsert() un-archives on the next
   * task write (SES-1.2). System-only; throws if the row is missing.
   */
  async archive(
    principal: Principal,
    accountId: string,
    slug: string,
    at: Date,
  ): Promise<Session> {
    assertSystemPrincipal(principal, "archive");
    return this.prisma.session.update({
      where: { accountId_slug: { accountId, slug } },
      data: { archivedAt: at, archivedBy: "system" },
    });
  }

  async accountsForSlug(slug: string): Promise<string[]> {
    const rows = await this.prisma.session.findMany({
      where: { slug: { equals: slug, mode: "insensitive" } },
      select: { accountId: true },
      orderBy: { accountId: "asc" },
    });
    return rows.map((r) => r.accountId);
  }

  async acquirePlanningLock(
    slug: string,
    holder: string,
    accountId: string,
  ): Promise<PlanningLock> {
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + PLANNING_LOCK_TTL_MS);
    const { count } = await this.prisma.session.updateMany({
      where: { accountId, slug, ...planningLockFreeTo(holder, now) },
      data: { planningLockHolder: holder, planningLockExpiresAt: expiresAt },
    });
    if (count > 0) return { holder, acquiredAt: now, expiresAt };

    const row = await this.prisma.session.findUnique({
      where: { accountId_slug: { accountId, slug } },
    });
    if (!row) throw new NotFoundError("session not found");
    throw planningLockHeldError(row);
  }

  /**
   * Release the lock. Only the holder may release a live lock (ForbiddenError
   * otherwise). Releasing a free or expired lock is a no-op, so a pass that
   * overran its TTL can still clean up. Missing session: NotFoundError.
   */
  async releasePlanningLock(
    slug: string,
    holder: string,
    accountId: string,
  ): Promise<void> {
    const now = this.clock.now();
    const { count } = await this.prisma.session.updateMany({
      where: {
        accountId,
        slug,
        OR: [
          { planningLockHolder: holder },
          { planningLockHolder: null },
          { planningLockExpiresAt: null },
          { planningLockExpiresAt: { lte: now } },
        ],
      },
      data: { planningLockHolder: null, planningLockExpiresAt: null },
    });
    if (count > 0) return;
    const row = await this.prisma.session.findUnique({
      where: { accountId_slug: { accountId, slug } },
    });
    if (!row) throw new NotFoundError("session not found");
    throw new ForbiddenError(
      `planning lock is held by ${row.planningLockHolder}, not ${holder}`,
    );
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
