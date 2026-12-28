/**
 * task-store/src/repo-cron-run-service.ts
 * RepoCronRunService — append-only record of every per-repo system-cron run
 * (PCR-1.1).
 *
 * One row per run; record() always inserts (two runs of the same cron for the
 * same repo are two rows). `machineState` is small non-finding state a cron
 * wants back on its next run (e.g. a Sentry project-to-repo mapping); list()
 * omits it unless `includeDetail` is set, latest() always returns it.
 *
 * Like CoverageSnapshot there is no parent Task/PullRequest: the route
 * resolves `accountId` and passes it in alongside the caller's scope.
 */

import type { Principal } from "./access-policy.ts";
import { resolveWriteAccount } from "./account-scope.ts";
import { BadRequestError, ForbiddenError } from "./errors.ts";
import { Prisma, type PrismaClient, type RepoCronRun } from "./index.ts";
import { cursorWhere, decodeCursor, encodeCursor } from "./lib/cursor.ts";
import { isOrgRepo } from "./validate.ts";

/** Caller identity; the service applies its account and repo scope. */
export type RepoCronRunScope = Principal;

export const REPO_CRON_RUN_OUTCOMES = ["ok", "no_op", "failed"] as const;
export type RepoCronRunOutcome = (typeof REPO_CRON_RUN_OUTCOMES)[number];

/** Routing-count keys inside `metrics` that must be non-negative integers. */
const ROUTING_COUNT_KEYS = ["auto", "review", "plan"] as const;

export interface RecordRepoCronRunInput {
  /**
   * Admin-token account override (the request body's `accountId`). The
   * service resolves the stamped account from the principal: an agent's own,
   * else this, else the principal's `?accountId=`, else a 422.
   */
  accountId?: string;
  cronId: string;
  repo: string;
  taskId?: string | null;
  /** ISO timestamp of the trigger slot. */
  scheduledFor?: string | null;
  startedAt: string;
  finishedAt: string;
  commitSha: string;
  outcome: string;
  metrics: unknown;
  machineState?: unknown;
}

export interface ListRepoCronRunsOptions {
  cronId?: string;
  repo?: string;
  /** Include `machineState` on each row (omitted by default). */
  includeDetail?: boolean;
  limit?: number;
  /** Opaque keyset cursor on (finishedAt, id), newest first. */
  cursor?: string;
}

export type RepoCronRunSummary = Omit<RepoCronRun, "machineState"> &
  Partial<Pick<RepoCronRun, "machineState">>;

export interface ListRepoCronRunsResult {
  runs: RepoCronRunSummary[];
  total: number;
  /** Cursor for the next page; null on the last page. Route coerces undefined to null. */
  nextCursor?: string | null;
}

/** Hard cap on repos per latest-per-repo call (filter length and result size). */
export const MAX_LATEST_BY_REPO = 500;

/** The subset of RepoCronRunService the routes depend on. */
export interface RepoCronRunServiceLike {
  record(
    data: RecordRepoCronRunInput,
    scope: RepoCronRunScope,
  ): Promise<RepoCronRun>;
  list(
    opts: ListRepoCronRunsOptions | undefined,
    scope: RepoCronRunScope,
  ): Promise<ListRepoCronRunsResult>;
  latest(
    cronId: string,
    repo: string,
    scope: RepoCronRunScope,
  ): Promise<RepoCronRun | null>;
  latestByRepo(
    cronId: string,
    repos: string[] | undefined,
    scope: RepoCronRunScope,
  ): Promise<RepoCronRunSummary[]>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseTimestamp(name: string, raw: unknown): Date {
  const d = typeof raw === "string" && raw ? new Date(raw) : null;
  if (!d || Number.isNaN(d.getTime())) {
    throw new BadRequestError(`${name} must be a valid ISO timestamp`);
  }
  return d;
}

function validateMetrics(metrics: unknown): Record<string, number> {
  if (!isPlainObject(metrics)) {
    throw new BadRequestError("metrics must be an object of numbers");
  }
  for (const [k, v] of Object.entries(metrics)) {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new BadRequestError(`metrics.${k} must be a finite number`);
    }
  }
  for (const k of ROUTING_COUNT_KEYS) {
    const v = metrics[k];
    if (v !== undefined && !(Number.isInteger(v) && (v as number) >= 0)) {
      throw new BadRequestError(`metrics.${k} must be a non-negative integer`);
    }
  }
  return metrics as Record<string, number>;
}

export class RepoCronRunService implements RepoCronRunServiceLike {
  constructor(private prisma: PrismaClient) {}

