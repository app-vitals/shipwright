/**
 * admin/src/coding/runs-summary.ts
 * Runs, cost, tokens and duration by command, agent and day, read from the
 * cron-run records (AgentCronRun + its per-model breakdown). Backs
 * GET /agents/all/cron-runs/summary, which the metrics service reads for
 * /metrics/runs/summary.
 *
 * A run's command is the name of the phase cron that dispatched it (e.g.
 * `shipwright-dev-task`), falling back to its top-level cron's name for runs
 * with no phase cron (`unknown` when that has no name). Skipped ticks are not runs. Cron runs carry no repo, so
 * there is no repo dimension.
 */

import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";

/** Most runs one summary reads; past it the response is flagged `truncated`. */
export const RUNS_SUMMARY_MAX_RUNS = 50_000;

export interface RunsSummaryTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  total: number;
}

export interface RunsSummaryGroup {
  runs: number;
  costUsd: number;
  tokens: RunsSummaryTokens;
  /** Sum of completedAt - startedAt; runs that never completed add nothing. */
  durationMs: number;
}

export interface RunsSummary {
  from: string | null;
  to: string | null;
  accountId: string | null;
  totals: RunsSummaryGroup;
  byCommand: Array<{ command: string } & RunsSummaryGroup>;
  byAgent: Array<{ agentId: string } & RunsSummaryGroup>;
  /** One row per UTC day (YYYY-MM-DD) of startedAt, oldest first. */
  byDay: Array<{ day: string } & RunsSummaryGroup>;
  truncated?: true;
}

export interface RunSummaryRow {
  agentId: string;
  command: string;
  startedAt: Date;
  completedAt: Date | null;
  modelBreakdown: Array<{
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    costUsd: number;
  }>;
}

const emptyGroup = (): RunsSummaryGroup => ({
  runs: 0,
  costUsd: 0,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 },
  durationMs: 0,
});

function addRun(group: RunsSummaryGroup, run: RunSummaryRow): void {
  group.runs += 1;
  if (run.completedAt) {
    group.durationMs += Math.max(
      0,
      run.completedAt.getTime() - run.startedAt.getTime(),
    );
  }
  for (const m of run.modelBreakdown) {
    group.costUsd += m.costUsd;
    group.tokens.input += m.inputTokens;
    group.tokens.output += m.outputTokens;
    group.tokens.cacheRead += m.cacheReadTokens;
    group.tokens.cacheCreation += m.cacheCreationTokens;
    group.tokens.total +=
      m.inputTokens +
      m.outputTokens +
      m.cacheReadTokens +
      m.cacheCreationTokens;
  }
}

function groupBy(
  rows: RunSummaryRow[],
  keyOf: (r: RunSummaryRow) => string,
): Array<[string, RunsSummaryGroup]> {
  const groups = new Map<string, RunsSummaryGroup>();
  for (const r of rows) {
    const key = keyOf(r);
    const g = groups.get(key) ?? emptyGroup();
    groups.set(key, g);
    addRun(g, r);
  }
  return [...groups];
}

/** Reduce run rows to the summary. Groups are ordered by first appearance (day: by date). */
export function buildRunsSummary(
  rows: RunSummaryRow[],
  window: { from?: string; to?: string; accountId?: string },
  truncated = false,
): RunsSummary {
  const totals = emptyGroup();
  for (const r of rows) addRun(totals, r);
  return {
    from: window.from ?? null,
    to: window.to ?? null,
    accountId: window.accountId ?? null,
    totals,
    byCommand: groupBy(rows, (r) => r.command).map(([command, g]) => ({
      command,
      ...g,
    })),
    byAgent: groupBy(rows, (r) => r.agentId).map(([agentId, g]) => ({
      agentId,
      ...g,
    })),
    byDay: groupBy(rows, (r) => r.startedAt.toISOString().slice(0, 10))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([day, g]) => ({ day, ...g })),
    ...(truncated ? { truncated: true as const } : {}),
  };
}

export class RunsSummaryService {
  constructor(private readonly prisma: PrismaClient) {}

  async summary(window: {
    from?: string;
    to?: string;
    accountId?: string;
  }): Promise<RunsSummary> {
    const { from, to, accountId } = window;
    const startedAt: { gte?: Date; lt?: Date } = {};
    if (from) startedAt.gte = new Date(from);
    if (to) startedAt.lt = new Date(to);
    const found = await this.prisma.agentCronRun.findMany({
      where: {
        skipped: false,
        ...(accountId ? { cron: { agent: { accountId } } } : {}),
        ...(from || to ? { startedAt } : {}),
      },
      select: {
        agentId: true,
        startedAt: true,
        completedAt: true,
        cron: { select: { name: true } },
        phaseCron: { select: { name: true } },
        modelBreakdown: {
          select: {
            inputTokens: true,
            outputTokens: true,
            cacheReadTokens: true,
            cacheCreationTokens: true,
            costUsd: true,
          },
        },
      },
      orderBy: { startedAt: "asc" },
      take: RUNS_SUMMARY_MAX_RUNS + 1,
    });
    const truncated = found.length > RUNS_SUMMARY_MAX_RUNS;
    const rows: RunSummaryRow[] = found
      .slice(0, RUNS_SUMMARY_MAX_RUNS)
      .map((r) => ({
        agentId: r.agentId,
        command: r.phaseCron?.name ?? r.cron.name ?? "unknown",
        startedAt: r.startedAt,
        completedAt: r.completedAt,
        modelBreakdown: r.modelBreakdown,
      }));
    return buildRunsSummary(rows, window, truncated);
  }
}
