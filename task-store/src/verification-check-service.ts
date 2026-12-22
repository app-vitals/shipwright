/**
 * task-store/src/verification-check-service.ts
 * VerificationCheckService — records and lists structured per-check
 * verification outcomes (LVB-5.1: the structured, queryable successor to the
 * printed-only "PRE-SHIP CHECKS" table dev-task.md Step 8 / patch.md emit
 * today).
 *
 * A VerificationCheck row belongs to exactly one parent — a Task (recorded
 * while a task is still in progress, before a PR exists) or a PullRequest
 * (recorded once a PR is open). There is no existing "optional reference to
 * one of two parent record types" pattern elsewhere in this codebase to
 * mirror, so the Prisma model carries two nullable FK columns
 * (taskId/prRecordId); Prisma has no schema-level XOR constraint, so "exactly
 * one set" is enforced here in record().
 *
 * record() also enforces the status/reasonCategory relationship that is
 * load-bearing for LVB-4.4's future skip-locally learning trigger:
 * reasonCategory (and learnedFromCategory) may only be set alongside
 * status IN ('skipped', 'timed_out') — a 'ran_failed' row (the check executed
 * and produced a genuine failure — a real assertion/test failure, a real
 * lint violation) must NEVER carry a reasonCategory, since that field means
 * "the agent could not attempt/complete this check in its own environment",
 * never "the code has a real problem". Getting this wrong here would let a
 * plain test failure masquerade, to LVB-4.4's learning trigger, as an
 * environmental skip — this validation is what keeps that distinction real
 * rather than a documentation-only convention.
 *
 * Mirrors PullRequestService.appendFinding()/getEvents() and
 * TaskService.getEvents(): existence-checks the referenced parent first
 * (NotFoundError on a missing task/PR) so a bad id surfaces as a clean 404
 * rather than a raw Prisma P2003 FK-violation error; `at` defaults to
 * this.clock.now() when the caller omits it.
 */

import type { Principal } from "./access-policy.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.ts";
import type {
  PrismaClient,
  VerificationCheck,
  VerificationCheckReasonCategory,
  VerificationCheckStatus,
} from "./index.ts";
import {
  VerificationCheckReasonCategory as ReasonCategoryEnum,
  VerificationCheckStatus as StatusEnum,
} from "./index.ts";
import {
  decodeKeyCursor,
  encodeKeyCursor,
  keyCursorWhere,
} from "./lib/cursor.ts";

/** Derived from the runtime enums rather than hand-listed, so these stay in
 * sync with the Prisma schema without a second literal list to update
 * (mirrors routes/prs.ts's PR_ORIGIN_VALUES). */
const STATUS_VALUES: ReadonlySet<string> = new Set(Object.values(StatusEnum));
const REASON_CATEGORY_VALUES: ReadonlySet<string> = new Set(
  Object.values(ReasonCategoryEnum),
);

/** Statuses a reasonCategory may accompany — the check did not run to completion. */
const REASON_CATEGORY_ELIGIBLE_STATUSES: ReadonlySet<string> = new Set([
  StatusEnum.skipped,
  StatusEnum.timed_out,
]);

/**
 * Caller scope (SSP-6.10). `repos: null` = admin (unrestricted); an array
 * restricts to those repos ([] = zero access). `accountId: null` = no account
 * restriction (admin); a string restricts to rows in that account.
 */
/** Caller identity; the service applies its account and repo scope. */
export type VerificationCheckScope = Principal;

/** True when a parent task/PR row is visible under `scope`. */
function inScope(
  row: { repo: string | null; accountId: string },
  scope: VerificationCheckScope,
): boolean {
  if (scope.repos !== null && !(row.repo && scope.repos.includes(row.repo)))
    return false;
  if (scope.accountId !== null && row.accountId !== scope.accountId)
    return false;
  return true;
}

interface RecordVerificationCheckInput {
  /** Exactly one of taskId/prId is required. */
  taskId?: string | null;
  prId?: string | null;
  repo: string;
  /** Free-form check name: "install" | "lint" | "typecheck" | "unit" | "integration" | ... */
  checkName: string;
  status: VerificationCheckStatus;
  /** Only valid alongside status IN ('skipped', 'timed_out') — see this file's doc comment. */
  reasonCategory?: VerificationCheckReasonCategory | null;
  /** Only valid alongside reasonCategory === 'learned_skip'. */
  learnedFromCategory?: VerificationCheckReasonCategory | null;
  durationMs?: number | null;
  /** ISO timestamp. Defaults to the service's Clock.now() when omitted. */
  at?: string;
}

/** Paging and reduction options shared by every list mode. */
interface ListOpts {
  limit?: number;
  cursor?: string;
  /**
   * Reduce to the most recent row per checkName (sorted by checkName). Returns
   * every name in one response: `limit` and `cursor` are ignored and
   * `nextCursor` is null.
   */
  latest?: boolean;
}

