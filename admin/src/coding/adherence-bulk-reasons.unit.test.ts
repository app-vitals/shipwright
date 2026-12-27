/**
 * admin/src/coding/adherence-bulk-reasons.unit.test.ts
 * Stated dev-task and patch skip reasons in the summary reads: the real facts
 * fetcher over the in-memory GET /adherence-facts double, scored by the
 * summary, trend and comparison.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS } from "./account-scope.ts";
import {
  type AdherenceFactRows,
  adherenceFactsResponse,
} from "./adherence-facts-double.ts";
import {
  adherenceCompare,
  AdherenceService,
  adherenceSummary,
  adherenceTrend,
  matchClosingEvent,
  matchClosingMessage,
  REQUIRED_STEPS,
} from "./adherence.ts";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";

interface Run {
  id: string;
  itemId: string;
  phase: "dev-task" | "patch";
  day?: string;
  /** Subagents the run dispatched. */
  agents?: string[];
}

function cronRuns(runs: Run[]) {
  const rows = runs.map((r) => ({
    phase: `shipwright-${r.phase}`,
    id: r.id,
    itemId: r.itemId,
    agentId: "a1",
    sessionId: null,
    contextFingerprint: null,
    commandVariant: null,
    pluginVersion: null,
    startedAt: new Date(`${r.day ?? "2026-01-20"}T09:00:00.000Z`),
    completedAt: new Date(`${r.day ?? "2026-01-20"}T09:30:00.000Z`),
    turns: 1,
    baselineContextTokens: null,
    skillUsage: (r.agents ?? []).map((name) => ({
      kind: "agent",
      name,
      invocations: 1,
      model: null,
    })),
  }));
  return {
    agentCronRun: {
      findMany: async ({
        where,
      }: {
        where: {
          phaseCron: { name: string };
          startedAt?: { gte?: Date; lt?: Date };
        };
      }) =>
        rows.filter(
          (r) =>
            r.phase === where.phaseCron.name &&
            (!where.startedAt?.gte || r.startedAt >= where.startedAt.gte) &&
            (!where.startedAt?.lt || r.startedAt < where.startedAt.lt),
        ),
    },
  } as never;
}

function taskStore(
  facts: AdherenceFactRows,
  rewrite: (body: Record<string, never[]>) => unknown = (body) => body,
) {
  return createTaskStoreFetchers({
    url: "http://task-store.test",
    adminToken: "tok",
    fetch: async (input) =>
      Response.json(
        rewrite(await adherenceFactsResponse(new URL(input), facts).json()),
      ),
  });
}

/** A task store from before the facts read carried the new events. */
const oldTaskStore = (facts: AdherenceFactRows) =>
  taskStore(facts, (body) => ({
    ...body,
    tasks: body.tasks.map((t) => {
      const {
        gateEvents: _g,
        closingEvents: _c,
        ...row
      } = t as Record<string, unknown>;
      return row;
    }),
    prs: body.prs.map((p) => {
      const { closingEvents: _c, ...row } = p as Record<string, unknown>;
      return row;
    }),
  }));

function service(runs: Run[], store: ReturnType<typeof taskStore>) {
  return new AdherenceService(cronRuns(runs), REQUIRED_STEPS, {
    getAdherenceFacts: store.getAdherenceFacts,
  });
}

const task = (id: string) => ({
  id,
  repo: "o/r",
  startedAt: "2026-01-20T09:00:00.000Z",
  pr: null,
  prCreatedAt: null,
  mergedAt: null,
  deployedAt: null,
  ciFixAttempts: 0,
});

const gateMiss = (
  taskId: string,
  runId: string,
  statedReasons?: { step: string; reason: string }[],
) => ({
  id: `g-${runId}`,
  taskId,
  field: "gate",
  method: "recordGate",
  at: "2026-01-20T09:30:00.000Z",
  newValue: JSON.stringify({
    phase: "dev-task",
    outcome: "miss",
    missing: ["general-purpose"],
    mode: "report",
    runId,
    ...(statedReasons ? { statedReasons } : {}),
  }),
});

const devRun: Run = { id: "r1", itemId: "T-1", phase: "dev-task" };
const patchRun: Run = { id: "p1", itemId: "o/r#5", phase: "patch" };

const devFacts = (reason?: string): AdherenceFactRows => ({
  tasks: [task("T-1")],
  taskGateEvents: [
    gateMiss("T-1", "r1", reason ? [{ step: "5", reason }] : undefined),
  ],
});

const patchFacts = (reason?: string): AdherenceFactRows => ({
  tasks: [],
  prs: [
    { repo: "o/r", prNumber: 5 },
    { repo: "o/r", prNumber: 6 },
  ],
  closingEvents: [
    {
      repo: "o/r",
      prNumber: 5,
      runId: "p1",
      statedReasons: reason ? [{ step: "5b", reason }] : [],
      stepsRan: [],
    },
  ],
});

