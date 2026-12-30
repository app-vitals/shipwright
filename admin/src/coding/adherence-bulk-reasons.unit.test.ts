/**
 * admin/src/coding/adherence-bulk-reasons.unit.test.ts
 * Stated skip reasons and reported steps in the summary reads: the real facts
 * fetcher over the in-memory GET /adherence-facts double, scored by the
 * summary, trend and comparison, plus their agreement with the per-run reads.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS } from "./account-scope.ts";
import {
  AdherenceService,
  adherenceCompare,
  adherenceSummary,
  adherenceTrend,
  matchClosingEvent,
  matchClosingMessage,
  REQUIRED_STEPS,
} from "./adherence.ts";
import {
  type AdherenceFactRows,
  adherenceFactsResponse,
} from "./adherence-facts-double.ts";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";

interface Run {
  id: string;
  itemId: string;
  phase: "dev-task" | "patch" | "review" | "merge";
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
          skipped: boolean;
          phaseCron: { name: string };
          startedAt?: { gte?: Date; lt?: Date };
        };
      }) =>
        rows.filter(
          (r) =>
            !where.skipped &&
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

/** A review-path run of `day` on a PR that pushed a commit. */
const reviewPush = (prNumber: number, day = "2026-01-20") => ({
  repo: "o/r",
  prNumber,
  lifecycleEvents: [
    { method: "patch", at: `${day}T09:10:00.000Z`, commitChanged: true },
  ],
  resolvedFindings: [{ at: `${day}T09:11:00.000Z` }],
});