/**
 * Most recent check per checkName: max by `at` (compared as instants; on a tie
 * the first row in input order wins), sorted by checkName with localeCompare.
 * Served by `?latest=true` and rendered as-is by the admin detail cards.
 */
export function latestPerCheckName<
  T extends { checkName: string; at: string | Date },
>(checks: T[]): T[] {
  const latestByName = new Map<string, T>();
  for (const check of checks) {
    const existing = latestByName.get(check.checkName);
    if (
      !existing ||
      new Date(check.at).getTime() > new Date(existing.at).getTime()
    ) {
      latestByName.set(check.checkName, check);
    }
  }
  return [...latestByName.values()].sort((a, b) =>
    a.checkName.localeCompare(b.checkName),
  );
}

/** Result from VerificationCheckService.listForTask/listForPr. */
interface ListVerificationChecksResult {
  checks: VerificationCheck[];
  total: number;
  /** Cursor for the next page; null on the last page. Route coerces undefined to null. */
  nextCursor?: string | null;
}

/** One (checkName, status) bucket of the verification-check summary. */
export interface VerificationCheckSummaryRow {
  checkName: string;
  status: VerificationCheckStatus;
  count: number;
}

/** Result of VerificationCheckService.summary. */
export interface VerificationCheckSummaryResult {
  checks: VerificationCheckSummaryRow[];
}

/** Raw list filters; empty strings count as absent. */
export interface VerificationCheckListQuery {
  taskId?: string;
  prId?: string;
  repo?: string;
  checkName?: string;
  since?: string;
}

/** The subset of VerificationCheckService the routes depend on. */
export interface VerificationCheckServiceLike {
  record(
    data: RecordVerificationCheckInput,
    scope: VerificationCheckScope,
  ): Promise<VerificationCheck>;
  listForTask(
    taskId: string,
    opts: ListOpts | undefined,
    scope: VerificationCheckScope,
  ): Promise<ListVerificationChecksResult>;
  listForPr(
    prId: string,
    opts: ListOpts | undefined,
    scope: VerificationCheckScope,
  ): Promise<ListVerificationChecksResult>;
  /**
   * LVB-4.4's history-walk mode: the last few outcomes for one check on one
   * repo, across ALL tasks/PRs — not scoped to a single parent. Ordered by
   * `at` DESCENDING (most recent first), a deliberate deviation from
   * listForTask/listForPr's ascending order — this mode exists so the
   * skip-locally learning trigger can walk backward from the most recent
   * outcome and detect a consecutive skipped/timed_out streak.
   */
  listByRepoAndCheck(
    repo: string,
    checkName: string,
    opts: ListOpts | undefined,
    scope: VerificationCheckScope,
  ): Promise<ListVerificationChecksResult>;
  /**
   * Window mode: every check recorded at or after `since` (on `at`), across
   * all tasks and PRs in the caller's account and repos, oldest first. Lets a
   * reader collect a window's checks in a few pages instead of one read per
   * task (adherence bulk enrichment).
   */
  listSince(
    since: string,
    opts: ListOpts | undefined,
    scope: VerificationCheckScope,
  ): Promise<ListVerificationChecksResult>;
  /**
   * The list endpoint's entry point: enforces that exactly one of `taskId`,
   * `prId`, (`repo` + `checkName`) or `since` is given (400 otherwise) and
   * dispatches to the matching mode.
   */
  listByQuery(
    query: VerificationCheckListQuery,
    opts: ListOpts | undefined,
    scope: VerificationCheckScope,
  ): Promise<ListVerificationChecksResult>;
  /**
   * Counts of verification checks recorded in `[from, to)` (on `at`), grouped
   * by checkName and status, in one aggregate query. Scoped to the caller's
   * account and repos. Sorted by checkName then status.
   */
  summary(
    range: { from: string; to: string },
    scope: VerificationCheckScope,
  ): Promise<VerificationCheckSummaryResult>;
}

/** Normalizes a possibly-empty-string/null/undefined id field to `string | null`. */
function normalizeId(value: string | null | undefined): string | null {
  return typeof value === "string" && value ? value : null;
}

function parseRangeBound(name: string, raw: string): Date {
  const d = new Date(raw);
  if (!raw || Number.isNaN(d.getTime())) {
    throw new BadRequestError(`${name} must be a valid ISO timestamp`);
  }
  return d;
}

export class VerificationCheckService implements VerificationCheckServiceLike {
  constructor(
    private prisma: PrismaClient,
    private clock: Clock = SystemClock(),
  ) {}