type Summary = Awaited<ReturnType<typeof adherenceSummary>>;

const stepOf = (summary: Summary, command: string, stepNumber: string) =>
  summary.commands
    .find((c) => c.command === command)
    ?.steps.find((s) => s.stepNumber === stepNumber);

const summarise = (runs: Run[], store: ReturnType<typeof taskStore>) =>
  adherenceSummary(service(runs, store), { scope: ALL_ACCOUNTS });

describe("summary: stated dev-task and patch skip reasons", () => {
  it("counts a task gate miss's stated reason for step 5 as self-reported", async () => {
    const summary = await summarise(
      [devRun],
      taskStore(devFacts("docs only change")),
    );
    const step = stepOf(summary, "dev-task", "5");
    expect(step?.skipped).toBe(1);
    expect(step?.skippedWithReason).toBe(1);
    expect(step?.skippedWithReasonBySource["self-reported"]).toBe(1);
    expect(step?.skippedNoReason).toBe(0);
  });

  it("counts the same gate miss with no stated line as no reason", async () => {
    const summary = await summarise([devRun], taskStore(devFacts()));
    const step = stepOf(summary, "dev-task", "5");
    expect(step?.skipped).toBe(1);
    expect(step?.skippedNoReason).toBe(1);
    expect(step?.skippedWithReason).toBe(0);
  });

  it("does not attach another task's or another run's gate reason", async () => {
    const stated = [{ step: "5", reason: "not mine" }];
    const summary = await summarise(
      [devRun],
      taskStore({
        tasks: [task("T-1"), task("T-2")],
        taskGateEvents: [
          gateMiss("T-2", "r1", stated),
          gateMiss("T-1", "other-run", stated),
        ],
      }),
    );
    expect(stepOf(summary, "dev-task", "5")?.skippedNoReason).toBe(1);
  });

  it("counts a patch closing event's stated reason as self-reported", async () => {
    const summary = await summarise(
      [patchRun],
      taskStore(patchFacts("no findings to fix")),
    );
    const step = stepOf(summary, "patch", "5b");
    expect(step?.skipped).toBe(1);
    expect(step?.skippedWithReasonBySource).toEqual({ "self-reported": 1 });
    expect(step?.skippedNoReason).toBe(0);
  });
});

describe("trend and comparison: stated reasons", () => {
  const baselineRuns: Run[] = [
    {
      id: "r0",
      itemId: "T-0",
      phase: "dev-task",
      day: "2026-01-05",
      agents: ["general-purpose"],
    },
    {
      id: "p0",
      itemId: "o/r#6",
      phase: "patch",
      day: "2026-01-05",
      agents: ["general-purpose"],
    },
  ];
  const runs = [devRun, patchRun, ...baselineRuns];
  const facts: AdherenceFactRows = {
    ...patchFacts("no findings to fix"),
    ...devFacts("docs only change"),
  };

  it("the trend returns the same reason counts as the summary", async () => {
    const svc = service(runs, taskStore(facts));
    const window = {
      from: "2026-01-15T00:00:00.000Z",
      to: "2026-01-29T00:00:00.000Z",
      scope: ALL_ACCOUNTS,
    };
    const summary = await adherenceSummary(svc, window);
    const trend = await adherenceTrend(svc, window);
    for (const [command, stepNumber] of [
      ["dev-task", "5"],
      ["patch", "5b"],
    ] as const) {
      const step = trend.commands
        .find((c) => c.command === command)
        ?.buckets[0]?.steps.find((s) => s.stepNumber === stepNumber);
      expect(step?.skippedWithReasonBySource).toEqual({ "self-reported": 1 });
      expect(step).toEqual(stepOf(summary, command, stepNumber));
    }
  });

  it.each([
    ["dev-task", "5", "docs only change"],
    ["patch", "5b", "no findings to fix"],
  ] as const)(
    "the %s comparison counts the reason and lists its text",
    async (command, stepNumber, reason) => {
      const compare = await adherenceCompare(service(runs, taskStore(facts)), {
        from: "2026-01-15T00:00:00.000Z",
        to: "2026-01-29T00:00:00.000Z",
        scope: ALL_ACCOUNTS,
        command,
        minRuns: 1,
      });
      const step = compare.steps?.find((s) => s.stepNumber === stepNumber);
      expect(step?.current.skipped).toBe(1);
      expect(step?.reasons?.noReason).toBe(0);
      expect(step?.reasons?.bySource).toEqual([
        {
          source: "self-reported",
          count: 1,
          reasons: [{ reason, count: 1 }],
        },
      ]);
    },
  );
});

