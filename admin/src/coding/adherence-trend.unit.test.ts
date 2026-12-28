/**
 * admin/src/coding/adherence-trend.unit.test.ts
 * The adherence trend (readonly-mcp-server 6.1): bulk run rows bucketed by
 * UTC day or ISO week of startedAt, with the summary's per-step counts.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS, accountScope } from "./account-scope.ts";
import {
  type AdherenceCommand,
  type AdherenceReportOptions,
  AdherenceService,
  adherenceTrend,
  buildAdherenceSummary,
  buildAdherenceTrend,
  buildReport,
  buildRunAdherence,
  REQUIRED_STEPS,
  trendBucketStart,
} from "./adherence.ts";

type Report = Awaited<ReturnType<AdherenceService["report"]>>;

interface FakeRun {
  startedAt: string | null;
  repo?: string | null;
  adherent: boolean;
  notJudged?: true;
  taskBearing?: boolean;
  status?: "ran" | "skipped" | "unmeasured";
}

const step = REQUIRED_STEPS[0].stepNumber;

function report(runs: FakeRun[], extra: object = {}): Report {
  return {
    runs: runs.map((r, i) => ({
      runId: `r${i}`,
      taskBearing: true,
      steps: [{ stepNumber: step, status: r.status ?? "ran" }],
      ...r,
    })),
    ...extra,
  } as unknown as Report;
}

describe("trendBucketStart", () => {
  it("keys a day by its UTC date", () => {
    expect(trendBucketStart(new Date("2026-01-07T23:59:59Z"), "day")).toBe(
      "2026-01-07",
    );
  });

  it("keys a week by its Monday, Sunday included", () => {
    const w = (iso: string) => trendBucketStart(new Date(iso), "week");
    expect(w("2026-01-05T00:00:00Z")).toBe("2026-01-05");
    expect(w("2026-01-11T23:00:00Z")).toBe("2026-01-05");
    expect(w("2026-01-12T00:00:00Z")).toBe("2026-01-12");
    // Crosses a month and year boundary.
    expect(w("2026-01-01T10:00:00Z")).toBe("2025-12-29");
  });
});

describe("buildAdherenceTrend", () => {
  const runs: FakeRun[] = [
    { startedAt: "2026-01-05T09:00:00Z", adherent: true },
    { startedAt: "2026-01-06T09:00:00Z", adherent: true },
    { startedAt: "2026-01-13T09:00:00Z", adherent: true },
    { startedAt: "2026-01-14T09:00:00Z", adherent: false, status: "skipped" },
  ];

  it("returns two weekly buckets with the lower rate in week 2", () => {
    const t = buildAdherenceTrend("dev-task", report(runs));
    expect(
      t.buckets.map((b) => [b.bucketStart, b.runs, b.adherentRuns, b.rate]),
    ).toEqual([
      ["2026-01-05", 2, 2, 1],
      ["2026-01-12", 2, 1, 0.5],
    ]);
  });

  it("counts followed/skipped/unmeasured per step within each bucket", () => {
    const t = buildAdherenceTrend("dev-task", report(runs));
    const at = (i: number) => t.buckets[i].steps[0];
    expect(at(0)).toMatchObject({
      stepNumber: step,
      followed: 2,
      skipped: 0,
      unmeasured: 0,
    });
    expect(at(1)).toMatchObject({ followed: 1, skipped: 1, unmeasured: 0 });
    expect(t.buckets[0].steps).toHaveLength(REQUIRED_STEPS.length);
  });

  it("buckets by day when asked, oldest first", () => {
    const t = buildAdherenceTrend("dev-task", report([...runs].reverse()), {
      bucket: "day",
    });
    expect(t.buckets.map((b) => b.bucketStart)).toEqual([
      "2026-01-05",
      "2026-01-06",
      "2026-01-13",
      "2026-01-14",
    ]);
  });

  it("keeps not-judged runs out of runs and rate, and null-rates an empty bucket", () => {
    const t = buildAdherenceTrend(
      "dev-task",
      report([
        { startedAt: "2026-01-05T09:00:00Z", adherent: false, notJudged: true },
        { startedAt: "2026-01-12T09:00:00Z", adherent: true },
        { startedAt: "2026-01-12T10:00:00Z", adherent: false, notJudged: true },
      ]),
    );
    expect(t.buckets[0]).toMatchObject({
      runs: 0,
      adherentRuns: 0,
      notJudgedRuns: 1,
      rate: null,
    });
    expect(t.buckets[1]).toMatchObject({
      runs: 1,
      adherentRuns: 1,
      notJudgedRuns: 1,
      rate: 1,
    });
  });

  it("ignores silent ticks and runs with no start, and filters by repo", () => {
    const t = buildAdherenceTrend(
      "dev-task",
      report([
        { startedAt: "2026-01-05T09:00:00Z", adherent: true, repo: "o/a" },
        { startedAt: "2026-01-05T10:00:00Z", adherent: false, repo: "o/b" },
        {
          startedAt: "2026-01-05T11:00:00Z",
          adherent: true,
          taskBearing: false,
        },
        { startedAt: null, adherent: true, repo: "o/a" },
      ]),
      { repo: "o/a" },
    );
    expect(t.buckets).toHaveLength(1);
    expect(t.buckets[0]).toMatchObject({ runs: 1, adherentRuns: 1 });
  });

  it("carries truncated and returns no buckets for no runs", () => {
    expect(
      buildAdherenceTrend("patch", report([], { truncated: true })),
    ).toEqual({ command: "patch", buckets: [], truncated: true });
  });
});

describe("adherenceTrend", () => {
  function fake() {
    const calls: {
      agent?: string;
      command?: AdherenceCommand;
      options?: AdherenceReportOptions;
    }[] = [];
    return {
      calls,
      service: {
        report: async (
          _f?: string,
          _t?: string,
          agent?: string,
          command?: AdherenceCommand,
          options?: AdherenceReportOptions,
        ) => {
          calls.push({ agent, command, options });
          return report([
            { startedAt: "2026-01-05T09:00:00Z", adherent: true },
          ]);
        },
      },
    };
  }

  it("reads all three commands in bulk by default, week buckets", async () => {
    const { calls, service } = fake();
    const t = await adherenceTrend(service, { scope: accountScope("acct-1") });
    expect(t.commands.map((c) => c.command)).toEqual([
      "dev-task",
      "review",
      "patch",
    ]);
    expect(t.bucket).toBe("week");
    expect(t.accountId).toBe("acct-1");
    for (const c of calls) {
      expect(c.options).toMatchObject({
        bulk: true,
        skipCost: true,
        scope: accountScope("acct-1"),
      });
    }
  });

  it("narrows to one command and passes the agent filter as the agent id", async () => {
    const { calls, service } = fake();
    const t = await adherenceTrend(service, {
      scope: ALL_ACCOUNTS,
      command: "review",
      agent: "agent-7",
      repo: "o/a",
    });
    expect(t.commands.map((c) => c.command)).toEqual(["review"]);
    expect(calls).toHaveLength(1);
    expect(calls[0].agent).toBe("agent-7");
    expect([t.agent, t.repo, t.accountId]).toEqual(["agent-7", "o/a", null]);
    // The fake run has no repo, so the repo filter empties the buckets.
    expect(t.commands[0].buckets).toEqual([]);
  });
});

describe("adherenceTrend over a retried task", () => {
  // Two raw cron rows for one item in one session (a retry), starting in
  // different ISO weeks: 2026-01-05 (Mon) and 2026-01-13 (Tue).
  const rawRow = (id: string, startedAt: string, completedAt: string) => ({
    id,
    agentId: "agent-1",
    itemId: "T-1",
    sessionId: "session-1",
    contextFingerprint: null,
    commandVariant: null,
    pluginVersion: null,
    startedAt: new Date(startedAt),
    completedAt: new Date(completedAt),
    turns: 1,
    baselineContextTokens: null,
    skillUsage: [
      { kind: "agent", name: "general-purpose", invocations: 1, model: null },
    ],
  });
  const service = new AdherenceService({
    agentCronRun: {
      findMany: async () => [
        rawRow("first", "2026-01-05T09:00:00Z", "2026-01-05T09:30:00Z"),
        rawRow("retry", "2026-01-13T09:00:00Z", "2026-01-13T09:30:00Z"),
      ],
    },
  } as never);

  it("counts the task once, in the bucket of its first run's start", async () => {
    const t = await adherenceTrend(service, {
      scope: ALL_ACCOUNTS,
      command: "dev-task",
    });
    expect(t.commands[0].buckets.map((b) => [b.bucketStart, b.runs])).toEqual([
      ["2026-01-05", 1],
    ]);
  });
});

describe("dev-task step 10 in the summary and the trend", () => {
  const scored = (ciGateResult: string | null) => {
    const run = buildRunAdherence(
      REQUIRED_STEPS,
      { id: "r1", itemId: "T-1", contextFingerprint: null },
      [],
      {
        task: {
          repo: "o/r",
          startedAt: null,
          pr: null,
          prCreatedAt: null,
          ciGateResult,
        },
        checks: [],
        pr: null,
      },
    );
    run.startedAt = "2026-01-05T09:00:00Z";
    return buildReport(REQUIRED_STEPS, [run]);
  };
  const counts = (ciGateResult: string | null) => {
    const report = scored(ciGateResult);
    const summary = buildAdherenceSummary("dev-task", report);
    const [bucket] = buildAdherenceTrend("dev-task", report).buckets;
    return [summary, bucket].map((view) => {
      const s = view.steps.find((x) => x.stepNumber === "10");
      return [s?.followed, s?.skipped, s?.unmeasured];
    });
  };

  it("counts followed with a stored ciGateResult, unmeasured without one", () => {
    expect(counts("passed")).toEqual([
      [1, 0, 0],
      [1, 0, 0],
    ]);
    expect(counts(null)).toEqual([
      [0, 0, 1],
      [0, 0, 1],
    ]);
  });
});
