/**
 * admin/src/coding/dev-task-adherence-compare.unit.test.ts
 * The adherence period comparison (readonly-mcp-server 6.2): one command over
 * two periods, steps ordered by contribution, splits, reasons of worsened
 * steps and the minimum-runs guard.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS, accountScope } from "./account-scope.ts";
import {
  type AdherenceCommand,
  type AdherenceReportOptions,
  adherenceCompare,
  buildAdherenceCompare,
  COMPARE_MIN_RUNS_DEFAULT,
  comparePeriods,
  type DevTaskAdherenceService,
} from "./dev-task-adherence.ts";

type Report = Awaited<ReturnType<DevTaskAdherenceService["report"]>>;

interface FakeStep {
  stepNumber: string;
  status: "ran" | "skipped" | "unmeasured";
  reason?: string;
  reasonSource?: string;
}

interface FakeRun {
  adherent: boolean;
  steps?: FakeStep[];
  repo?: string | null;
  agentId?: string | null;
  commandVariant?: string | null;
  pluginVersion?: string | null;
  notJudged?: true;
  taskBearing?: boolean;
  startedAt?: string;
}

function report(runs: FakeRun[], extra: object = {}): Report {
  return {
    runs: runs.map((r, i) => ({
      runId: `r${i}`,
      itemId: `T-${i}`,
      taskBearing: true,
      startedAt: "2026-01-10T09:00:00.000Z",
      steps: [],
      ...r,
    })),
    ...extra,
  } as unknown as Report;
}

/** `n` copies of a run. */
const times = (n: number, run: FakeRun): FakeRun[] =>
  Array.from({ length: n }, () => ({ ...run }));

const ran = (stepNumber: string): FakeStep => ({ stepNumber, status: "ran" });
const skip = (
  stepNumber: string,
  reasonSource?: string,
  reason?: string,
): FakeStep => ({
  stepNumber,
  status: "skipped",
  ...(reasonSource ? { reasonSource, reason } : {}),
});

const PERIODS = {
  current: { from: "2026-01-15T00:00:00.000Z", to: "2026-01-29T00:00:00.000Z" },
  baseline: {
    from: "2026-01-01T00:00:00.000Z",
    to: "2026-01-15T00:00:00.000Z",
  },
};

const ALL_RAN = ["5", "6", "6.5", "7", "8", "8.5"].map(ran);

describe("comparePeriods", () => {
  it("defaults the baseline to the period of the same length just before", () => {
    expect(comparePeriods(PERIODS.current)).toEqual(PERIODS);
  });

  it("keeps an explicit baseline", () => {
    const baseline = {
      from: "2025-12-01T00:00:00.000Z",
      to: "2025-12-08T00:00:00.000Z",
    };
    expect(comparePeriods(PERIODS.current, baseline).baseline).toEqual(
      baseline,
    );
  });

  it("refuses a period that does not end after it starts", () => {
    expect(() =>
      comparePeriods({ from: PERIODS.current.to, to: PERIODS.current.from }),
    ).toThrow();
  });
});

