/**
 * task-store/src/readiness-summary-service.ts
 * ReadinessSummaryService — the fleet-level agent-readiness roll-up behind
 * GET /readiness/summary (RDY-4.1). Reads ReadinessSnapshot (RDY-1.2) and the
 * system-cron definitions; writes nothing.
 *
 * Definitions:
 *   - "latest" snapshot = newest by measuredAt per repo (ReadinessSnapshotService.latest).
 *   - A repo is stale when its latest snapshot is more than 7 days old. Stale
 *     repos are listed (stale: true) but excluded from percentAtOrAboveFloor,
 *     repoCount and levelDistribution.
 *   - percentAtOrAboveFloor = fresh repos at Level 3+ / fresh repos * 100
 *     (rounded to 1 decimal; null when there are no fresh repos).
 *   - trend = 12 trailing 7-day buckets ending at "now" (oldest first). Each
 *     bucket takes every repo's latest snapshot measured inside it; repos with
 *     no snapshot in the bucket are not counted that week.
 *   - A snapshot recorded under an older catalogue version is stale whatever
 *     its age: it is excluded from levels, the percentage and repoCount, and
 *     the repo is flagged `rescorePending` until it is re-scored. computeLevel
 *     treats a missing result as failing, so an old check list must never be
 *     re-read against the current catalogue. Older-version snapshots stay in
 *     the trend series, flagged by `catalogueVersions` / `catalogueChange` on
 *     the bucket, so history does not blank at a catalogue bump.
 *   - cronLevels (per repo) = computeCronLevels over the snapshot's effective
 *     check results; null for a stale repo.
 *   - A failing check is one whose effective result is fail: an `unknown`
 *     check counts as failing after 7 days or with no last result (the shared
 *     rule in plugins/shipwright/scripts/readiness-unknown.ts, also used by the scorer).
 *   - ownerRunning (per failing check) = the owner is "operator", or the owner
 *     id is enabled in the snapshot's account (the resolved cron: a built-in
 *     with no stored row there is disabled) and its repo scope is "all" or
 *     includes the repo.
 *   - levelChange (RDY-15.1) = current level minus the `level` metric (or
 *     `level_<cron>` per cron) on the newest ok `agent-readiness` run record
 *     finished at or before now minus `changeWindowDays` (1, 7, 30 default, 90);
 *     null when there is no such run/metric or the repo is stale.
 *   - crons (per fresh repo) = one entry per owning cron: level, levelChange,
 *     cronOff (disabled | out_of_scope), failingAtNextLevel, and open / waiting
 *     task counts (cron-origin tasks for the repo; waiting = blocked or hitl)
 *     plus the derived session slug. A cron with no definition is `disabled`
 *     for an unscoped caller and `out_of_scope` for a repo-scoped one.
 *   - anyOwnerRunning = some owning cron is enabled and covers the repo.
 */

import {
  type CheckResult,
  computeCronLevels,
  cronLevelMetric,
  READINESS_CATALOGUE,
  READINESS_CATALOGUE_VERSION,
  READINESS_OWNERS,
} from "../../plugins/shipwright/scripts/readiness-catalogue.ts";
import { effectiveResult } from "../../plugins/shipwright/scripts/readiness-unknown.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { deriveCronSession } from "./cron-session.ts";
import type { PrismaClient } from "./index.ts";
import {
  type ReadinessSnapshotScope,
  ReadinessSnapshotService,
} from "./readiness-snapshot-service.ts";
import { OPEN_STATUSES } from "./statuses.ts";
import type {
  ResolvedSystemCron,
  SystemCronServiceLike,
} from "./system-cron-service.ts";

/** Level at/above which a repo counts as "agent-ready". */
export const READINESS_FLOOR_LEVEL = 3;
/** A latest snapshot older than this is stale. */
export const READINESS_STALE_MS = 7 * 24 * 60 * 60 * 1000;
export const READINESS_TREND_WEEKS = 12;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
/** Owner that is not a system cron and is always considered running. */
export const OPERATOR_OWNER = "operator";

/** Run-record cron id the scorer records `level` / `level_<cron>` metrics under. */
export const READINESS_RUN_CRON_ID = "agent-readiness";
/** Accepted `changeWindowDays` values; the default is 30. */
export const READINESS_CHANGE_WINDOWS = [1, 7, 30, 90] as const;
export const DEFAULT_CHANGE_WINDOW_DAYS = 30;

