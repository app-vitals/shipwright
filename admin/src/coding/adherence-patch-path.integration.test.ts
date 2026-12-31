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
  type AdherenceFetchers,
  AdherenceService,
  adherenceItemRuns,
  adherenceSkippedSteps,
  adherenceSummary,
  adherenceTrend,
  REQUIRED_STEPS,
} from "./adherence.ts";
import {
  type AdherenceFactRows,
  adherenceFactsResponse,
} from "./adherence-facts-double.ts";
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

function service(
  rows: AdherenceFactRows,
  runs: Run[] = [run],
  getAdherenceFacts?: AdherenceFetchers["getAdherenceFacts"],
) {
  const store = createTaskStoreFetchers({
    url: "http://task-store.test",
    adminToken: "tok",
    fetch: async (input) => adherenceFactsResponse(new URL(input), rows),
  });
  return new AdherenceService(prismaOf(runs), REQUIRED_STEPS, {
    getAdherenceFacts: getAdherenceFacts ?? store.getAdherenceFacts,
    getPrById: async () => ({ repo: "o/r", prNumber: 5 }),
    getPrByNumber: async () => ({ id: "pr-5", commitsCiFix: null }),
    getPrEvents: async () =>
      (rows.closingEvents ?? []).map(({ runId, stepsRan, statedReasons }) => ({
        field: "closingMessage",
        method: "recordClosingMessage",
        newValue: JSON.stringify({ runId, stepsRan, statedReasons }),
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

    const agent = (n: number) => [
      {
        kind: "agent",
        name: "general-purpose",
        invocations: n,
        model: null,
      },
    ];
    const runWith = (r: Run, over: Partial<Run>): Run => ({ ...r, ...over });
    const p1 = runAt("p1", 0, 30);
    const p2 = runAt("p2", 40, 60);
    type Case = {
      runs?: Run[];
      writes?: number[];
      closings?: [string, string][];
      step: string;
      perRun: string[];
      merged: string;
    };
    const cases: [string, Case][] = [
      ...(
        [
          ["6c", "6b.6"],
          ["5b", "5a.7"],
        ] as const
      ).flatMap(([step, line]): [string, Case][] => [
        [
          `${step}: an unidentified push, then a run on the path that pushed nothing`,
          {
            writes: [20],
            closings: [["p2", line]],
            step,
            perRun: ["unmeasured", "unmeasured"],
            merged: "unmeasured",
          },
        ],
        [
          `${step}: the same two runs in the other order`,
          {
            writes: [50],
            closings: [["p1", line]],
            step,
            perRun: ["unmeasured", "unmeasured"],
            merged: "unmeasured",
          },
        ],
        [
          `${step}: a dispatch of an unidentified run is not the path run's`,
          {
            runs: [runWith(p1, { skillUsage: agent(1) }), p2],
            writes: [50],
            closings: [["p2", line]],
            step,
            perRun: ["unmeasured", "skipped"],
            merged: "skipped",
          },
        ],
        [
          `${step}: a skip of a cut-off run stays held once a later run completes`,
          {
            runs: [runWith(p1, { completedAt: null }), p2],
            writes: [20],
            closings: [["p1", line]],
            step,
            perRun: ["unmeasured", "unmeasured"],
            merged: "unmeasured",
          },
        ],
        [
          `${step}: a run that dispatched outweighs one that skipped`,
          {
            runs: [runWith(p1, { skillUsage: agent(1) }), p2],
            writes: [20, 50],
            closings: [
              ["p1", line],
              ["p2", line],
            ],
            step,
            perRun: ["ran", "skipped"],
            merged: "ran",
          },
        ],
        [
          `${step}: a stalled run and its resume are one run`,
          {
            runs: [
              runWith(p1, { completedAt: null, sessionId: "s" }),
              runWith(p2, { sessionId: "s" }),
            ],
            writes: [20],
            closings: [["p2", line]],
            step,
            perRun: ["skipped"],
            merged: "skipped",
          },
        ],
      ]),
      [
        "5b: a review-only run that skipped it, then a CI-only run",
        {
          writes: [20],
          closings: [
            ["p1", "5a.7"],
            ["p2", "6b.6"],
          ],
          step: "5b",
          perRun: ["skipped", "unmeasured"],
          merged: "skipped",
        },
      ],
      [
        "6c: spare dispatches of a review run are not the CI run's",
        {
          runs: [runWith(p1, { skillUsage: agent(2) }), p2],
          writes: [20],
          closings: [
            ["p1", "5a.7"],
            ["p2", "6b.6"],
          ],
          step: "6c",
          perRun: ["unmeasured", "unmeasured"],
          merged: "unmeasured",
        },
      ],
      [
        "4c.5: a review-only and a CI-only run are not a run on both paths",
        {
          writes: [20, 50],
          closings: [
            ["p1", "5a.7"],
            ["p2", "6b.6"],
          ],
          step: "4c.5",
          perRun: ["unmeasured", "unmeasured"],
          merged: "unmeasured",
        },
      ],
      [
        "4c.5: an unidentified run's write counts beside a review-only run",
        {
          writes: [20, 50],
          closings: [["p2", "5a.7"]],
          step: "4c.5",
          perRun: ["ran", "unmeasured"],
          merged: "ran",
        },
      ],
    ];
    it.each(cases)("%s", async (_name, c) => {
      const rows = {
        ...facts((c.writes ?? []).map(write)),
        closingEvents: (c.closings ?? []).map(([id, s]) => closing(id, s)),
      };
      const got = await read(rows, c.runs ?? [p1, p2], bulk, c.step);
      expect(got).toEqual({ merged: c.merged, perRun: c.perRun });
    });

    const report = async (rows: AdherenceFactRows, runs: Run[]) =>
      (
        await service(rows, runs).report(
          undefined,
          undefined,
          undefined,
          "patch",
          { scope: ALL_ACCOUNTS, bulk },
        )
      ).runs[0];

    it("does not judge an item whose latest run was cut off with no dispatch", async () => {
      // The earlier run's dispatch says nothing about what the cut-off one owed.
      const rows = { ...facts([]), closingEvents: [closing("p1", "5a.7")] };
      const first = runWith(p1, { skillUsage: agent(1) });
      const cut = await report(rows, [
        first,
        runWith(p2, { completedAt: null }),
      ]);
      expect(cut?.notJudged).toBe(true);
      const dispatched = await report(rows, [
        first,
        runWith(p2, { completedAt: null, skillUsage: agent(1) }),
      ]);
      expect(dispatched?.notJudged).toBeUndefined();
    });

    it.each([
      ["5b", "5a.7"],
      ["6c", "6b.6"],
    ])(
      "does not judge an item whose %s skip is held by a later cut-off run",
      async (step, line) => {
        const rows = {
          ...facts([write(20)]),
          closingEvents: [closing("p1", line)],
        };
        const got = await report(rows, [
          p1,
          runWith(p2, { completedAt: null, skillUsage: agent(1) }),
        ]);
        expect(got?.steps.find((s) => s.stepNumber === step)?.status).toBe(
          "unmeasured",
        );
        expect(got?.missingSteps).toEqual([]);
        expect(got?.notJudged).toBe(true);
      },
    );

    it("takes a skip's reason from the run that skipped, not a later one", async () => {
      const rows = {
        ...facts([write(20)]),
        closingEvents: [
          {
            ...closing("p1", "5a.7"),
            statedReasons: [{ step: "5b", reason: "one-line fix" }],
          },
          closing("p2", "6b.6"),
        ],
      };
      const step = (await report(rows, [p1, p2]))?.steps.find(
        (s) => s.stepNumber === "5b",
      );
      expect(step).toMatchObject({
        status: "skipped",
        reasonSource: "self-reported",
      });
    });
  });
});

it("reports a skip in summary and trend only when a run skipped", async () => {
  const second = {
    ...run,
    id: "p2",
    sessionId: "s2",
    startedAt: at(40),
    completedAt: at(60),
  };
  // The first run pushed on no known path; the CI-only second pushed nothing.
  const rows = facts([
    {
      method: "patch",
      at: at(20).toISOString(),
      commitChanged: true,
      ciFailureChanged: false,
    },
  ]);
  for (const e of rows.closingEvents ?? []) e.runId = "p2";
  const svc = service(rows, [run, second]);
  const window = { scope: ALL_ACCOUNTS };
  const summary = await adherenceSummary(svc, window);
  const trend = await adherenceTrend(svc, { ...window, command: "patch" });
  for (const steps of [
    summary.commands.find((c) => c.command === "patch")?.steps,
    trend.commands[0]?.buckets[0]?.steps,
  ]) {
    expect(steps?.find((s) => s.stepNumber === "6c")).toMatchObject({
      skipped: 0,
      unmeasured: 1,
    });
  }
});

it.each([false, true])(
  "reads the claim and upsert proofs from the facts, bulk %p",
  async (bulk) => {
    const rows = facts([
      { method: "claim", at: at(-1).toISOString(), claimPhase: "patch" },
      {
        method: "patch",
        at: at(20).toISOString(),
        commitChanged: true,
        ciFailureChanged: true,
      },
    ]);
    const report = await service(rows).report(
      undefined,
      undefined,
      undefined,
      "patch",
      { scope: ALL_ACCOUNTS, bulk },
    );
    const steps = report.runs[0]?.steps ?? [];
    const status = (n: string) => steps.find((s) => s.stepNumber === n)?.status;
    expect(status("6b.5")).toBe("ran");
    expect(status("6d.5")).toBe("ran");
    expect(status("5a.6")).toBe("unmeasured");
    expect(status("5c.5")).toBe("unmeasured");
    for (const n of ["6b.5", "6d.5", "5a.6", "5c.5"]) {
      expect(
        report.overall.steps.find((s) => s.stepNumber === n)?.measured,
      ).toBe(true);
    }
  },
);

it("reads patch steps unmeasured when the facts read fails", async () => {
  let reads = 0;
  const svc = service(
    {
      ...facts([]),
      closingEvents: [
        {
          repo: "o/r",
          prNumber: 5,
          runId: "p1",
          statedReasons: [],
          stepsRan: [{ step: "5a.7", result: "done" }],
        },
      ],
    },
    [run],
    async () => {
      reads++;
      throw new Error("task store down");
    },
  );
  const report = await svc.report(undefined, undefined, undefined, "patch", {
    scope: ALL_ACCOUNTS,
  });
  expect(reads).toBe(1);
  for (const n of ["5b", "6c", "4c.5"]) {
    expect(report.runs[0]?.steps.find((s) => s.stepNumber === n)?.status).toBe(
      "unmeasured",
    );
  }
});