describe("buildAdherenceCompare", () => {
  it("returns rate, run counts and their change", () => {
    const c = buildAdherenceCompare(
      "dev-task",
      report([
        ...times(20, { adherent: true, steps: ALL_RAN }),
        ...times(5, { adherent: false, steps: [skip("6")] }),
      ]),
      report(times(20, { adherent: true, steps: ALL_RAN })),
      { scope: ALL_ACCOUNTS, periods: PERIODS },
    );
    expect(c.enoughData).toBe(true);
    expect(c.current).toMatchObject({ runs: 25, adherentRuns: 20, rate: 0.8 });
    expect(c.baseline).toMatchObject({ runs: 20, adherentRuns: 20, rate: 1 });
    expect(c.change.runs).toBe(5);
    expect(c.change.rate).toBeCloseTo(-0.2, 10);
    expect(c.current.from).toBe(PERIODS.current.from);
  });

  it("orders steps by contribution, the largest change in skipped per run first", () => {
    // Step 6: skipped 2/20 -> 4/20 (+0.1). Step 8: 0/20 -> 8/20 (+0.4).
    // Step 5: 4/20 -> 0/20 (-0.2).
    const base = [
      ...times(2, { adherent: false, steps: [skip("6"), skip("5")] }),
      ...times(2, { adherent: false, steps: [skip("5")] }),
      ...times(16, { adherent: true, steps: [] }),
    ];
    const cur = [
      ...times(4, { adherent: false, steps: [skip("6"), skip("8")] }),
      ...times(4, { adherent: false, steps: [skip("8")] }),
      ...times(12, { adherent: true, steps: [] }),
    ];
    const c = buildAdherenceCompare("dev-task", report(cur), report(base), {
      scope: ALL_ACCOUNTS,
      periods: PERIODS,
    });
    const order = (c.steps ?? []).map((s) => s.stepNumber);
    expect(order[0]).toBe("8");
    expect(order[1]).toBe("6");
    expect(order.at(-1)).toBe("5");
    const top = c.steps?.[0];
    expect(top?.contribution).toBeCloseTo(0.4, 10);
    expect(top?.current.skipped).toBe(8);
    expect(top?.baseline.skipped).toBe(0);
    // Skipped share is over measured results (ran + skipped).
    expect(top?.current.share).toBe(1);
    expect(top?.baseline.share).toBeNull();
    // Either share null -> no share change.
    expect(top?.shareChange).toBeNull();
    const five = c.steps?.find((s) => s.stepNumber === "5");
    expect(five?.contribution).toBeCloseTo(-0.2, 10);
    expect(five?.reasons).toBeUndefined();
  });

  it("groups the reasons of a worsened step by source, with the no-reason share and examples", () => {
    const cur = [
      ...times(3, {
        adherent: false,
        steps: [skip("8", "verification-check", "tool missing")],
      }),
      { adherent: false, steps: [skip("8", "verification-check", "flaky")] },
      { adherent: false, steps: [skip("8", "self-reported", "no time")] },
      ...times(15, { adherent: false, steps: [skip("8")] }),
    ];
    const c = buildAdherenceCompare(
      "dev-task",
      report(cur),
      report(times(20, { adherent: true, steps: [ran("8")] })),
      { scope: ALL_ACCOUNTS, periods: PERIODS },
    );
    const top = c.steps?.[0];
    expect(top?.stepNumber).toBe("8");
    // Skipped share 0/20 -> 20/20: current minus baseline.
    expect(top?.baseline.share).toBe(0);
    expect(top?.current.share).toBe(1);
    expect(top?.shareChange).toBe(1);
    expect(top?.reasons?.bySource).toEqual([
      {
        source: "verification-check",
        count: 4,
        reasons: [
          { reason: "tool missing", count: 3 },
          { reason: "flaky", count: 1 },
        ],
      },
      {
        source: "self-reported",
        count: 1,
        reasons: [{ reason: "no time", count: 1 }],
      },
    ]);
    expect(top?.reasons?.noReason).toBe(15);
    expect(top?.reasons?.noReasonShare).toBe(0.75);
    expect(top?.reasons?.examples).toHaveLength(10);
    expect(top?.reasons?.examples[0]).toMatchObject({
      runId: "r0",
      itemId: "T-0",
      reason: "tool missing",
      reasonSource: "verification-check",
    });
  });

  it("splits by repo, agent, command variant and plugin version when recorded", () => {
    const good = { adherent: true, steps: ALL_RAN };
    const mk = (n: number, run: FakeRun) => times(n, run);
    const base = [
      ...mk(10, {
        ...good,
        repo: "o/a",
        agentId: "x",
        commandVariant: "default",
      }),
      ...mk(10, {
        ...good,
        repo: "o/b",
        agentId: "y",
        commandVariant: "default",
      }),
    ];
    const cur = [
      ...mk(10, {
        ...good,
        repo: "o/a",
        agentId: "x",
        pluginVersion: "1.2.0",
        commandVariant: "default",
      }),
      ...mk(5, {
        ...good,
        repo: "o/b",
        agentId: "y",
        pluginVersion: "1.3.0",
        commandVariant: "default",
      }),
      ...mk(5, {
        adherent: false,
        steps: [skip("8")],
        repo: "o/b",
        agentId: "y",
        pluginVersion: "1.3.0",
        commandVariant: "default",
      }),
    ];
    const c = buildAdherenceCompare("dev-task", report(cur), report(base), {
      scope: ALL_ACCOUNTS,
      periods: PERIODS,
    });
    const byRepo = c.splits?.byRepo ?? [];
    expect(byRepo.map((r) => [r.key, r.rateChange])).toEqual([
      ["o/b", -0.5],
      ["o/a", 0],
    ]);
    expect(byRepo[0].current).toEqual({ runs: 10, adherentRuns: 5, rate: 0.5 });
    expect(c.splits?.byAgent.map((r) => r.key)).toEqual(["y", "x"]);
    expect(c.splits?.byCommandVariant.map((r) => r.key)).toEqual(["default"]);
    // Plugin version is recorded only in the current period: no change, so
    // the rows fall back to key order.
    expect(
      c.splits?.byPluginVersion.map((r) => [
        r.key,
        r.current.rate,
        r.rateChange,
      ]),
    ).toEqual([
      ["1.2.0", 1, null],
      ["1.3.0", 0.5, null],
    ]);
  });

  it("filters by repo and ignores silent ticks", () => {
    const c = buildAdherenceCompare(
      "dev-task",
      report([
        ...times(3, { adherent: true, repo: "o/a" }),
        ...times(2, { adherent: false, repo: "o/b" }),
        { adherent: true, taskBearing: false },
      ]),
      report(times(4, { adherent: true, repo: "o/a" })),
      { scope: ALL_ACCOUNTS, periods: PERIODS, repo: "o/a", minRuns: 1 },
    );
    expect([c.current.runs, c.baseline.runs]).toEqual([3, 4]);
    expect(c.repo).toBe("o/a");
  });

  it("keeps not-judged runs out of runs and rate", () => {
    const c = buildAdherenceCompare(
      "dev-task",
      report([{ adherent: true }, { adherent: false, notJudged: true }]),
      report([{ adherent: true }]),
      { scope: ALL_ACCOUNTS, periods: PERIODS, minRuns: 1 },
    );
    expect(c.current).toMatchObject({ runs: 1, notJudgedRuns: 1, rate: 1 });
  });
});