  async record(
    data: RecordVerificationCheckInput,
    scope: VerificationCheckScope,
  ): Promise<VerificationCheck> {
    const taskId = normalizeId(data.taskId);
    const prId = normalizeId(data.prId);

    if (taskId === null && prId === null) {
      throw new BadRequestError(
        "exactly one of taskId/prId is required — neither was provided",
      );
    }
    if (taskId !== null && prId !== null) {
      throw new BadRequestError(
        "exactly one of taskId/prId is required — both were provided",
      );
    }

    if (!data.repo) {
      throw new BadRequestError("repo is required");
    }
    if (!data.checkName) {
      throw new BadRequestError("checkName is required");
    }
    if (!STATUS_VALUES.has(data.status)) {
      throw new BadRequestError(
        `status '${data.status}' is not a valid VerificationCheckStatus`,
      );
    }

    const reasonCategory = data.reasonCategory ?? null;
    if (
      reasonCategory !== null &&
      !REASON_CATEGORY_VALUES.has(reasonCategory)
    ) {
      throw new BadRequestError(
        `reasonCategory '${reasonCategory}' is not a valid VerificationCheckReasonCategory`,
      );
    }
    // The load-bearing check (see this file's doc comment + LVB-4.4): a
    // ran_passed/ran_failed row must never carry a reasonCategory.
    if (
      reasonCategory !== null &&
      !REASON_CATEGORY_ELIGIBLE_STATUSES.has(data.status)
    ) {
      throw new BadRequestError(
        `reasonCategory may only be set when status is '${StatusEnum.skipped}' or '${StatusEnum.timed_out}' (got status '${data.status}') — a '${data.status}' row must never carry a reasonCategory`,
      );
    }

    const learnedFromCategory = data.learnedFromCategory ?? null;
    if (
      learnedFromCategory !== null &&
      !REASON_CATEGORY_VALUES.has(learnedFromCategory)
    ) {
      throw new BadRequestError(
        `learnedFromCategory '${learnedFromCategory}' is not a valid VerificationCheckReasonCategory`,
      );
    }
    if (
      learnedFromCategory !== null &&
      reasonCategory !== ReasonCategoryEnum.learned_skip
    ) {
      throw new BadRequestError(
        `learnedFromCategory may only be set when reasonCategory is '${ReasonCategoryEnum.learned_skip}'`,
      );
    }
    if (learnedFromCategory === ReasonCategoryEnum.learned_skip) {
      throw new BadRequestError(
        `learnedFromCategory must be the original root-cause category that triggered the learning, not '${ReasonCategoryEnum.learned_skip}' itself`,
      );
    }

    if (scope.repos !== null && !scope.repos.includes(data.repo)) {
      throw new ForbiddenError(`repo '${data.repo}' is not in this scope`);
    }

    // The parent must exist AND be visible to the caller — an out-of-scope id
    // is indistinguishable from a missing one so it can't be probed.
    const parent =
      taskId !== null
        ? await this.findScopedTask(taskId, scope)
        : await this.findScopedPr(prId as string, scope);

    return this.prisma.verificationCheck.create({
      data: {
        accountId: parent.accountId,
        taskId,
        prRecordId: prId,
        repo: data.repo,
        checkName: data.checkName,
        status: data.status,
        reasonCategory,
        learnedFromCategory,
        durationMs: data.durationMs ?? null,
        at: data.at ?? this.clock.now().toISOString(),
      },
    });
  }

  private async findScopedTask(
    id: string,
    scope: VerificationCheckScope,
  ): Promise<{ accountId: string }> {
    const task = await this.prisma.task.findUnique({
      where: { id },
      select: { id: true, repo: true, accountId: true },
    });
    if (!task || !inScope(task, scope)) {
      throw new NotFoundError("task not found");
    }
    return task;
  }

  private async findScopedPr(
    id: string,
    scope: VerificationCheckScope,
  ): Promise<{ accountId: string }> {
    const pr = await this.prisma.pullRequest.findUnique({
      where: { id },
      select: { id: true, repo: true, accountId: true },
    });
    if (!pr || !inScope(pr, scope)) {
      throw new NotFoundError("pr not found");
    }
    return pr;
  }

  async listByQuery(
    query: VerificationCheckListQuery,
    opts: ListOpts = {},
    scope: VerificationCheckScope,
  ): Promise<ListVerificationChecksResult> {
    const { taskId, prId, repo, checkName, since } = query;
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
    if (hasTask) return this.listForTask(taskId as string, opts, scope);
    if (hasPr) return this.listForPr(prId as string, opts, scope);
    if (hasSince) return this.listSince(since as string, opts, scope);
    return this.listByRepoAndCheck(
      repo as string,
      checkName as string,
      opts,
      scope,
    );
  }

  async listForTask(
    taskId: string,
    opts: ListOpts = {},
    scope: VerificationCheckScope,
  ): Promise<ListVerificationChecksResult> {
    await this.findScopedTask(taskId, scope);
    return this.list({ taskId }, opts, "asc");
  }