export interface ReadinessSummaryFailingCheck {
  id: string;
  level: number;
  owner: string;
  ownerRunning: boolean;
  /** Catalogue title; falls back to the check id for an unknown check. */
  title: string;
  /** Reason recorded on the snapshot check, or null when none was recorded. */
  reason: string | null;
}

export type ReadinessCronOff = "disabled" | "out_of_scope";

export interface ReadinessSummaryCron {
  cron: string;
  level: number;
  /** Level now minus the level on the window-start run's `level_<cron>` metric. */
  levelChange: number | null;
  cronOff: ReadinessCronOff | null;
  /** True when a check owned by this cron fails at the cron's next level. */
  failingAtNextLevel: boolean;
  /** Tasks of this cron for this repo in an open status. */
  openTasks: number;
  /** Open tasks that are blocked or need a human (hitl). */
  waitingTasks: number;
  /** Session slug of the cron's tasks for this repo. */
  session: string | null;
}

export interface ReadinessSummaryRepo {
  repo: string;
  level: number;
  failingChecks: ReadinessSummaryFailingCheck[];
  scoredAt: string;
  stale: boolean;
  /** Catalogue version the latest snapshot was scored under; null when unrecorded. */
  catalogueVersion: number | null;
  /** True when the latest snapshot is from an older catalogue and awaits a re-score. */
  rescorePending: boolean;
  /** Level (0-5) per system cron id; null when the repo is stale. */
  cronLevels: Record<string, number> | null;
  /** Level now minus the level on the newest run finished at or before the window start; null when none or stale. */
  levelChange: number | null;
  /** True when at least one owning cron is enabled and covers the repo. */
  anyOwnerRunning: boolean;
  /** One entry per owning cron; empty for a stale repo. */
  crons: ReadinessSummaryCron[];
}

export interface ReadinessSummaryTrendPoint {
  /** ISO start of the 7-day bucket (inclusive). */
  weekStart: string;
  /** ISO end of the bucket (exclusive). */
  weekEnd: string;
  percentAtOrAboveFloor: number | null;
  repoCount: number;
  /** Distinct catalogue versions among the bucket's snapshots, ascending. */
  catalogueVersions: number[];
  /** True when the bucket holds an older-version snapshot (levels not comparable with the current catalogue). */
  catalogueChange: boolean;
}

export interface ReadinessSummary {
  /** The change window used for every `levelChange`. */
  changeWindowDays: number;
  percentAtOrAboveFloor: number | null;
  repoCount: number;
  staleCount: number;
  /** Repos whose latest snapshot is from an older catalogue (a subset of stale). */
  rescorePendingCount: number;
  levelDistribution: Record<"0" | "1" | "2" | "3" | "4" | "5", number>;
  repos: ReadinessSummaryRepo[];
  trend: ReadinessSummaryTrendPoint[];
}

export interface ReadinessSummaryServiceLike {
  summary(
    scope: ReadinessSnapshotScope,
    opts?: { changeWindowDays?: number },
  ): Promise<ReadinessSummary>;
}

/** A snapshot from an older catalogue version cannot be scored against this one. */
export function isOldCatalogue(version: string | null | undefined): boolean {
  return Number.parseInt(version ?? "", 10) < READINESS_CATALOGUE_VERSION;
}

function parseVersion(version: string | null | undefined): number | null {
  const n = Number.parseInt(version ?? "", 10);
  return Number.isFinite(n) ? n : null;
}

const titleById = new Map(READINESS_CATALOGUE.map((c) => [c.id, c.title]));

function pct(atFloor: number, total: number): number | null {
  return total === 0 ? null : Math.round((atFloor / total) * 1000) / 10;
}

export class ReadinessSummaryService implements ReadinessSummaryServiceLike {
  private snapshots: ReadinessSnapshotService;

  constructor(
    private prisma: PrismaClient,
    private systemCrons: SystemCronServiceLike,
    private clock: Clock = SystemClock(),
  ) {
    this.snapshots = new ReadinessSnapshotService(prisma, clock);
  }

