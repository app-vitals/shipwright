/**
 * admin/src/coding/dev-task-adherence-lost-record.integration.test.ts
 * Runs whose record was lost (adherence-reasons 3.4): report, per-item rows
 * and summary, over an in-memory cron-run source.
 * Real DevTaskAdherenceService with an in-memory cron-run source (honouring
 * the where clause the service builds) and injected task-store fetchers.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS } from "./account-scope.ts";
import {
  adherenceSummary,
  DevTaskAdherenceService,
  REQUIRED_STEPS,
} from "./dev-task-adherence.ts";

interface Row {
  id: string;
  agentId: string;
  accountId: string;
  itemId: string | null;
  skipped: boolean;
  skipReason: string | null;
  startedAt: Date;
  completedAt: Date | null;
  sessionId?: string | null;
  phase?: "dev-task" | "review" | "patch";
  skillUsage: { kind: string; name: string; invocations: number }[];
}

const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000);

const row = (
  id: string,
  itemId: string | null,
  min: number,
  o: Partial<Row> = {},
): Row => ({
  id,
  agentId: "agent-a",
  accountId: "acct-1",
  itemId,
  skipped: false,
  skipReason: null,
  startedAt: at(min),
  completedAt: at(min + 5),
  skillUsage: [],
  ...o,
});

function makeService(rows: Row[], fetchers: object = {}) {
  const prisma = {
    agentCronRun: {
      findMany: async ({
        where,
        orderBy,
      }: {
        where: {
          skipped: boolean;
          phaseCron?: { name: string };
          itemId?: { in: string[] };
          cron?: { agent?: { accountId?: string } };
        };
        orderBy?: unknown;
      }) => {
        void orderBy;
        const ids: string[] | undefined = where.itemId?.in;
        const acct: string | undefined = where.cron?.agent?.accountId;
        return rows
          .filter((r) => r.skipped === where.skipped)
          .filter(
            (r) =>
              !where.phaseCron ||
              !r.phase ||
              where.phaseCron.name === `shipwright-${r.phase}`,
          )
          .filter((r) => !ids || (r.itemId !== null && ids.includes(r.itemId)))
          .filter((r) => !acct || r.accountId === acct)
          .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
      },
    },
  };
  return new DevTaskAdherenceService(prisma as never, REQUIRED_STEPS, fetchers);
}

const gate = (outcome: string, extra: object = {}, atMin = 3) => ({
  field: "gate",
  method: "recordGate",
  at: at(atMin).toISOString(),
  newValue: JSON.stringify({
    phase: "dev-task",
    outcome,
    missing: [],
    mode: "report",
    ...extra,
  }),
});

const IMPL = [{ kind: "agent", name: "general-purpose", invocations: 2 }];
const lostRow = (
  id: string,
  itemId: string,
  min: number,
  o: Partial<Row> = {},
) => row(id, itemId, min, { completedAt: null, skillUsage: [], ...o });
const LOST = "run did not finish; no record";

describe("lost run record", () => {
  it("scores step 5 unmeasured and counts the task as not judged", async () => {
    const svc = makeService([
      lostRow("r1", "T-1", 0, { sessionId: "s1" }),
      row("r2", "T-1", 10, { sessionId: "s2" }),
      row("r3", "T-2", 20, { skillUsage: IMPL }),
    ]);
    const report = await svc.report(
      undefined,
      undefined,
      undefined,
      undefined,
      { scope: ALL_ACCOUNTS },
    );
    expect(report.counts.notJudgedRuns).toBe(1);
    const t1 = report.runs.find((r) => r.itemId === "T-1");
    expect(t1?.steps.find((s) => s.stepNumber === "5")?.status).toBe(
      "unmeasured",
    );
    expect(t1?.adherent).toBe(false);
    expect(t1?.missingSteps).toEqual([]);
    expect(report.overall.runs).toBe(1);
    expect(report.overall.adherentRuns).toBe(1);
  });

  it("leaves gate totals, cost and effort series unchanged", async () => {
    const withLost = makeService([
      lostRow("r1", "T-1", 0),
      row("r2", "T-1", 10, { skillUsage: IMPL, turns: 3 } as Partial<Row>),
    ]);
    const without = makeService([
      row("r2", "T-1", 10, { skillUsage: IMPL, turns: 3 } as Partial<Row>),
    ]);
    const a = await withLost.report(
      undefined,
      undefined,
      undefined,
      undefined,
      { scope: ALL_ACCOUNTS },
    );
    const b = await without.report(undefined, undefined, undefined, undefined, {
      scope: ALL_ACCOUNTS,
    });
    expect(a.gate).toEqual(b.gate);
    expect(a.overall.cost).toEqual(b.overall.cost);
    expect(a.overall.outcomes).toEqual(b.overall.outcomes);
  });

  it("summary and detailed report agree, with and without the bulk path", async () => {
    const rows = [
      lostRow("r1", "T-1", 0),
      row("r2", "T-1", 10),
      row("r3", "T-2", 20, { skillUsage: IMPL }),
      lostRow("r4", "o/r#5", 30, { phase: "review" }),
    ];
    const fetchers = {
      getAdherenceFacts: async () => ({ tasks: [], prs: [], checks: [] }),
    };
    const svc = makeService(rows, fetchers);
    const summary = await adherenceSummary(svc, { scope: ALL_ACCOUNTS });
    for (const bulk of [false, true]) {
      for (const command of ["dev-task", "review"] as const) {
        const report = await svc.report(
          undefined,
          undefined,
          undefined,
          command,
          { scope: ALL_ACCOUNTS, bulk },
        );
        const s = summary.commands.find((c) => c.command === command);
        expect(s?.notJudgedRuns).toBe(report.counts.notJudgedRuns);
        for (const step of report.overall.steps) {
          const c = s?.steps.find((x) => x.stepNumber === step.stepNumber);
          expect(c?.followed).toBe(step.ran);
          expect(c?.skipped).toBe(step.skipped);
          const judged = report.runs.filter((r) => r.taskBearing);
          const unmeasured = judged.filter(
            (r) =>
              r.steps.find((x) => x.stepNumber === step.stepNumber)?.status ===
              "unmeasured",
          ).length;
          expect(c?.unmeasured).toBe(unmeasured);
        }
      }
    }
    expect(
      summary.commands.find((c) => c.command === "dev-task")?.notJudgedRuns,
    ).toBe(1);
    expect(
      summary.commands.find((c) => c.command === "review")?.notJudgedRuns,
    ).toBe(1);
    expect(
      summary.commands.find((c) => c.command === "patch")?.notJudgedRuns,
    ).toBe(0);
  });

  it("per-item rows: cut-off row reads the lost reason, a later run keeps a self-reported reason", async () => {
    const svc = makeService(
      [
        lostRow("r1", "T-1", 0, { sessionId: "s1" }),
        row("r2", "T-1", 10, { sessionId: "s2" }),
      ],
      {
        getTaskEvents: async () => [
          gate("miss", {
            runId: "r2",
            missing: ["shipwright:code-reviewer"],
            statedReasons: [{ step: "5", reason: "already implemented" }],
          }),
        ],
      },
    );
    const report = await svc.report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { scope: ALL_ACCOUNTS, itemId: "T-1" },
    );
    const [cut, later] = report.itemRuns ?? [];
    const by = (r: typeof cut, n: string) =>
      r.steps.find((s) => s.stepNumber === n);
    expect(cut.runId).toBe("r1");
    expect(by(cut, "5")).toMatchObject({ status: "unmeasured", reason: LOST });
    expect(by(cut, "6.5")).toMatchObject({
      status: "unmeasured",
      reason: LOST,
    });
    expect(by(later, "5")).toMatchObject({
      status: "unmeasured",
      reason: "already implemented",
      reasonSource: "self-reported",
    });
    // No stated reason: unmeasured with no reason of its own.
    expect(by(later, "6.5")?.status).toBe("unmeasured");
    expect(by(later, "6.5")?.reason).toBeUndefined();
  });

  it("a run that completed before the lost one keeps its skipped steps", async () => {
    const svc = makeService([
      row("r1", "T-1", 0, { sessionId: "s1" }),
      lostRow("r2", "T-1", 10, { sessionId: "s2" }),
    ]);
    const report = await svc.report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { scope: ALL_ACCOUNTS, itemId: "T-1" },
    );
    expect(
      report.itemRuns?.[0].steps.find((s) => s.stepNumber === "5")?.status,
    ).toBe("skipped");
  });

  it("gate totals, cost, effort and outcome series match with and without a lost row", async () => {
    const ev = [
      gate("miss", { runId: "r2", missing: ["shipwright:code-reviewer"] }),
    ];
    const fetchers = { getTaskEvents: async () => ev };
    const completed = () =>
      row("r2", "T-1", 10, {
        skillUsage: IMPL,
        turns: 3,
        durationMs: 1000,
      } as Partial<Row>);
    const withLost = makeService(
      [lostRow("r1", "T-1", 0), completed()],
      fetchers,
    );
    const without = makeService([completed()], fetchers);
    for (const bulk of [false, true]) {
      const a = await withLost.report(
        undefined,
        undefined,
        undefined,
        "dev-task",
        { scope: ALL_ACCOUNTS, bulk },
      );
      const b = await without.report(
        undefined,
        undefined,
        undefined,
        "dev-task",
        { scope: ALL_ACCOUNTS, bulk },
      );
      expect(a.gate).toEqual(b.gate);
      expect(a.overall.cost).toEqual(b.overall.cost);
      expect(a.overall.effort).toEqual(b.overall.effort);
      expect(a.overall.outcomes).toEqual(b.overall.outcomes);
      expect(a.byVariant.map((v) => v.outcomes)).toEqual(
        b.byVariant.map((v) => v.outcomes),
      );
      expect(a.byVariant.map((v) => v.effort)).toEqual(
        b.byVariant.map((v) => v.effort),
      );
    }
  });

  it("per-item rows: a later run's stated reason for a dispatch-proven step 6.5 stays unmeasured and self-reported", async () => {
    const svc = makeService(
      [
        lostRow("r1", "T-1", 0, { sessionId: "s1" }),
        row("r2", "T-1", 10, { sessionId: "s2" }),
      ],
      {
        getTaskEvents: async () => [
          gate("miss", {
            runId: "r2",
            statedReasons: [{ step: "6.5", reason: "reviewed by a human" }],
          }),
        ],
      },
    );
    const report = await svc.report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { scope: ALL_ACCOUNTS, itemId: "T-1" },
    );
    const later = report.itemRuns?.[1];
    expect(later?.runId).toBe("r2");
    expect(later?.steps.find((s) => s.stepNumber === "6.5")).toMatchObject({
      status: "unmeasured",
      reason: "reviewed by a human",
      reasonSource: "self-reported",
    });
  });
});
