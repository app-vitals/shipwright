/**
 * admin/src/coding/adherence-patch-path.integration.test.ts
 * A CI-only patch run that reran CI and pushed nothing has no skipped step, and
 * the summary, trend, per-run and skipped-step reads agree. An item with several
 * patch runs reads each run's own writes and stated lines. The real facts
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

type Run = Omit<typeof run, "completedAt"> & { completedAt: Date | null };

const prismaOf = (runs: Run[]) =>
  ({
    agentCronRun: {
      findMany: async ({
        where,
      }: {
        where: { skipped: boolean; phaseCron: { name: string } };
      }) =>
        !where.skipped && where.phaseCron.name === "shipwright-patch"
          ? runs
          : [],
    },
  }) as never;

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

function service(rows: AdherenceFactRows, runs: Run[] = [run]) {
  const store = createTaskStoreFetchers({
    url: "http://task-store.test",
    adminToken: "tok",
    fetch: async (input) => adherenceFactsResponse(new URL(input), rows),
  });
  return new AdherenceService(prismaOf(runs), REQUIRED_STEPS, {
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

describe("an item with several patch runs", () => {
  const runAt = (id: string, from: number, to: number | null): Run => ({
    ...run,
    id,
    sessionId: id,
    startedAt: at(from),
    completedAt: to === null ? null : at(to),
  });
  const write = (min: number) => ({
    method: "patch",
    at: at(min).toISOString(),
    commitChanged: true,
    ciFailureChanged: false,
  });
  const closing = (runId: string, step: string) => ({
    repo: "o/r",
    prNumber: 5,
    runId,
    statedReasons: [],
    stepsRan: [{ step, result: "done" }],
  });
  const read = async (
    rows: AdherenceFactRows,
    runs: Run[],
    bulk: boolean,
    step: string,
  ) => {
    const report = await service(rows, runs).report(
      undefined,
      undefined,
      undefined,
      "patch",
      { scope: ALL_ACCOUNTS, allItemRuns: true, bulk },
    );
    const status = (r?: { steps: { stepNumber: string; status: string }[] }) =>
      r?.steps.find((s) => s.stepNumber === step)?.status;
    return {
      merged: status(report.runs[0]),
      perRun: (report.itemRuns ?? []).map(status),
    };
  };

  describe.each([false, true])("bulk %p", (bulk) => {
    it("does not credit a later run's write to an unfinished run", async () => {
      const got = await read(
        { ...facts([write(50)]), closingEvents: [] },
        [runAt("p1", 0, null), runAt("p2", 40, 60)],
        bulk,
        "4c.5",
      );
      expect(got.perRun).toEqual(["unmeasured", "ran"]);
    });

    it("ignores a write in the window of a lost run", async () => {
      const lost = { ...runAt("p1", 0, null), skillUsage: [] };
      const got = await read(
        { ...facts([write(20)]), closingEvents: [] },
        [lost, runAt("p2", 40, 60)],
        bulk,
        "4c.5",
      );
      expect(got).toEqual({
        merged: "unmeasured",
        perRun: ["unmeasured", "unmeasured"],
      });
    });

    it("keeps the stated lines of every run in the merged run", async () => {
      // A review run that pushed with no dispatch, then a CI run that did not
      // push: the push is not the CI path's, so 6c is not skipped.
      const rows = {
        ...facts([write(20)]),
        closingEvents: [closing("p1", "5a.7"), closing("p2", "6b.6")],
      };
      const runs = [runAt("p1", 0, 30), runAt("p2", 40, 60)];
      expect(await read(rows, runs, bulk, "6c")).toEqual({
        merged: "unmeasured",
        perRun: ["unmeasured", "unmeasured"],
      });
      expect((await read(rows, runs, bulk, "5a.7")).merged).toBe("ran");
      expect((await read(rows, runs, bulk, "6b.6")).merged).toBe("ran");
    });
  });
});