  async summary(
    scope: ReadinessSnapshotScope,
    opts: { changeWindowDays?: number } = {},
  ): Promise<ReadinessSummary> {
    const changeWindowDays =
      opts.changeWindowDays ?? DEFAULT_CHANGE_WINDOW_DAYS;
    const now = this.clock.now();
    const nowMs = now.getTime();
    const windowStart = new Date(nowMs - changeWindowDays * DAY_MS);
    const trendStartMs = nowMs - READINESS_TREND_WEEKS * WEEK_MS;

    const emptyScope = scope.repos !== null && scope.repos.length === 0;
    const [latest, crons, window] = emptyScope
      ? [[], [], []]
      : await Promise.all([
          this.snapshots.latest(scope),
          this.systemCrons.list(scope, {
            accountId: scope.accountId,
          }),
          this.prisma.readinessSnapshot.findMany({
            where: {
              ...(scope.accountId !== null
                ? { accountId: scope.accountId }
                : {}),
              ...(scope.repos !== null ? { repo: { in: scope.repos } } : {}),
              measuredAt: { gte: new Date(trendStartMs) },
            },
            select: {
              repo: true,
              level: true,
              measuredAt: true,
              catalogueVersion: true,
            },
          }),
        ]);

    const cronsByKey = new Map<string, ResolvedSystemCron>();
    for (const cron of crons)
      cronsByKey.set(`${cron.accountId}|${cron.id}`, cron);

    const repoNames = [...new Set(latest.map((s) => s.repo))];
    const accountFilter =
      scope.accountId !== null ? { accountId: scope.accountId } : {};
    const [runs, tasks] =
      repoNames.length === 0
        ? [[], []]
        : await Promise.all([
            // Newest ok run per (account, repo) finished at or before the window start.
            this.prisma.repoCronRun.findMany({
              where: {
                ...accountFilter,
                cronId: READINESS_RUN_CRON_ID,
                outcome: "ok",
                repo: { in: repoNames },
                finishedAt: { lte: windowStart },
              },
              orderBy: { finishedAt: "desc" },
              distinct: ["accountId", "repo"],
              select: { accountId: true, repo: true, metrics: true },
            }),
            this.prisma.task.findMany({
              where: {
                ...accountFilter,
                originKind: "cron",
                originRef: { in: [...READINESS_OWNERS] },
                repo: { in: repoNames },
                status: { in: [...OPEN_STATUSES] },
              },
              select: {
                accountId: true,
                repo: true,
                originRef: true,
                status: true,
                hitl: true,
              },
            }),
          ]);
    const earlierMetrics = new Map<string, Record<string, unknown>>();
    for (const r of runs) {
      earlierMetrics.set(
        `${r.accountId}|${r.repo}`,
        (r.metrics ?? {}) as Record<string, unknown>,
      );
    }
    const taskCounts = new Map<string, { open: number; waiting: number }>();
    for (const t of tasks) {
      const key = `${t.accountId}|${t.repo}|${t.originRef}`;
      const c = taskCounts.get(key) ?? { open: 0, waiting: 0 };
      c.open += 1;
      if (t.status === "blocked" || t.hitl === true) c.waiting += 1;
      taskCounts.set(key, c);
    }
    const change = (
      current: number,
      earlier: Record<string, unknown> | undefined,
      metric: string,
    ): number | null => {
      const v = earlier?.[metric];
      return typeof v === "number" && Number.isFinite(v) ? current - v : null;
    };

    const ownerRunning = (
      accountId: string,
      repo: string,
      owner: string,
    ): boolean => {
      if (owner === OPERATOR_OWNER) return true;
      const cron = cronsByKey.get(`${accountId}|${owner}`);
      if (!cron?.enabled) return false;
      return cron.repoScope === "all" || cron.repos.includes(repo);
    };

    const levelDistribution = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } as Record<
      number,
      number
    >;
    let fresh = 0;
    let atFloor = 0;
    let staleCount = 0;
    let rescorePendingCount = 0;
    const repos: ReadinessSummaryRepo[] = latest.map((s) => {
      const rescorePending = isOldCatalogue(s.catalogueVersion);
      const stale =
        nowMs - s.measuredAt.getTime() > READINESS_STALE_MS || rescorePending;
      if (rescorePending) rescorePendingCount += 1;
      if (stale) {
        staleCount += 1;
      } else {
        fresh += 1;
        levelDistribution[s.level] = (levelDistribution[s.level] ?? 0) + 1;
        if (s.level >= READINESS_FLOOR_LEVEL) atFloor += 1;
      }
      const checks = s.checks as {
        id: string;
        level: number;
        result: string;
        owner: string;
        reason?: string;
        lastResult?: string | null;
        unknownSince?: string | null;
      }[];
      const effective: Record<string, CheckResult> = {};
      for (const c of checks) {
        effective[c.id] = effectiveResult(c, now);
      }
      const failing = checks.filter((c) => effectiveResult(c, now) === "fail");
      const cronLevels = stale ? null : computeCronLevels(effective);
      const earlier = earlierMetrics.get(`${s.accountId}|${s.repo}`);
      const crons: ReadinessSummaryCron[] = cronLevels
        ? READINESS_OWNERS.map((cronId) => {
            const level = cronLevels[cronId];
            const def = cronsByKey.get(`${s.accountId}|${cronId}`);
            const counts = taskCounts.get(`${s.accountId}|${s.repo}|${cronId}`);
            return {
              cron: cronId,
              level,
              levelChange: change(level, earlier, cronLevelMetric(cronId)),
              // A missing definition is out_of_scope only when the caller's
              // repo scope narrowed it away; an unscoped caller (admin) may
              // simply have an account with no stored row, i.e. disabled.
              cronOff: !def
                ? scope.repos !== null
                  ? ("out_of_scope" as const)
                  : ("disabled" as const)
                : !def.enabled
                  ? ("disabled" as const)
                  : def.repoScope === "all" || def.repos.includes(s.repo)
                    ? null
                    : ("out_of_scope" as const),
              failingAtNextLevel: failing.some(
                (c) => c.owner === cronId && c.level === level + 1,
              ),
              openTasks: counts?.open ?? 0,
              waitingTasks: counts?.waiting ?? 0,
              session: deriveCronSession({
                originKind: "cron",
                originRef: cronId,
                repo: s.repo,
              }),
            };
          })
        : [];
      return {
        repo: s.repo,
        level: s.level,
        cronLevels,
        levelChange: stale ? null : change(s.level, earlier, "level"),
        anyOwnerRunning: crons.some((c) => c.cronOff === null),
        crons,
        failingChecks: failing.map((c) => ({
          id: c.id,
          level: c.level,
          owner: c.owner,
          ownerRunning: ownerRunning(s.accountId, s.repo, c.owner),
          title: titleById.get(c.id) ?? c.id,
          reason: c.reason ?? null,
        })),
        scoredAt: s.measuredAt.toISOString(),
        stale,
        catalogueVersion: parseVersion(s.catalogueVersion),
        rescorePending,
      };
    });