describe("stated reasons are display data only", () => {
  const runs = [devRun, patchRun];
  const withReasons: AdherenceFactRows = {
    ...patchFacts("no findings to fix"),
    ...devFacts("docs only change"),
  };
  const without: AdherenceFactRows = { ...patchFacts(), ...devFacts() };
  const window = { scope: ALL_ACCOUNTS };
  const scored = async (facts: AdherenceFactRows) => {
    const trend = await adherenceTrend(service(runs, taskStore(facts)), window);
    return trend.commands.map((c) => ({
      command: c.command,
      buckets: c.buckets.map((b) => ({
        runs: b.runs,
        adherentRuns: b.adherentRuns,
        rate: b.rate,
        steps: b.steps.map((s) => ({
          stepNumber: s.stepNumber,
          followed: s.followed,
          skipped: s.skipped,
          unmeasured: s.unmeasured,
        })),
      })),
    }));
  };

  it("leaves runs, adherentRuns, rate and every step count unchanged", async () => {
    expect(await scored(withReasons)).toEqual(await scored(without));
  });

  it("with facts lacking the new fields, returns the body without the events", async () => {
    const old = await summarise(runs, oldTaskStore(withReasons));
    const none = await summarise(
      runs,
      taskStore({ tasks: without.tasks, prs: without.prs }),
    );
    expect(old).toEqual(none);
    for (const c of old.commands) {
      for (const s of c.steps) {
        expect(s.skippedWithReason).toBe(0);
        expect(s.skippedNoReason).toBe(s.skipped);
      }
    }
    expect(stepOf(old, "dev-task", "5")?.skipped).toBe(1);
    expect(stepOf(old, "patch", "5b")?.skipped).toBe(1);
  });
});

describe("getAdherenceFacts keeps the joined events", () => {
  const stated = [{ step: "5", reason: "docs only" }];
  const ran = [{ step: "7", result: "done" }];

  it("keys task events by task id and PR events by repo and number", async () => {
    const { at, field, method, newValue } = gateMiss("T-1", "r1");
    const facts = await taskStore({
      tasks: [task("T-1")],
      prs: [{ repo: "o/r", prNumber: 5 }],
      taskGateEvents: [gateMiss("T-1", "r1")],
      closingEvents: [
        { taskId: "T-1", runId: "r1", statedReasons: stated, stepsRan: ran },
        {
          repo: "o/r",
          prNumber: 5,
          runId: "p1",
          statedReasons: [],
          stepsRan: ran,
        },
      ],
    }).getAdherenceFacts({}, ALL_ACCOUNTS);
    expect(facts.taskGateEvents).toEqual([
      { taskId: "T-1", field, method, newValue, at },
    ]);
    expect(facts.taskClosingEvents).toEqual([
      { taskId: "T-1", runId: "r1", statedReasons: stated, stepsRan: ran },
    ]);
    expect(facts.prClosingEvents).toEqual([
      {
        repo: "o/r",
        prNumber: 5,
        runId: "p1",
        statedReasons: [],
        stepsRan: ran,
      },
    ]);
    // The rows themselves do not keep the joined arrays.
    expect(facts.tasks[0]).not.toHaveProperty("gateEvents");
    expect(facts.tasks[0]).not.toHaveProperty("closingEvents");
    expect(facts.prs[0]).not.toHaveProperty("closingEvents");
  });

  it("reads absent event fields as none", async () => {
    const facts = await oldTaskStore(devFacts("x")).getAdherenceFacts(
      {},
      ALL_ACCOUNTS,
    );
    expect(facts.taskGateEvents).toEqual([]);
    expect(facts.taskClosingEvents).toEqual([]);
    expect(facts.prClosingEvents).toEqual([]);
  });
});

describe("closing events without message text", () => {
  const closing = (runId: string, extra: object) => ({
    field: "closingMessage",
    method: "recordClosingMessage",
    newValue: JSON.stringify({ runId, ...extra }),
  });
  const statedReasons = [{ step: "5b", reason: "nothing to fix" }];

  it("matches for reasons, with no closing message", () => {
    const events = [closing("p1", { statedReasons })];
    expect(matchClosingEvent(events, ["p1"])).toEqual({
      message: null,
      statedReasons,
      stepsRan: [],
    });
    expect(matchClosingMessage(events, ["p1"])).toBeNull();
  });

  it("never replaces an event that has a message", () => {
    const events = [
      closing("p1", { message: "done" }),
      closing("p1", { statedReasons }),
    ];
    expect(matchClosingEvent(events, ["p1"])?.statedReasons).toEqual([]);
    expect(matchClosingMessage(events, ["p1"])).toBe("done");
  });

  it("still ignores an empty or non-string message", () => {
    for (const message of ["", 7, null]) {
      expect(
        matchClosingEvent([closing("p1", { message, statedReasons })], ["p1"]),
      ).toBeNull();
    }
  });
});