  async listForPr(
    prId: string,
    opts: ListOpts = {},
    scope: VerificationCheckScope,
  ): Promise<ListVerificationChecksResult> {
    await this.findScopedPr(prId, scope);
    return this.list({ prRecordId: prId }, opts, "asc");
  }

  async listByRepoAndCheck(
    repo: string,
    checkName: string,
    opts: ListOpts = {},
    scope: VerificationCheckScope,
  ): Promise<ListVerificationChecksResult> {
    if (!repo) {
      throw new BadRequestError("repo is required");
    }
    if (!checkName) {
      throw new BadRequestError("checkName is required");
    }
    // No single task/PR parent to existence-check here — this mode spans
    // every task/PR that ever recorded this repo+checkName pair, so an
    // unmatched repo/checkName just returns an empty list, not a 404. An
    // out-of-scope repo likewise returns an empty list (mirrors GET /prs).
    if (scope.repos !== null && !scope.repos.includes(repo)) {
      return { checks: [], total: 0 };
    }
    return this.list(
      {
        repo,
        checkName,
        ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
      },
      opts,
      "desc",
    );
  }

  async listSince(
    since: string,
    opts: ListOpts = {},
    scope: VerificationCheckScope,
  ): Promise<ListVerificationChecksResult> {
    const sinceDate = new Date(since);
    if (!since || Number.isNaN(sinceDate.getTime())) {
      throw new BadRequestError("since must be a valid ISO timestamp");
    }
    if (scope.repos !== null && scope.repos.length === 0) {
      return { checks: [], total: 0 };
    }
    // `at` is stored as an ISO string; normalise so the text comparison
    // matches the instant (e.g. "...00Z" vs "...00.000Z").
    return this.list(
      {
        at: { gte: sinceDate.toISOString() },
        ...(scope.repos !== null ? { repo: { in: scope.repos } } : {}),
        ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
      },
      opts,
      "asc",
    );
  }

  async summary(
    range: { from: string; to: string },
    scope: VerificationCheckScope,
  ): Promise<VerificationCheckSummaryResult> {
    const from = parseRangeBound("from", range.from);
    const to = parseRangeBound("to", range.to);
    if (from.getTime() >= to.getTime()) {
      throw new BadRequestError("from must be earlier than to");
    }
    // `at` is stored as an ISO-8601 string, so lexicographic comparison of
    // normalized ISO strings is chronological. Half-open: [from, to).
    const rows = await this.prisma.verificationCheck.groupBy({
      by: ["checkName", "status"],
      where: {
        at: { gte: from.toISOString(), lt: to.toISOString() },
        ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
        ...(scope.repos !== null ? { repo: { in: scope.repos } } : {}),
      },
      _count: { _all: true },
    });
    // Sorted in process: Postgres orders enum columns by declaration order,
    // not alphabetically, and the group count is tiny (names x 4 statuses).
    const byKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return {
      checks: rows
        .map((r) => ({
          checkName: r.checkName,
          status: r.status,
          count: r._count._all,
        }))
        .sort(
          (a, b) =>
            byKey(a.checkName, b.checkName) || byKey(a.status, b.status),
        ),
    };
  }

  private async list(
    where:
      | { taskId: string }
      | { prRecordId: string }
      | { repo: string; checkName: string; accountId?: string }
      | {
          at: { gte: string };
          repo?: { in: string[] };
          accountId?: string;
        },
    opts: ListOpts,
    order: "asc" | "desc",
  ): Promise<ListVerificationChecksResult> {
    if (opts.latest) {
      // Read ascending (the order admin reduces in) so ties resolve the same.
      const rows = await this.prisma.verificationCheck.findMany({
        where,
        orderBy: [{ at: "asc" }, { id: "asc" }],
      });
      const checks = latestPerCheckName(rows);
      return { checks, total: checks.length, nextCursor: null };
    }
    const limit = opts.limit ?? 50;
    const pageWhere =
      opts.cursor !== undefined
        ? {
            AND: [
              where,
              keyCursorWhere(decodeKeyCursor(opts.cursor), order, "at"),
            ],
          }
        : where;

    // Fetch limit+1 rows to learn whether another page exists.
    const [fetched, total] = await this.prisma.$transaction([
      this.prisma.verificationCheck.findMany({
        where: pageWhere,
        orderBy: [{ at: order }, { id: order }],
        take: limit + 1,
      }),
      this.prisma.verificationCheck.count({ where }),
    ]);
    const hasMore = fetched.length > limit;
    const checks = hasMore ? fetched.slice(0, limit) : fetched;
    const last = checks[checks.length - 1];
    const nextCursor =
      hasMore && last ? encodeKeyCursor({ key: last.at, id: last.id }) : null;

    return { checks, total, nextCursor };
  }
}