    // Trend: bucket i (0 = oldest) covers [start+i*week, start+(i+1)*week).
    const trend: ReadinessSummaryTrendPoint[] = [];
    for (let i = 0; i < READINESS_TREND_WEEKS; i++) {
      const from = trendStartMs + i * WEEK_MS;
      const to = from + WEEK_MS;
      const newestPerRepo = new Map<
        string,
        { level: number; at: number; version: number | null }
      >();
      for (const row of window) {
        const at = row.measuredAt.getTime();
        // The final bucket also includes `now` itself.
        if (at < from || at >= to + (i === READINESS_TREND_WEEKS - 1 ? 1 : 0)) {
          continue;
        }
        const prev = newestPerRepo.get(row.repo);
        if (!prev || at > prev.at) {
          newestPerRepo.set(row.repo, {
            level: row.level,
            at,
            version: parseVersion(row.catalogueVersion),
          });
        }
      }
      const levels = [...newestPerRepo.values()];
      trend.push({
        weekStart: new Date(from).toISOString(),
        weekEnd: new Date(to).toISOString(),
        percentAtOrAboveFloor: pct(
          levels.filter((l) => l.level >= READINESS_FLOOR_LEVEL).length,
          levels.length,
        ),
        repoCount: levels.length,
        catalogueVersions: [
          ...new Set(
            levels.flatMap((l) => (l.version === null ? [] : [l.version])),
          ),
        ].sort((a, b) => a - b),
        catalogueChange: levels.some((l) =>
          isOldCatalogue(l.version === null ? null : String(l.version)),
        ),
      });
    }

    return {
      changeWindowDays,
      percentAtOrAboveFloor: pct(atFloor, fresh),
      repoCount: fresh,
      staleCount,
      rescorePendingCount,
      levelDistribution: {
        "0": levelDistribution[0] ?? 0,
        "1": levelDistribution[1] ?? 0,
        "2": levelDistribution[2] ?? 0,
        "3": levelDistribution[3] ?? 0,
        "4": levelDistribution[4] ?? 0,
        "5": levelDistribution[5] ?? 0,
      },
      repos,
      trend,
    };
  }
}
