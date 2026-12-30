/**
 * admin/src/coding/adherence-patch-path.integration.test.ts
 * A CI-only patch run that reran CI and pushed nothing has no skipped step, and
 * the summary, trend, per-run and skipped-step reads agree. The real facts
 * fetcher over the in-memory GET /adherence-facts double and an in-memory
 * cron-run source.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS } from "./account-scope.ts";
import {
  type AdherenceFactRows,
  adherenceFactsResponse,
} from "./adherence-facts-double.ts";
import {
  adherenceItemRuns,
  AdherenceService,
  adherenceSkippedSteps,
  adherenceSummary,
  adherenceTrend,
  REQUIRED_STEPS,
} from "./adherence.ts";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";

const ITEM = "o/r#5";
const at = (min: number) => new Date(Date.UTC(2026, 0, 20, 9, min));

const run = {
  id: "p1",
  itemId: ITEM,
  agentId: "a1",
  sessionId: "s1",
  contextFingerprint: null,
  commandVariant: null,
  pluginVersion: null,
  startedAt: at(0),
  completedAt: at(30),
  turns: 1,
  baselineContextTokens: null,
  skillUsage: [
    { kind: "skill", name: "shipwright:patch", invocations: 1, model: null },
  ],
};

const prisma = {
  agentCronRun: {
    findMany: async ({
      where,
    }: {
      where: { skipped: boolean; phaseCron: { name: string } };
    }) =>
      !where.skipped && where.phaseCron.name === "shipwright-patch"
        ? [run]
        : [],
  },
} as never;

/** The closing line, and the rejected finding's absence from the facts. */
const facts = (lifecycleEvents: object[]): AdherenceFactRows => ({
  tasks: [],
  prs: [{ id: "pr-5", repo: "o/r", prNumber: 5 }],
  prRunFacts: [
    { repo: "o/r", prNumber: 5, lifecycleEvents, resolvedFindings: [] },
  ],
  closingEvents: [
    {
      repo: "o/r",
      prNumber: 5,
      runId: "p1",
      statedReasons: [],
      stepsRan: [{ step: "6b.6", result: "rerun" }],
    },
  ],
});

function service(rows: AdherenceFactRows) {
  const store = createTaskStoreFetchers({
    url: "http://task-store.test",
    adminToken: "tok",
    fetch: async (input) => adherenceFactsResponse(new URL(input), rows),
  });
  return new AdherenceService(prisma, REQUIRED_STEPS, {
    getAdherenceFacts: store.getAdherenceFacts,
    getPrById: async () => ({ repo: "o/r", prNumber: 5 }),
    getPrByNumber: async () => ({ id: "pr-5", commitsCiFix: null }),
    getPrEvents: async () =>
      (rows.closingEvents ?? []).map(({ runId, stepsRan }) => ({
        field: "closingMessage",
        method: "recordClosingMessage",
        newValue: JSON.stringify({ runId, stepsRan, statedReasons: [] }),
      })),
  });
}

describe.each([
  ["no patch write", []],
  [
    "a patch write that moved no commit",
    [
      {
        method: "patch",
        at: at(20).toISOString(),
        commitChanged: false,
        ciFailureChanged: true,
      },
    ],
  ],
])("CI-only run with nothing to fix, %s", (_name, events) => {
  const svc = service(facts(events));
  const window = { scope: ALL_ACCOUNTS };

  it("has no skipped step and reads the same in every read", async () => {
    const perRun = await adherenceItemRuns(svc, {
      itemId: "pr-5",
      command: "patch",
      scope: ALL_ACCOUNTS,
    });
    const steps = perRun.runs[0]?.steps ?? [];
    expect(steps.filter((s) => s.status === "skipped")).toEqual([]);
    expect(steps.find((s) => s.stepNumber === "6b.6")?.status).toBe("ran");

    const expected = steps.map((s) => ({
      stepNumber: s.stepNumber,
      followed: s.status === "ran" ? 1 : 0,
      skipped: 0,
      unmeasured: s.status === "unmeasured" ? 1 : 0,
    }));
    const counts = (
      list: {
        stepNumber: string;
        followed: number;
        skipped: number;
        unmeasured: number;
      }[],
    ) =>
      list.map(({ stepNumber, followed, skipped, unmeasured }) => ({
        stepNumber,
        followed,
        skipped,
        unmeasured,
      }));

    const summary = await adherenceSummary(svc, window);
    const patch = summary.commands.find((c) => c.command === "patch");
    expect(patch?.adherentRuns).toBe(1);
    expect(counts(patch?.steps ?? [])).toEqual(expected);

    const trend = await adherenceTrend(svc, { ...window, command: "patch" });
    expect(counts(trend.commands[0]?.buckets[0]?.steps ?? [])).toEqual(
      expected,
    );

    const skipped = await adherenceSkippedSteps(svc, {
      ...window,
      command: "patch",
    });
    expect(skipped.rows.filter((r) => r.status === "skipped")).toEqual([]);
  });
});
