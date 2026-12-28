/**
 * admin/src/coding/runs-summary.unit.test.ts
 * Pure aggregation behind GET /agents/all/cron-runs/summary: runs, cost,
 * tokens and duration by command, agent and day.
 */

import { describe, expect, it } from "bun:test";
import { buildRunsSummary, type RunSummaryRow } from "./runs-summary.ts";

const usage = (n: number, cost: number) => ({
  inputTokens: n,
  outputTokens: n * 2,
  cacheReadTokens: n * 3,
  cacheCreationTokens: n * 4,
  costUsd: cost,
});

function row(over: Partial<RunSummaryRow> = {}): RunSummaryRow {
  return {
    agentId: "a1",
    command: "shipwright-dev-task",
    startedAt: new Date("2026-01-02T09:00:00Z"),
    completedAt: new Date("2026-01-02T09:10:00Z"),
    modelBreakdown: [usage(1, 0.5)],
    ...over,
  };
}

describe("buildRunsSummary", () => {
  it("returns zeroed totals and empty groups for no runs", () => {
    const s = buildRunsSummary([], {});
    expect(s).toEqual({
      from: null,
      to: null,
      accountId: null,
      totals: {
        runs: 0,
        costUsd: 0,
        tokens: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheCreation: 0,
          total: 0,
        },
        durationMs: 0,
      },
      byCommand: [],
      byAgent: [],
      byDay: [],
    });
  });

  it("groups by command, agent and UTC day, summing every model breakdown", () => {
    const s = buildRunsSummary(
      [
        row(),
        row({ modelBreakdown: [usage(1, 0.5), usage(2, 1)] }),
        row({
          agentId: "a2",
          command: "shipwright-review",
          startedAt: new Date("2026-01-03T23:30:00Z"),
          completedAt: new Date("2026-01-04T00:30:00Z"),
        }),
      ],
      {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        accountId: "acct",
      },
    );
    expect(s.accountId).toBe("acct");
    expect(s.totals.runs).toBe(3);
    expect(s.totals.costUsd).toBeCloseTo(2.5);
    expect(s.totals.durationMs).toBe(10 * 60_000 * 2 + 60 * 60_000);
    // 1 + (1 + 2) + 1 = 5 input; output is double, cache read triple, creation quadruple
    expect(s.totals.tokens).toEqual({
      input: 5,
      output: 10,
      cacheRead: 15,
      cacheCreation: 20,
      total: 50,
    });
    expect(s.byCommand.map((g) => [g.command, g.runs])).toEqual([
      ["shipwright-dev-task", 2],
      ["shipwright-review", 1],
    ]);
    expect(s.byAgent.map((g) => [g.agentId, g.runs])).toEqual([
      ["a1", 2],
      ["a2", 1],
    ]);
    expect(s.byDay.map((g) => [g.day, g.runs])).toEqual([
      ["2026-01-02", 2],
      ["2026-01-03", 1],
    ]);
  });

  it("counts a run with no completedAt but adds no duration for it", () => {
    const s = buildRunsSummary([row({ completedAt: null })], {});
    expect(s.totals.runs).toBe(1);
    expect(s.totals.durationMs).toBe(0);
  });

  it("counts a run with no model breakdown with zero cost and tokens", () => {
    const s = buildRunsSummary([row({ modelBreakdown: [] })], {});
    expect(s.totals.runs).toBe(1);
    expect(s.totals.costUsd).toBe(0);
    expect(s.totals.tokens.total).toBe(0);
  });

  it("flags truncated when told the read hit its cap", () => {
    expect(buildRunsSummary([row()], {}, true).truncated).toBe(true);
    expect(buildRunsSummary([row()], {}).truncated).toBeUndefined();
  });
});