describe("minimum-runs guard", () => {
  it("defaults the minimum to 20", () => {
    expect(COMPARE_MIN_RUNS_DEFAULT).toBe(20);
  });

  it("returns enoughData false with the counts when a period has 5 runs", () => {
    const c = buildAdherenceCompare(
      "dev-task",
      report(times(5, { adherent: false, steps: [skip("8")] })),
      report(times(30, { adherent: true, steps: ALL_RAN })),
      { scope: ALL_ACCOUNTS, periods: PERIODS },
    );
    expect(c.enoughData).toBe(false);
    expect(c.minRuns).toBe(20);
    expect([c.current.runs, c.baseline.runs]).toEqual([5, 30]);
    expect(c.steps).toBeUndefined();
    expect(c.splits).toBeUndefined();
  });

  it("checks the baseline too, and honours a configured minimum", () => {
    const cur = report(times(25, { adherent: true }));
    const base = report(times(19, { adherent: true }));
    expect(
      buildAdherenceCompare("dev-task", cur, base, {
        scope: ALL_ACCOUNTS,
        periods: PERIODS,
      }).enoughData,
    ).toBe(false);
    const ok = buildAdherenceCompare("dev-task", cur, base, {
      scope: ALL_ACCOUNTS,
      periods: PERIODS,
      minRuns: 10,
    });
    expect([ok.enoughData, ok.minRuns]).toEqual([true, 10]);
    expect(ok.steps).toBeDefined();
  });

  it("carries truncated from either period", () => {
    const c = buildAdherenceCompare(
      "patch",
      report([]),
      report([], { truncated: true }),
      { scope: ALL_ACCOUNTS, periods: PERIODS },
    );
    expect(c.truncated).toBe(true);
    expect(c.enoughData).toBe(false);
  });
});

describe("adherenceCompare", () => {
  it("reads one command in bulk for each period, default dev-task", async () => {
    const calls: {
      from?: string;
      to?: string;
      agent?: string;
      command?: AdherenceCommand;
      options?: AdherenceReportOptions;
    }[] = [];
    const service = {
      report: async (
        from?: string,
        to?: string,
        agent?: string,
        command?: AdherenceCommand,
        options?: AdherenceReportOptions,
      ) => {
        calls.push({ from, to, agent, command, options });
        return report([{ adherent: true }]);
      },
    };
    const c = await adherenceCompare(service, {
      from: PERIODS.current.from,
      to: PERIODS.current.to,
      scope: accountScope("acct-1"),
      agent: "agent-7",
    });
    expect(c.command).toBe("dev-task");
    expect(c.baseline.from).toBe(PERIODS.baseline.from);
    expect(calls.map((x) => [x.from, x.to, x.command, x.agent])).toEqual([
      [PERIODS.current.from, PERIODS.current.to, "dev-task", "agent-7"],
      [PERIODS.baseline.from, PERIODS.baseline.to, "dev-task", "agent-7"],
    ]);
    for (const x of calls) {
      expect(x.options).toMatchObject({
        bulk: true,
        skipCost: true,
        scope: accountScope("acct-1"),
      });
    }
    expect([c.accountId, c.agent, c.enoughData]).toEqual([
      "acct-1",
      "agent-7",
      false,
    ]);
  });
});
