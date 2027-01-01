/**
 * admin/src/coding/adherence-unmeasured-reasons.unit.test.ts
 * A reason a run stated for a step that reads unmeasured is shown on the
 * per-item rows and the skipped-steps list (report-mode-skip-reasons 9.4).
 * Real AdherenceService over injected cron-run and task-store doubles.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS } from "./account-scope.ts";
import { skippedStepCsvCells } from "./adherence-skipped-rows.ts";
import {
  type AdherenceCommand,
  AdherenceService,
  adherenceItemRuns,
  adherenceSkippedSteps,
  buildAdherenceSummary,
  REQUIRED_STEPS,
} from "./adherence.ts";

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 0, min));

interface Stated {
  step: string;
  reason: string;
}

interface Scenario {
  command: AdherenceCommand;
  /** Lines on the run's gate record (dev-task, review). */
  gate?: Stated[];
  /** Extra fields of that gate record; set to record one with no line. */
  gateExtra?: Record<string, unknown>;
  /** Lines on the run's closing-message event. */
  closing?: Stated[];
  completed?: boolean;
  usage?: { kind: string; name: string; invocations: number }[];
  task?: Record<string, unknown>;
  reviewers?: string;
}

const PR = { repo: "o/r", prNumber: 7 };

function service(s: Scenario) {
  const itemId = s.command === "dev-task" ? "T-1" : "o/r#7";
  const run = {
    id: "r1",
    agentId: "agent-a",
    itemId,
    sessionId: null,
    contextFingerprint: null,
    startedAt: at(0),
    completedAt: s.completed === false ? null : at(30),
    skillUsage: s.usage ?? [],
  };
  const gateEvent =
    s.gate || s.gateExtra
      ? {
          field: "gate",
          method: "recordGate",
          at: at(20).toISOString(),
          newValue: JSON.stringify({
            outcome: "pass",
            runId: "r1",
            ...(s.gate ? { statedReasons: s.gate } : {}),
            ...s.gateExtra,
          }),
        }
      : undefined;
  const closing = s.closing
    ? { runId: "r1", statedReasons: s.closing, stepsRan: [] }
    : undefined;
  const events = [
    ...(gateEvent ? [gateEvent] : []),
    ...(closing
      ? [
          {
            field: "closingMessage",
            method: "recordClosingMessage",
            newValue: JSON.stringify({ ...closing, message: "done" }),
          },
        ]
      : []),
  ];
  const task = {
    id: "T-1",
    repo: "o/r",
    pr: null,
    startedAt: null,
    prCreatedAt: null,
    ...s.task,
  };
  const prisma = {
    agentCronRun: {
      findMany: async ({
        where,
      }: {
        where: { skipped: boolean; phaseCron: { name: string } };
      }) =>
        !where.skipped && where.phaseCron.name === `shipwright-${s.command}`
          ? [run]
          : [],
    },
  };
  return new AdherenceService(prisma as never, REQUIRED_STEPS, {
    getTask: async () => task as never,
    getPrByNumber: async () => ({ id: "pr-rec-7", commitsCiFix: null }),
    getTaskEvents: async () => events,
    getPrEvents: async () => events,
    getReviewPasses: async () => [],
    ...(s.reviewers
      ? { getReviewSubagentType: async () => s.reviewers ?? null }
      : {}),
    getAdherenceFacts: async () =>
      ({
        tasks: [task],
        prs: [PR],
        checks: [],
        taskGateEvents: gateEvent ? [{ taskId: "T-1", ...gateEvent }] : [],
        gateEvents: gateEvent ? [{ ...PR, ...gateEvent }] : [],
        taskClosingEvents: closing ? [{ taskId: "T-1", ...closing }] : [],
        prClosingEvents: closing ? [{ ...PR, ...closing }] : [],
      }) as never,
  });
}

