/**
 * admin/src/coding/adherence-run-skip.integration.test.ts
 * A run that stopped early with a skip-reason tag: its skipped steps read that
 * tag (source run-skip) on the per-run, skipped-steps, summary, trend and
 * comparison reads. Real AdherenceService with an in-memory cron-run source and
 * injected task-store fetchers, so it needs no database.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS } from "./account-scope.ts";
import {
  type AdherenceCommand,
  adherenceCompare,
  adherenceItemRuns,
  AdherenceService,
  adherenceSkippedSteps,
  adherenceSummary,
  adherenceTrend,
  REQUIRED_STEPS,
} from "./adherence.ts";

const FROM = "2026-12-01T00:00:00.000Z";
const TO = "2026-12-08T00:00:00.000Z";
const AT = "2026-12-02T09:00:00.000Z";

const CASES = [
  {
    command: "dev-task" as const,
    itemId: "T-1",
    tag: "skip-reason:dev-task:already-satisfied",
  },
  {
    command: "review" as const,
    itemId: "org/repo#7",
    tag: "skip-reason:review:deferred:already-reviewed-at-head:7",
  },
];

function makeService(command: AdherenceCommand, itemId: string, tag: string) {
  const run = {
    id: "r1",
    agentId: "agent-a",
    itemId,
    skipped: false,
    skipReason: null,
    contextFingerprint: null,
    commandVariant: null,
    startedAt: new Date(AT),
    completedAt: new Date("2026-12-02T09:05:00.000Z"),
    skillUsage: [],
  };
  const gate = {
    field: "gate",
    method: "recordGate",
    at: "2026-12-02T09:03:00.000Z",
    newValue: JSON.stringify({
      phase: command,
      outcome: "exempt",
      reason: tag,
      runId: "r1",
    }),
  };
  // A blocked task: the run's own skip reason ranks above it.
  const task = {
    id: "T-1",
    repo: "org/repo",
    pr: null,
    startedAt: null,
    prCreatedAt: null,
    blockedReason: "held",
  };
  const pr = { id: "pr-7", repo: "org/repo", prNumber: 7 };
  const prisma = {
    agentCronRun: {
      findMany: async ({
        where,
      }: {
        where: {
          skipped: boolean;
          phaseCron?: { name: string };
          startedAt?: { gte?: Date; lt?: Date };
        };
      }) =>
        !where.skipped &&
        (!where.phaseCron ||
          where.phaseCron.name === `shipwright-${command}`) &&
        (!where.startedAt?.gte || run.startedAt >= where.startedAt.gte) &&
        (!where.startedAt?.lt || run.startedAt < where.startedAt.lt)
          ? [run]
          : [],
    },
  };
  return new AdherenceService(prisma as never, REQUIRED_STEPS, {
    getTask: async () => task,
    getPrByNumber: async () => pr as never,
    getTaskEvents: async () => [gate],
    getPrEvents: async () => [gate],
    getAdherenceFacts: async () => ({
      tasks: [task],
      prs: [pr as never],
      checks: [],
      ...(command === "dev-task"
        ? { taskGateEvents: [{ ...gate, taskId: "T-1" }] }
        : { gateEvents: [{ ...gate, repo: "org/repo", prNumber: 7 }] }),
    }),
  });
}

describe("skipped steps of a run with a skip-reason tag", () => {
  for (const { command, itemId, tag } of CASES) {
    const scope = ALL_ACCOUNTS;

    it(`${command}: per-run and skipped-steps reads show the tag`, async () => {
      const service = makeService(command, itemId, tag);
      const { runs } = await adherenceItemRuns(service, {
        itemId,
        command,
        scope,
      });
      const skipped = runs[0]?.steps.filter((s) => s.status === "skipped") ?? [];
      expect(skipped.length).toBeGreaterThan(0);
      for (const s of skipped) {
        expect([s.reason, s.reasonSource]).toEqual([tag, "run-skip"]);
      }
      const page = await adherenceSkippedSteps(service, { command, scope });
      const rows = (status: string) =>
        page.rows
          .filter((r) => r.status === status)
          .map((r) => [r.stepNumber, r.reason, r.reasonSource]);
      expect(rows("skipped")).toEqual(
        skipped.map((s) => [s.stepNumber, tag, "run-skip"]),
      );
      // Unmeasured review 10.4 keeps its own reason, not the run's tag.
      expect(rows("unmeasured")).toEqual(
        command === "review" ? [["10.4", "no scan status stored", null]] : [],
      );
    });

    it(`${command}: summary, trend and comparison count it as a run-skip reason`, async () => {
      const service = makeService(command, itemId, tag);
      const window = { from: FROM, to: TO, scope };
      const summary = await adherenceSummary(service, window);
      const trend = await adherenceTrend(service, { ...window, command });
      const counted = [
        summary.commands.find((c) => c.command === command)?.steps,
        trend.commands[0]?.buckets[0]?.steps,
      ];
      for (const steps of counted) {
        const skipped = steps?.filter((s) => s.skipped > 0) ?? [];
        expect(skipped.length).toBeGreaterThan(0);
        for (const s of skipped) {
          expect(s.skippedWithReasonBySource).toEqual({ "run-skip": 1 });
          expect(s.skippedNoReason).toBe(0);
          expect([s.followed, s.skipped]).toEqual([0, 1]);
        }
      }
      const compare = await adherenceCompare(service, {
        ...window,
        command,
        baselineFrom: "2026-11-01T00:00:00.000Z",
        baselineTo: "2026-11-08T00:00:00.000Z",
        minRuns: 0,
      });
      const worsened = compare.steps?.filter((s) => s.reasons) ?? [];
      expect(worsened.length).toBeGreaterThan(0);
      for (const s of worsened) {
        expect(s.reasons?.bySource).toEqual([
          {
            source: "run-skip",
            count: 1,
            reasons: [{ reason: tag, count: 1 }],
          },
        ]);
      }
    });
  }
});