  async record(
    data: RecordRepoCronRunInput,
    scope: RepoCronRunScope,
  ): Promise<RepoCronRun> {
    // Resolved first so an unresolvable account is a 403/422 before any 400.
    const accountId = resolveWriteAccount(scope, data.accountId);
    if (!data.cronId) throw new BadRequestError("cronId is required");
    if (!data.repo || !isOrgRepo(data.repo)) {
      throw new BadRequestError("repo must be in 'owner/repo' form");
    }
    if (!data.commitSha) throw new BadRequestError("commitSha is required");
    if (!(REPO_CRON_RUN_OUTCOMES as readonly string[]).includes(data.outcome)) {
      throw new BadRequestError(
        `outcome must be one of: ${REPO_CRON_RUN_OUTCOMES.join(", ")}`,
      );
    }
    const startedAt = parseTimestamp("startedAt", data.startedAt);
    const finishedAt = parseTimestamp("finishedAt", data.finishedAt);
    const scheduledFor =
      data.scheduledFor === undefined || data.scheduledFor === null
        ? null
        : parseTimestamp("scheduledFor", data.scheduledFor);
    const metrics = validateMetrics(data.metrics);
    if (
      data.machineState !== undefined &&
      data.machineState !== null &&
      !isPlainObject(data.machineState)
    ) {
      throw new BadRequestError("machineState must be an object or null");
    }

    if (scope.repos !== null && !scope.repos.includes(data.repo)) {
      throw new ForbiddenError(`repo '${data.repo}' is not in this scope`);
    }

    return this.prisma.repoCronRun.create({
      data: {
        accountId,
        cronId: data.cronId,
        repo: data.repo,
        taskId: data.taskId || null,
        scheduledFor,
        startedAt,
        finishedAt,
        commitSha: data.commitSha,
        outcome: data.outcome,
        metrics,
        // JSON-null is not a valid nullable input; omit to store SQL NULL.
        ...(data.machineState ? { machineState: data.machineState } : {}),
      } as never,
    });
  }

  async list(
    opts: ListRepoCronRunsOptions = {},
    scope: RepoCronRunScope,
  ): Promise<ListRepoCronRunsResult> {
    const limit = opts.limit ?? 50;
    if (scope.repos !== null) {
      if (scope.repos.length === 0) return { runs: [], total: 0 };
      if (opts.repo && !scope.repos.includes(opts.repo)) {
        return { runs: [], total: 0 };
      }
    }
    const where = {
      ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
      ...(scope.repos !== null ? { repo: { in: scope.repos } } : {}),
      ...(opts.repo ? { repo: opts.repo } : {}),
      ...(opts.cronId ? { cronId: opts.cronId } : {}),
    };
    const pageWhere =
      opts.cursor !== undefined
        ? {
            AND: [
              where,
              cursorWhere(decodeCursor(opts.cursor), "desc", "finishedAt"),
            ],
          }
        : where;
    const [fetched, total] = await this.prisma.$transaction([
      this.prisma.repoCronRun.findMany({
        where: pageWhere,
        orderBy: [{ finishedAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        ...(opts.includeDetail ? {} : { omit: { machineState: true } }),
      }),
      this.prisma.repoCronRun.count({ where }),
    ]);
    const hasMore = fetched.length > limit;
    const runs = hasMore ? fetched.slice(0, limit) : fetched;
    const last = runs[runs.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursor({ createdAt: last.finishedAt, id: last.id })
        : null;
    return { runs, total, nextCursor };
  }

  async latest(
    cronId: string,
    repo: string,
    scope: RepoCronRunScope,
  ): Promise<RepoCronRun | null> {
    if (scope.repos !== null && !scope.repos.includes(repo)) return null;
    return this.prisma.repoCronRun.findFirst({
      where: {
        cronId,
        repo,
        outcome: { in: ["ok", "no_op"] },
        ...(scope.accountId !== null ? { accountId: scope.accountId } : {}),
      },
      orderBy: [{ finishedAt: "desc" }, { id: "desc" }],
    });
  }

  /**
   * Newest run (any outcome, like list()) per repo for one cron, in a single
   * DISTINCT ON query over the (accountId, cronId, repo, finishedAt) index.
   * Repos with no runs are absent; `machineState` is omitted. Bounded by
   * MAX_LATEST_BY_REPO rows.
   */
  async latestByRepo(
    cronId: string,
    repos: string[] | undefined,
    scope: RepoCronRunScope,
  ): Promise<RepoCronRunSummary[]> {
    if (!cronId) throw new BadRequestError("cronId is required");
    if (repos && repos.length > MAX_LATEST_BY_REPO) {
      throw new BadRequestError(
        `repos may list at most ${MAX_LATEST_BY_REPO} repositories`,
      );
    }
    let effective = repos ?? null;
    if (scope.repos !== null) {
      const allowed = scope.repos;
      effective = effective
        ? effective.filter((r) => allowed.includes(r))
        : allowed;
    }
    if (effective !== null && effective.length === 0) return [];

    const conds: Prisma.Sql[] = [Prisma.sql`"cronId" = ${cronId}`];
    if (scope.accountId !== null) {
      conds.push(Prisma.sql`"accountId" = ${scope.accountId}`);
    }
    if (effective !== null) {
      conds.push(Prisma.sql`"repo" IN (${Prisma.join(effective)})`);
    }
    return this.prisma.$queryRaw<RepoCronRunSummary[]>(Prisma.sql`
      SELECT DISTINCT ON ("repo")
        "id", "accountId", "cronId", "repo", "taskId", "scheduledFor",
        "startedAt", "finishedAt", "commitSha", "outcome", "metrics", "createdAt"
      FROM "RepoCronRun"
      WHERE ${Prisma.join(conds, " AND ")}
      ORDER BY "repo", "finishedAt" DESC, "id" DESC
      LIMIT ${MAX_LATEST_BY_REPO}
    `);
  }
}