/** A step as read by each of the three read paths. */
async function read(s: Scenario, stepNumber: string) {
  const itemId = s.command === "dev-task" ? "T-1" : "o/r#7";
  const svc = service(s);
  const lookup = await adherenceItemRuns(svc, {
    itemId,
    command: s.command,
    scope: ALL_ACCOUNTS,
  });
  const all = await svc.report(undefined, undefined, undefined, s.command, {
    scope: ALL_ACCOUNTS,
    allItemRuns: true,
  });
  const page = await adherenceSkippedSteps(svc, {
    scope: ALL_ACCOUNTS,
    command: s.command,
  });
  const of = <T extends { stepNumber: string }>(steps: T[] = []) =>
    steps.find((x) => x.stepNumber === stepNumber);
  return {
    steps: [of(lookup.runs[0]?.steps), of(all.itemRuns?.[0]?.steps)],
    rows: page.rows.filter((r) => r.stepNumber === stepNumber),
  };
}

async function expectStated(s: Scenario, stepNumber: string, reason: string) {
  const got = await read(s, stepNumber);
  for (const step of got.steps) {
    expect(step).toMatchObject({
      status: "unmeasured",
      reason,
      reasonSource: "self-reported",
    });
  }
  expect(got.rows).toMatchObject([
    { status: "unmeasured", reason, reasonSource: "self-reported" },
  ]);
  expect(skippedStepCsvCells(got.rows[0]).slice(-2)).toEqual([
    reason,
    "self-reported",
  ]);
}

describe("stated reasons on unmeasured steps", () => {
  const line = (step: string, reason = "not needed here") => [{ step, reason }];

  it("attaches a dev-task gate-record line (self-reported step)", async () => {
    await expectStated(
      { command: "dev-task", gate: line("step-7") },
      "7",
      "not needed here",
    );
  });

  it("attaches a closing-message line to a task-store step", async () => {
    await expectStated(
      { command: "dev-task", closing: line("9b") },
      "9b",
      "not needed here",
    );
  });

  it("attaches a review line", async () => {
    await expectStated(
      { command: "review", gate: line("5") },
      "5",
      "not needed here",
    );
  });

  it("attaches a patch line to a step with no proof of any kind", async () => {
    await expectStated(
      { command: "patch", closing: line("4b") },
      "4b",
      "not needed here",
    );
  });

  it("takes precedence over the lost-record reason", async () => {
    await expectStated(
      { command: "dev-task", completed: false, closing: line("5") },
      "5",
      "not needed here",
    );
  });

  it("takes precedence over 'no scan status stored'", async () => {
    await expectStated(
      { command: "review", gate: line("10.4") },
      "10.4",
      "not needed here",
    );
  });

  it("takes precedence over 'reviewer list at the time is not known'", async () => {
    await expectStated(
      {
        command: "review",
        reviewers: "shipwright:code-reviewer,other:reviewer",
        usage: [
          { kind: "agent", name: "shipwright:code-reviewer", invocations: 1 },
        ],
        closing: line("7"),
      },
      "7",
      "not needed here",
    );
  });

  it("attaches no reason that the run did not state for the step", async () => {
    const got = await read(
      {
        command: "dev-task",
        gateExtra: {
          outcome: "miss",
          missing: ["general-purpose"],
          reason: "skip-reason:task-blocked",
        },
        closing: line("6"),
        task: {
          blockedReason: "waiting",
          docsSkipReason: "no docs",
        },
      },
      "7",
    );
    for (const step of got.steps) {
      expect(step?.status).toBe("unmeasured");
      expect(step).not.toHaveProperty("reason");
      expect(step).not.toHaveProperty("reasonSource");
    }
    expect(got.rows).toEqual([]);
  });

  it("changes no status, adherent flag, rate or skip count", async () => {
    const summary = async (s: Scenario, bulk: boolean) => {
      const report = await service(s).report(
        undefined,
        undefined,
        undefined,
        "dev-task",
        { scope: ALL_ACCOUNTS, bulk, allItemRuns: true },
      );
      return {
        counts: buildAdherenceSummary("dev-task", report),
        runs: report.runs.map((r) => [
          r.adherent,
          r.steps.map((x) => x.status),
        ]),
        items: report.itemRuns?.map((r) => r.steps.map((x) => x.status)),
      };
    };
    for (const bulk of [false, true]) {
      expect(
        await summary({ command: "dev-task", closing: line("7") }, bulk),
      ).toEqual(await summary({ command: "dev-task", closing: [] }, bulk));
    }
  });
});