const patchFacts = (reason?: string): AdherenceFactRows => ({
  tasks: [],
  prRunFacts: [
    reviewPush(5),
    {
      ...reviewPush(6),
      lifecycleEvents: [
        ...reviewPush(6, "2026-01-05").lifecycleEvents,
        ...reviewPush(6).lifecycleEvents,
      ],
      resolvedFindings: [
        ...reviewPush(6, "2026-01-05").resolvedFindings,
        ...reviewPush(6).resolvedFindings,
      ],
    },
  ],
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

describe("summary: verification-check skip reasons", () => {
  const stepEightFacts = (
    fields: Record<string, string | null>,
  ): AdherenceFactRows => ({
    tasks: [task("T-1")],
    checks: [
      { taskId: "T-1", status: "skipped", checkName: "lint", ...fields },
    ],
  });

  it("counts a step 8 skip with a check reason as verification-check", async () => {
    const summary = await summarise(
      [devRun],
      taskStore(stepEightFacts({ reasonCategory: "missing_tool" })),
    );
    const step = stepOf(summary, "dev-task", "8");
    expect(step?.skipped).toBe(1);
    expect(step?.skippedWithReason).toBe(1);
    expect(step?.skippedWithReasonBySource["verification-check"]).toBe(1);
    expect(step?.skippedNoReason).toBe(0);
  });

  it("keeps the learned category on a learned skip without changing the count", async () => {
    const store = taskStore(
      stepEightFacts({
        reasonCategory: "learned_skip",
        learnedFromCategory: "missing_tool",
      }),
    );
    const summary = await summarise([devRun], store);
    const step = stepOf(summary, "dev-task", "8");
    expect(step?.skipped).toBe(1);
    expect(step?.skippedWithReasonBySource["verification-check"]).toBe(1);

    // The counts need only reasonCategory; the reason text needs both fields.
    const bulk = await service([devRun], store).report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { scope: ALL_ACCOUNTS, bulk: true },
    );
    expect(bulk.runs[0]?.steps.find((s) => s.stepNumber === "8")).toMatchObject(
      {
        status: "skipped",
        reason: "learned_skip (learned from missing_tool)",
      },
    );
  });

  it("reads a store that predates the category fields as before", async () => {
    const summary = await summarise([devRun], taskStore(stepEightFacts({})));
    const step = stepOf(summary, "dev-task", "8");
    expect(step?.skipped).toBe(1);
    expect(step?.skippedWithReasonBySource["verification-check"] ?? 0).toBe(0);
    expect(step?.skippedNoReason).toBe(1);
  });
});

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
      taskStore({
        tasks: without.tasks,
        prs: without.prs,
        prRunFacts: without.prRunFacts,
      }),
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

// ─── Gate record first, then the closing event; the no-reason split ──────────

/** A gate record with the given outcome on a task or on PR o/r#7. */
const gateEvent = (
  owner: { taskId: string } | { repo: string; prNumber: number },
  runId: string,
  outcome: "pass" | "miss" | "exempt",
  statedReasons?: { step: string; reason: string }[],
  stepsRan?: { step: string; result: string }[],
) => ({
  ...owner,
  field: "gate",
  method: "recordGate",
  at: "2026-01-20T09:30:00.000Z",
  newValue: JSON.stringify({
    outcome,
    runId,
    ...(statedReasons ? { statedReasons } : {}),
    ...(stepsRan ? { stepsRan } : {}),
  }),
});

const closingFact = (
  owner: { taskId: string } | { repo: string; prNumber: number },
  runId: string,
  statedReasons: { step: string; reason: string }[] = [],
  stepsRan: { step: string; result: string }[] = [],
) => ({ ...owner, runId, statedReasons, stepsRan });

/** The per-run (task / PR event) reads over the same rows as the facts. */
function perRunService(runs: Run[], facts: AdherenceFactRows) {
  type Row = Record<string, unknown>;
  const closingRow = (e: Row) => ({
    field: "closingMessage",
    method: "recordClosingMessage",
    newValue: JSON.stringify({
      runId: e.runId,
      message: "done",
      statedReasons: e.statedReasons,
      stepsRan: e.stepsRan,
    }),
  });
  const events = (gate: Row[] | undefined, mine: (e: Row) => boolean) =>
    [
      ...(gate ?? []).filter(mine),
      ...(facts.closingEvents ?? []).filter(mine).map(closingRow),
    ] as never;
  return new AdherenceService(cronRuns(runs), REQUIRED_STEPS, {
    getTask: async (id) =>
      (facts.tasks.find((t) => t.id === id) as never) ?? null,
    getPrByNumber: async (repo, pr) => ({
      id: `${repo}#${pr}`,
      commitsCiFix: null,
    }),
    getTaskEvents: async (id) =>
      events(facts.taskGateEvents, (e) => e.taskId === id),
    getPrEvents: async (id) =>
      events(facts.gateEvents, (e) => `${e.repo}#${e.prNumber}` === id),
  });
}

const PR = { repo: "o/r", prNumber: 7 };

/** One item per record shape: its events, and what the skipped step reads. */
interface Case {
  name: string;
  gate?: { outcome: "pass" | "miss" | "exempt"; line?: string };
  closing?: { line?: string };
  reason: string;
  kind: "with" | "given" | "none";
}

const CASES: Case[] = [
  {
    name: "gate pass, closing line",
    gate: { outcome: "pass" },
    closing: { line: "from closing" },
    reason: "from closing",
    kind: "with",
  },
  {
    name: "no gate record, closing line",
    closing: { line: "from closing" },
    reason: "from closing",
    kind: "with",
  },
  {
    name: "both carry a line",
    gate: { outcome: "pass", line: "from gate" },
    closing: { line: "from closing" },
    reason: "from gate",
    kind: "with",
  },
  {
    name: "gate pass with no line",
    gate: { outcome: "pass" },
    reason: "no reason given",
    kind: "given",
  },
  {
    name: "closing event with no line",
    closing: {},
    reason: "no reason given",
    kind: "given",
  },
  { name: "nothing recorded", reason: "not recorded", kind: "none" },
];

/** One run of `command` on one item with the case's records. */
function caseFixture(command: "dev-task" | "review", c: Case, i = 0) {
  const step = command === "dev-task" ? "5" : "7";
  const dev = command === "dev-task";
  const runId = `${command}-${i}`;
  const owner = dev ? { taskId: `T-${i}` } : { ...PR, prNumber: 100 + i };
  const stated = (line?: string) =>
    line ? [{ step, reason: line }] : undefined;
  const run: Run = {
    id: runId,
    itemId: dev ? `T-${i}` : `o/r#${100 + i}`,
    phase: command,
  };
  const gate = c.gate
    ? [
        gateEvent(
          owner,
          runId,
          // A review gate "pass" proves step 7 ran; "exempt" leaves it judged
          // on the dispatches, so the step is still skipped.
          !dev && c.gate.outcome === "pass" ? "exempt" : c.gate.outcome,
          stated(c.gate.line),
        ),
      ]
    : [];
  return {
    step,
    run,
    task: dev ? task(`T-${i}`) : undefined,
    pr: dev ? undefined : { ...PR, prNumber: 100 + i },
    gate,
    closing: c.closing
      ? [closingFact(owner, runId, stated(c.closing.line))]
      : [],
  };
}

function allCases(command: "dev-task" | "review") {
  const fixtures = CASES.map((c, i) => caseFixture(command, c, i));
  const gate = fixtures.flatMap((f) => f.gate);
  const facts: AdherenceFactRows = {
    tasks: fixtures.flatMap((f) => (f.task ? [f.task] : [])),
    prs: fixtures.flatMap((f) => (f.pr ? [f.pr] : [])),
    ...(command === "dev-task"
      ? { taskGateEvents: gate }
      : { gateEvents: gate }),
    closingEvents: fixtures.flatMap((f) => f.closing),
  };
  return { facts, runs: fixtures.map((f) => f.run), step: fixtures[0].step };
}

const SPLIT = {
  skipped: 6,
  skippedWithReason: 3,
  skippedNoReason: 3,
  skippedNoReasonGiven: 2,
  skippedNotRecorded: 1,
  skippedWithReasonBySource: { "self-reported": 3 },
};

describe.each(["dev-task", "review"] as const)(
  "%s: gate record first, then the closing event",
  (command) => {
    it.each(CASES)("$name", async (c) => {
      const f = caseFixture(command, c);
      const facts: AdherenceFactRows = {
        tasks: f.task ? [f.task] : [],
        prs: f.pr ? [f.pr] : [],
        ...(command === "dev-task"
          ? { taskGateEvents: f.gate }
          : { gateEvents: f.gate }),
        closingEvents: f.closing,
      };

      const summary = await summarise([f.run], taskStore(facts));
      expect(stepOf(summary, command, f.step)).toMatchObject({
        skipped: 1,
        skippedWithReason: c.kind === "with" ? 1 : 0,
        skippedNoReason: c.kind === "with" ? 0 : 1,
        skippedNoReasonGiven: c.kind === "given" ? 1 : 0,
        skippedNotRecorded: c.kind === "none" ? 1 : 0,
      });

      const report = await perRunService([f.run], facts).report(
        undefined,
        undefined,
        undefined,
        command,
        { scope: ALL_ACCOUNTS, allItemRuns: true },
      );
      const row = report.itemRuns?.[0]?.steps.find(
        (s) => s.stepNumber === f.step,
      );
      expect(row?.reason).toBe(c.reason);
      expect(row?.reasonSource).toBe(
        c.kind === "with" ? "self-reported" : undefined,
      );

      // The bulk text behind the comparison is the per-run row's.
      const bulk = await service([f.run], taskStore(facts)).report(
        undefined,
        undefined,
        undefined,
        command,
        { scope: ALL_ACCOUNTS, bulk: true },
      );
      expect(
        bulk.runs[0]?.steps.find((s) => s.stepNumber === f.step),
      ).toMatchObject({ status: "skipped", reason: c.reason });
    });

    it("splits no-reason the same way in every read", async () => {
      const { facts, runs, step } = allCases(command);
      const window = {
        from: "2026-01-15T00:00:00.000Z",
        to: "2026-01-29T00:00:00.000Z",
        scope: ALL_ACCOUNTS,
      };
      const svc = service(runs, taskStore(facts));
      const summary = await adherenceSummary(svc, window);
      expect(stepOf(summary, command, step)).toMatchObject(SPLIT);

      const trend = await adherenceTrend(svc, { ...window, command });
      expect(
        trend.commands[0]?.buckets[0]?.steps.find((s) => s.stepNumber === step),
      ).toEqual(stepOf(summary, command, step));

      for (const s of summary.commands.flatMap((c) => c.steps)) {
        expect(s.skippedNoReasonGiven + s.skippedNotRecorded).toBe(
          s.skippedNoReason,
        );
      }

      // The per-run report's own series counts agree (no reason text kept).
      const report = await perRunService(runs, facts).report(
        undefined,
        undefined,
        undefined,
        command,
        { scope: ALL_ACCOUNTS },
      );
      expect(
        report.overall.steps.find((s) => s.stepNumber === step),
      ).toMatchObject(SPLIT);

      // A baseline with no skips, so the step reads as worsened.
      const baseline: Run = {
        id: "base",
        itemId: command === "dev-task" ? "T-base" : "o/r#999",
        phase: command,
        day: "2026-01-05",
        // Neither command's step is skipped on it.
        agents: ["general-purpose", "shipwright:code-reviewer"],
      };
      const compare = await adherenceCompare(
        service([...runs, baseline], taskStore(facts)),
        { ...window, command, minRuns: 1 },
      );
      expect(
        compare.steps?.find((s) => s.stepNumber === step)?.reasons,
      ).toMatchObject({ noReason: 3, noReasonGiven: 2, notRecorded: 1 });
    });
  },
);

describe("patch: the no-reason split", () => {
  it("tells a closing event with no line from nothing recorded", async () => {
    const summary = await summarise(
      [patchRun, { id: "p2", itemId: "o/r#6", phase: "patch" }],
      taskStore(patchFacts()),
    );
    expect(stepOf(summary, "patch", "5b")).toMatchObject({
      skippedNoReason: 2,
      skippedNoReasonGiven: 1,
      skippedNotRecorded: 1,
    });
  });
});

// ─── Steps the run reported it ran ───────────────────────────────────────────

/** Where a run's `[step-ran:<id>]` line was recorded. */
type LineRecord = "gate" | "closing";

/**
 * One single-run item of `command`, with a line for `step` in `record`; no
 * `step` records a gate record (patch, merge: a closing event) with no line.
 */
function reported(
  command: Run["phase"],
  n: number,
  step?: string,
  record: LineRecord = command === "patch" || command === "merge"
    ? "closing"
    : "gate",
) {
  const dev = command === "dev-task";
  const runId = `${command}-ran-${n}`;
  const prNumber = 200 + n;
  const owner = dev ? { taskId: `T-ran-${n}` } : { repo: "o/r", prNumber };
  const stepsRan = step ? [{ step, result: "done" }] : [];
  const run: Run = {
    id: runId,
    itemId: dev ? `T-ran-${n}` : `o/r#${prNumber}`,
    phase: command,
  };
  return {
    run,
    task: dev ? task(`T-ran-${n}`) : undefined,
    pr: dev ? undefined : { repo: "o/r", prNumber },
    gate:
      record === "gate"
        ? [gateEvent(owner, runId, "pass", undefined, stepsRan)]
        : [],
    closing:
      record === "closing" ? [closingFact(owner, runId, [], stepsRan)] : [],
  };
}

function reportedFacts(items: ReturnType<typeof reported>[]) {
  const gates = (dev: boolean) =>
    items.filter((i) => !!i.task === dev).flatMap((i) => i.gate);
  const facts: AdherenceFactRows = {
    tasks: items.flatMap((i) => (i.task ? [i.task] : [])),
    prs: items.flatMap((i) => (i.pr ? [i.pr] : [])),
    taskGateEvents: gates(true),
    gateEvents: gates(false),
    closingEvents: items.flatMap((i) => i.closing),
  };
  return { facts, runs: items.map((i) => i.run) };
}

const bucketStep = (
  trend: Awaited<ReturnType<typeof adherenceTrend>>,
  stepNumber: string,
) =>
  trend.commands[0]?.buckets[0]?.steps.find((s) => s.stepNumber === stepNumber);

const FOLLOWED = { followed: 1, skipped: 0, unmeasured: 0 };
const UNMEASURED = { followed: 0, skipped: 0, unmeasured: 1 };

describe("summary and trend: reported steps", () => {
  it.each([
    ["the gate record", "dev-task", "7", "gate"],
    ["the closing event", "dev-task", "7", "closing"],
    ["the closing event", "patch", "5a.7", "closing"],
    ["the PR gate record", "review", "9.5", "gate"],
    ["the closing event", "review", "9.5", "closing"],
  ] as const)(
    "counts a line in %s as followed (%s step %s)",
    async (_name, command, step, record) => {
      const { facts, runs } = reportedFacts([
        reported(command, 0, step, record),
      ]);
      const svc = service(runs, taskStore(facts));
      const window = { scope: ALL_ACCOUNTS };
      const summary = await adherenceSummary(svc, window);
      expect(stepOf(summary, command, step)).toMatchObject(FOLLOWED);
      const trend = await adherenceTrend(svc, { ...window, command });
      expect(bucketStep(trend, step)).toMatchObject(FOLLOWED);
    },
  );

  it("falls back to the closing event when the gate record has no line", async () => {
    const item = reported("dev-task", 0);
    const { facts, runs } = reportedFacts([
      {
        ...item,
        closing: reported("dev-task", 0, "7", "closing").closing,
      },
    ]);
    const summary = await summarise(runs, taskStore(facts));
    expect(stepOf(summary, "dev-task", "7")).toMatchObject(FOLLOWED);
  });

  it.each([
    ["dev-task", "7"],
    ["patch", "5a.7"],
    ["review", "9.5"],
  ] as const)(
    "without the line, %s step %s is unmeasured, never skipped",
    async (command, step) => {
      const { facts, runs } = reportedFacts([reported(command, 0)]);
      const summary = await summarise(runs, taskStore(facts));
      expect(stepOf(summary, command, step)).toMatchObject(UNMEASURED);
    },
  );

  it("counts a merge line in the trend with command=merge", async () => {
    const { facts, runs } = reportedFacts([reported("merge", 0, "2b")]);
    const svc = service(runs, taskStore(facts));
    const trend = await adherenceTrend(svc, {
      scope: ALL_ACCOUNTS,
      command: "merge",
    });
    expect(bucketStep(trend, "2b")).toMatchObject(FOLLOWED);
    // Merge is not part of the default command set.
    const summary = await adherenceSummary(svc, { scope: ALL_ACCOUNTS });
    expect(summary.commands.map((c) => c.command)).not.toContain("merge");
  });
});

describe("summary: reported steps add no reads and move no rate", () => {
  const items = (lines: boolean) => [
    reported("dev-task", 0, lines ? "7" : undefined),
    reported("review", 1, lines ? "9.5" : undefined),
    reported("patch", 2, lines ? "5a.7" : undefined),
  ];

  async function read(lines: boolean) {
    const { facts, runs } = reportedFacts(items(lines));
    let requests = 0;
    const store = taskStore(facts, (body) => {
      requests++;
      return body;
    });
    const perRun: string[] = [];
    const spy = <T>(name: string, value: T) => {
      perRun.push(name);
      return Promise.resolve(value);
    };
    const svc = new AdherenceService(cronRuns(runs), REQUIRED_STEPS, {
      getAdherenceFacts: store.getAdherenceFacts,
      getTask: () => spy("getTask", null),
      getPrByNumber: () => spy("getPrByNumber", null),
      getVerificationChecks: () => spy("getVerificationChecks", []),
      getTaskEvents: () => spy("getTaskEvents", []),
      getPrEvents: () => spy("getPrEvents", []),
      getReviewPasses: () => spy("getReviewPasses", []),
    });
    const summary = await adherenceSummary(svc, { scope: ALL_ACCOUNTS });
    return {
      summary,
      requests,
      perRun,
      rates: summary.commands.map((c) => ({
        command: c.command,
        runs: c.runs,
        adherentRuns: c.adherentRuns,
        rate: c.runs ? c.adherentRuns / c.runs : null,
      })),
    };
  }

  it("leaves runs, adherentRuns, rate and the request count unchanged", async () => {
    const withLines = await read(true);
    const without = await read(false);
    expect(stepOf(withLines.summary, "review", "9.5")?.followed).toBe(1);
    expect(withLines.rates).toEqual(without.rates);
    expect(withLines.requests).toBe(without.requests);
    expect(withLines.perRun).toEqual([]);
    // No pass stored a scan status, so review 10.4 is unmeasured.
    expect(stepOf(withLines.summary, "review", "10.4")).toMatchObject(
      UNMEASURED,
    );
  });
});

describe("reported steps: summary agrees with the per-run list", () => {
  it.each([
    ["dev-task", "7"],
    ["review", "9.5"],
    ["patch", "5a.7"],
    ["merge", "2b"],
  ] as const)("%s", async (command, step) => {
    const { facts, runs } = reportedFacts([
      reported(command, 0, step),
      reported(command, 1, step, "closing"),
      reported(command, 2),
    ]);
    const window = { scope: ALL_ACCOUNTS };
    const trend = await adherenceTrend(service(runs, taskStore(facts)), {
      ...window,
      command,
    });
    const report = await perRunService(runs, facts).report(
      undefined,
      undefined,
      undefined,
      command,
      { ...window, allItemRuns: true },
    );
    const rows = (report.itemRuns ?? []).flatMap((r) => r.steps);
    const selfReported = (trend.commands[0]?.buckets[0]?.steps ?? []).filter(
      (s) => s.proofKind === "selfReported",
    );
    for (const s of selfReported) {
      const count = (status: string) =>
        rows.filter((r) => r.stepNumber === s.stepNumber && r.status === status)
          .length;
      expect({
        step: s.stepNumber,
        followed: s.followed,
        skipped: s.skipped,
        unmeasured: s.unmeasured,
      }).toEqual({
        step: s.stepNumber,
        followed: count("ran"),
        skipped: count("skipped"),
        unmeasured: count("unmeasured"),
      });
    }
    expect(selfReported.find((s) => s.stepNumber === step)).toMatchObject({
      followed: 2,
      skipped: 0,
      unmeasured: 1,
    });
  });
});
