import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS } from "./account-scope.ts";
import {
  ADHERENCE_DISCLAIMER,
  AdherenceService,
  aggregateGate,
  buildReport,
  buildRunAdherence,
  type CronRunRow,
  ENRICHMENT_CONCURRENCY,
  enrichmentsFromFacts,
  findingVerifierRan,
  type GateOutcomeValue,
  type GateRunInput,
  latestGateOutcome,
  type ModelBreakdownRow,
  matchGateEvent,
  mergeRunRows,
  PATCH_REQUIRED_STEPS,
  parsePrRef,
  REQUIRED_STEPS,
  REVIEW_REQUIRED_STEPS,
  type RequiredStep,
  type RunEnrichment,
  reviewerDispatchCount,
  type SkillUsageRow,
  type StoredProof,
} from "./adherence.ts";

const agent = (name: string, invocations = 1): SkillUsageRow => ({
  kind: "agent",
  name,
  invocations,
});

const run = (
  id: string,
  fp: string | null = null,
  commandVariant: string | null = null,
) => ({
  id,
  itemId: id,
  contextFingerprint: fp,
  commandVariant,
});

// The nine known sessions skipped the Step 5 and 6.5 dispatches: no
// general-purpose agent rows at all (only skills / root attribution).
const KNOWN_SESSIONS = [
  "VRW-1.1",
  "VRW-1.2",
  "PAU-4.2",
  "PAU-1.10",
  "PAU-1.8",
  "SSX-3.1",
  "SSX-2.2",
  "CDV-1.1",
  "PRL-1.1",
];

describe("dev-task adherence", () => {
  it("flags the nine known sessions as missing Steps 5 and 6.5", () => {
    for (const id of KNOWN_SESSIONS) {
      const r = buildRunAdherence(REQUIRED_STEPS, run(id), [
        { kind: "skill", name: "shipwright:dev-task", invocations: 1 },
        agent("shipwright:researcher"),
      ]);
      expect(r.adherent).toBe(false);
      expect(r.missingSteps).toContain("5");
      expect(r.missingSteps).toContain("6.5");
    }
  });

  it("reports runs with all required dispatches as adherent", () => {
    const r = buildRunAdherence(REQUIRED_STEPS, run("ok"), [
      agent("general-purpose", 2),
      agent("shipwright:docs-refresher"),
    ]);
    expect(r.adherent).toBe(true);
    expect(r.missingSteps).toEqual([]);
  });

  it("counts a spec-compliance-reviewer dispatch as Step 6.5", () => {
    const r = buildRunAdherence(REQUIRED_STEPS, run("scr"), [
      agent("general-purpose", 1),
      agent("shipwright:spec-compliance-reviewer"),
      agent("shipwright:docs-refresher"),
    ]);
    expect(r.missingSteps).toEqual([]);
  });

  it("does not count Step 5's dispatch toward Step 6.5", () => {
    const r = buildRunAdherence(REQUIRED_STEPS, run("one"), [
      agent("general-purpose", 1),
      agent("shipwright:docs-refresher"),
    ]);
    expect(r.missingSteps).toEqual(["6.5"]);
  });

  it("accepts a custom implementer subagent for Step 5", () => {
    const r = buildRunAdherence(REQUIRED_STEPS, run("custom"), [
      agent("my-implementer"),
      agent("general-purpose"),
      agent("shipwright:docs-refresher"),
    ]);
    expect(r.adherent).toBe(true);
  });

  it("marks non-dispatch steps unmeasured", () => {
    const r = buildRunAdherence(REQUIRED_STEPS, run("u"), []);
    const status = (n: string) =>
      r.steps.find((s) => s.stepNumber === n)?.status;
    expect(status("6")).toBe("unmeasured"); // no enrichment => no proof
    expect(status("7")).toBe("unmeasured");
    expect(status("9")).toBe("unmeasured");
  });

  it("aggregates per-step rates overall and per variant", () => {
    const good = buildRunAdherence(REQUIRED_STEPS, run("g", "fpA"), [
      agent("general-purpose", 2),
      agent("shipwright:docs-refresher"),
    ]);
    const bad = buildRunAdherence(REQUIRED_STEPS, run("b", "fpB"), []);
    const report = buildReport(REQUIRED_STEPS, [good, bad]);
    const step5 = report.overall.steps.find((s) => s.stepNumber === "5");
    expect(step5).toMatchObject({ ran: 1, skipped: 1, rate: 0.5 });
    expect(report.overall.adherentRuns).toBe(1);
    expect(report.byVariant.map((v) => v.variant).sort()).toEqual([
      "fpA",
      "fpB",
    ]);
    // Step 6 is now measured (task-store), but no enrichment here => no rate.
    const step6 = report.overall.steps.find((s) => s.stepNumber === "6");
    expect(step6).toMatchObject({ measured: true, rate: null });
    // Step 7 is selfReported (one-shot-evidence 5.2): measured, no line => no rate.
    const step7 = report.overall.steps.find((s) => s.stepNumber === "7");
    expect(step7).toMatchObject({ measured: true, rate: null });
    expect(report.disclaimer).toBe(ADHERENCE_DISCLAIMER);
    expect(report.disclaimer).toContain("started, not that it was done well");
  });

  it("reports a general-purpose dispatch fixture as Step 5 ran", () => {
    const r = buildRunAdherence(REQUIRED_STEPS, run("gp"), [
      agent("general-purpose"),
    ]);
    expect(r.steps.find((s) => s.stepNumber === "5")?.status).toBe("ran");
    expect(r.missingSteps).not.toContain("5");
  });

  it("splits adherence by commandVariant over task-bearing runs only", () => {
    const good = [
      agent("general-purpose", 2),
      agent("shipwright:docs-refresher"),
    ];
    const runs = [
      buildRunAdherence(REQUIRED_STEPS, run("d1", null, "default"), good),
      buildRunAdherence(REQUIRED_STEPS, run("d2", null, "default"), []),
      buildRunAdherence(REQUIRED_STEPS, run("a1", null, "alternate"), good),
      buildRunAdherence(REQUIRED_STEPS, run("n1"), good),
      // Silent tick: no work item, no usage — must not drag rates down.
      buildRunAdherence(
        REQUIRED_STEPS,
        {
          id: "s1",
          itemId: null,
          contextFingerprint: null,
          commandVariant: "alternate",
        },
        [],
      ),
    ];
    const report = buildReport(REQUIRED_STEPS, runs);
    expect(report.counts).toEqual({
      totalRuns: 5,
      taskBearingRuns: 4,
      silentTicks: 1,
      mixedTasks: 0,
      notJudgedRuns: 0,
    });
    expect(report.overall.runs).toBe(4);
    expect(
      report.byCommandVariant.map((v) => [
        v.commandVariant,
        v.runs,
        v.adherentRuns,
        v.adherenceRate,
      ]),
    ).toEqual([
      ["alternate", 1, 1, 1],
      ["default", 2, 1, 0.5],
      [null, 1, 1, 1],
    ]);
  });

  describe("task-store enrichment (DTA-6.2)", () => {
    const STEPS: RequiredStep[] = [
      ...REQUIRED_STEPS,
      {
        stepNumber: "2",
        title: "Start",
        mandatory: true,
        proofOfRunning: "task startedAt set",
        measurable: true,
        proofKind: "taskStoreState",
      },
    ];
    const baseTask = {
      repo: "app-vitals/shipwright",
      startedAt: null,
      pr: null,
      prCreatedAt: null,
    };
    const enrich = (over: Partial<RunEnrichment> = {}): RunEnrichment => ({
      task: baseTask,
      checks: [],
      pr: null,
      ...over,
    });
    const status = (e: RunEnrichment | undefined, n: string) =>
      buildRunAdherence(STEPS, run("e"), [], e).steps.find(
        (s) => s.stepNumber === n,
      )?.status;

    it("leaves steps 2/8/9/9b unmeasured when enrichment is absent", () => {
      for (const n of ["2", "8", "9", "9b"]) {
        expect(status(undefined, n)).toBe("unmeasured");
      }
    });

    it("Step 2 ran when task.startedAt is set, else unmeasured", () => {
      const started = enrich({
        task: { ...baseTask, startedAt: "2026-10-01T00:00:00Z" },
      });
      expect(status(started, "2")).toBe("ran");
      expect(status(enrich(), "2")).toBe("unmeasured");
    });

    it("Step 8 ran on ran_passed/ran_failed rows; skipped when present but none ran; unmeasured when absent", () => {
      expect(status(enrich({ checks: [{ status: "ran_passed" }] }), "8")).toBe(
        "ran",
      );
      expect(status(enrich({ checks: [{ status: "ran_failed" }] }), "8")).toBe(
        "ran",
      );
      expect(
        status(
          enrich({ checks: [{ status: "skipped" }, { status: "timed_out" }] }),
          "8",
        ),
      ).toBe("skipped");
      expect(status(enrich(), "8")).toBe("unmeasured");
    });

    it("Step 9 ran when task.pr or prCreatedAt is set", () => {
      expect(status(enrich({ task: { ...baseTask, pr: 12 } }), "9")).toBe(
        "ran",
      );
      expect(
        status(
          enrich({
            task: { ...baseTask, prCreatedAt: "2026-10-01T00:00:00Z" },
          }),
          "9",
        ),
      ).toBe("ran");
      expect(status(enrich(), "9")).toBe("unmeasured");
    });

    it("Step 9b ran when task.ciFixAttempts is recorded (0 or more)", () => {
      const withAttempts = (ciFixAttempts: number | null | undefined) =>
        enrich({ task: { ...baseTask, ciFixAttempts } });
      expect(status(withAttempts(0), "9b")).toBe("ran");
      expect(status(withAttempts(2), "9b")).toBe("ran");
      // The PR record's commitsCiFix is no longer the proof.
      expect(status(enrich({ pr: { commitsCiFix: 2 } }), "9b")).toBe(
        "unmeasured",
      );
    });

    it("Step 9b is unmeasured, not skipped, without ciFixAttempts", () => {
      expect(status(enrich(), "9b")).toBe("unmeasured");
      expect(
        status(enrich({ task: { ...baseTask, ciFixAttempts: null } }), "9b"),
      ).toBe("unmeasured");
    });

    it("reads unmeasured, never skipped, when the stored record is absent (2/6/8/9/9b)", () => {
      for (const n of ["2", "6", "8", "9", "9b"]) {
        expect(status(enrich(), n)).toBe("unmeasured");
      }
    });

    it("summarize counts the four steps and selfReported Step 7 as measured", () => {
      const r = buildRunAdherence(STEPS, run("m"), [], enrich());
      const report = buildReport(STEPS, [r]);
      for (const n of ["2", "7", "8", "9", "9b"]) {
        expect(
          report.overall.steps.find((s) => s.stepNumber === n)?.measured,
        ).toBe(true);
      }
    });

    it("measures Step 6 from task.simplifyTotal (DTA-8.3)", () => {
      const st = (simplifyTotal: number | null | undefined) =>
        buildRunAdherence(
          STEPS,
          run("s6"),
          [],
          enrich({ task: { ...enrich().task, simplifyTotal } }),
        ).steps.find((s) => s.stepNumber === "6")?.status;
      expect(st(0)).toBe("ran");
      expect(st(3)).toBe("ran");
      expect(st(null)).toBe("unmeasured");
      expect(st(undefined)).toBe("unmeasured");
      const report = buildReport(STEPS, [
        buildRunAdherence(STEPS, run("m"), [], enrich()),
      ]);
      expect(
        report.overall.steps.find((s) => s.stepNumber === "6")?.measured,
      ).toBe(true);
    });

    it("measures Step 10 from task.ciGateResult: a stored value (none included) is ran, absent or empty is unmeasured", () => {
      const gate = (ciGateResult: string | null | undefined) =>
        status(enrich({ task: { ...baseTask, ciGateResult } }), "10");
      expect(gate("passed")).toBe("ran");
      expect(gate("failed")).toBe("ran");
      expect(gate("none")).toBe("ran");
      expect(gate(null)).toBe("unmeasured");
      expect(gate(undefined)).toBe("unmeasured");
      expect(gate("")).toBe("unmeasured");
      expect(status(undefined, "10")).toBe("unmeasured");
    });

    it("step 10 changes neither runs, adherentRuns nor the adherence rate", () => {
      const adherentRun = (ciGateResult: string | null) =>
        buildRunAdherence(
          STEPS,
          run("c"),
          [
            agent("my-implementer"),
            agent("general-purpose"),
            agent("shipwright:docs-refresher"),
          ],
          enrich({ task: { ...baseTask, ciGateResult } }),
        );
      const withValue = buildReport(STEPS, [adherentRun("none")]).overall;
      const without = buildReport(STEPS, [adherentRun(null)]).overall;
      expect(without.adherentRuns).toBe(1);
      expect(withValue.runs).toBe(without.runs);
      expect(withValue.adherentRuns).toBe(without.adherentRuns);
      expect(withValue.adherenceRate).toBe(without.adherenceRate);
      expect(withValue.steps.find((s) => s.stepNumber === "10")).toMatchObject({
        measured: true,
        ran: 1,
        rate: 1,
      });
      expect(without.steps.find((s) => s.stepNumber === "10")).toMatchObject({
        measured: true,
        ran: 0,
        rate: null,
      });
    });

    it("bulk enrichment carries ciGateResult, so step 10 reads from the bulk facts", () => {
      const e = enrichmentsFromFacts(
        ["T-1"],
        {
          tasks: [
            {
              id: "T-1",
              repo: "org/r",
              pr: null,
              startedAt: null,
              prCreatedAt: null,
              ciGateResult: "none",
            },
          ],
          prs: [],
          checks: [],
        },
        "dev-task",
      ).get("T-1");
      expect(e?.task.ciGateResult).toBe("none");
      expect(status(e, "10")).toBe("ran");
    });
  });

  describe("mergeRunRows / stalled-then-resumed runs (DTA-8.3)", () => {
    const base = {
      itemId: "SPL-2.8",
      contextFingerprint: null,
      commandVariant: null,
    };

    it("merges two rows for one itemId: union of dispatches, counted once", async () => {
      const rows = [
        {
          ...base,
          id: "stalled",
          skillUsage: [agent("shipwright:researcher")],
        },
        {
          ...base,
          id: "resumed",
          commandVariant: "alternate",
          skillUsage: [
            agent("general-purpose", 2),
            agent("shipwright:researcher"),
          ],
        },
        { ...base, id: "tick", itemId: null, skillUsage: [] },
        { ...base, id: "tick2", itemId: null, skillUsage: [] },
      ];
      const merged = mergeRunRows(rows);
      expect(merged.map((r) => r.id)).toEqual(["resumed", "tick", "tick2"]);
      expect(merged[0].commandVariant).toBe("alternate");
      expect(
        merged[0].skillUsage.find((u) => u.name === "shipwright:researcher")
          ?.invocations,
      ).toBe(2);

      const p = { agentCronRun: { findMany: async () => rows } } as never;
      const report = await new AdherenceService(p).report(
        undefined,
        undefined,
        undefined,
        undefined,
        { scope: ALL_ACCOUNTS },
      );
      expect(report.counts).toEqual({
        totalRuns: 3,
        taskBearingRuns: 1,
        silentTicks: 2,
        // Arm membership uses the raw rows: stalled (null) + resumed
        // (alternate) spans two commandVariant values, so it is mixed.
        mixedTasks: 1,
        notJudgedRuns: 0,
      });
      const r = report.runs[0];
      expect(r.steps.find((s) => s.stepNumber === "5")?.status).toBe("ran");
      expect(r.missingSteps).not.toContain("5");
    });

    it("falls back to earlier fingerprint when the latest row lacks one", () => {
      const merged = mergeRunRows([
        { ...base, id: "a", contextFingerprint: "fp", skillUsage: [] },
        { ...base, id: "b", skillUsage: [] },
      ]);
      expect(merged).toHaveLength(1);
      expect(merged[0].contextFingerprint).toBe("fp");
    });

    it("keeps the first row's startedAt and the latest row's completedAt", () => {
      const started1 = new Date("2026-01-05T09:00:00Z");
      const started2 = new Date("2026-01-13T09:00:00Z");
      const completed2 = new Date("2026-01-13T09:30:00Z");
      const [m] = mergeRunRows([
        {
          ...base,
          id: "a",
          startedAt: started1,
          completedAt: new Date("2026-01-05T09:30:00Z"),
          skillUsage: [],
        },
        {
          ...base,
          id: "b",
          startedAt: started2,
          completedAt: completed2,
          skillUsage: [],
        },
      ]);
      expect(m.startedAt).toEqual(started1);
      expect(m.completedAt).toEqual(completed2);
    });

    it("gives a null completedAt when the latest row never completed, not an earlier one", () => {
      const [m] = mergeRunRows([
        {
          ...base,
          id: "a",
          startedAt: new Date("2026-01-05T09:00:00Z"),
          completedAt: new Date("2026-01-05T09:30:00Z"),
          skillUsage: [],
        },
        {
          ...base,
          id: "b",
          startedAt: new Date("2026-01-13T09:00:00Z"),
          completedAt: null,
          skillUsage: [],
        },
      ]);
      expect(m.completedAt).toBeNull();
    });
  });

  describe("AdherenceService enrichment fetching", () => {
    const rows = [
      {
        id: "r1",
        itemId: "T-1",
        contextFingerprint: null,
        commandVariant: null,
        skillUsage: [],
      },
      {
        id: "r2",
        itemId: "T-2",
        contextFingerprint: null,
        commandVariant: null,
        skillUsage: [],
      },
      {
        id: "r3",
        itemId: "T-3",
        contextFingerprint: null,
        commandVariant: null,
        skillUsage: [],
      },
      {
        id: "r4",
        itemId: null,
        contextFingerprint: null,
        commandVariant: null,
        skillUsage: [],
      },
    ];
    const prisma = {
      agentCronRun: { findMany: async () => rows },
    } as never;
    const task = {
      repo: "o/r",
      startedAt: "2026-10-01T00:00:00Z",
      pr: 7,
      prCreatedAt: null,
      mergedAt: null,
      deployedAt: null,
      ciFixAttempts: 0,
    };

    it("enriches task-bearing runs, degrading on 404 and fetch failure", async () => {
      const calls: string[] = [];
      const svc = new AdherenceService(prisma, REQUIRED_STEPS, {
        getTask: async (id: string) => {
          calls.push(id);
          if (id === "T-2") return null;
          if (id === "T-3") throw new Error("boom");
          return task;
        },
        getPrByNumber: async () => ({ commitsCiFix: 1 }) as never,
        getVerificationChecks: (async () => [
          { status: "ran_passed" },
        ]) as never,
      });
      const report = await svc.report(
        undefined,
        undefined,
        undefined,
        undefined,
        { scope: ALL_ACCOUNTS },
      );
      const st = (i: number, n: string) =>
        report.runs[i]?.steps.find((s) => s.stepNumber === n)?.status;
      expect(st(0, "8")).toBe("ran");
      expect(st(0, "9")).toBe("ran");
      expect(st(0, "9b")).toBe("ran");
      for (const i of [1, 2, 3]) expect(st(i, "8")).toBe("unmeasured");
      expect(calls).toEqual(["T-1", "T-2", "T-3"]);
    });

    const manyRuns = (ids: string[]) =>
      ids.map((itemId, i) => ({
        id: `r${i}`,
        itemId,
        contextFingerprint: null,
        commandVariant: null,
        skillUsage: [],
      }));

    it("bounds in-flight enrichment to ENRICHMENT_CONCURRENCY", async () => {
      const ids = Array.from({ length: 30 }, (_, i) => `T-${i}`);
      const p = {
        agentCronRun: { findMany: async () => manyRuns(ids) },
      } as never;
      let inFlight = 0;
      let max = 0;
      const svc = new AdherenceService(p, REQUIRED_STEPS, {
        getTask: async () => {
          inFlight++;
          max = Math.max(max, inFlight);
          await new Promise((r) => setTimeout(r, 2));
          inFlight--;
          return task;
        },
      });
      const report = await svc.report(
        undefined,
        undefined,
        undefined,
        undefined,
        { scope: ALL_ACCOUNTS },
      );
      expect(report.runs).toHaveLength(30);
      expect(max).toBeGreaterThan(1);
      expect(max).toBeLessThanOrEqual(ENRICHMENT_CONCURRENCY);
    });

    it("looks up each shared itemId once per request", async () => {
      const p = {
        agentCronRun: {
          findMany: async () => manyRuns(["T-1", "T-1", "T-1", "T-2"]),
        },
      } as never;
      const calls = { task: 0, checks: 0, pr: 0 };
      const svc = new AdherenceService(p, REQUIRED_STEPS, {
        getTask: async () => {
          calls.task++;
          return task;
        },
        getVerificationChecks: async () => {
          calls.checks++;
          return [{ status: "ran_passed" }];
        },
        getPrByNumber: async () => {
          calls.pr++;
          return { commitsCiFix: 1 };
        },
      });
      await svc.report(undefined, undefined, undefined, undefined, {
        scope: ALL_ACCOUNTS,
      });
      expect(calls).toEqual({ task: 2, checks: 2, pr: 2 });
      await svc.report(undefined, undefined, undefined, undefined, {
        scope: ALL_ACCOUNTS,
      });
      expect(calls).toEqual({ task: 4, checks: 4, pr: 4 });
    });

    it("behaves as before with no fetchers", async () => {
      const report = await new AdherenceService(prisma).report(
        undefined,
        undefined,
        undefined,
        undefined,
        { scope: ALL_ACCOUNTS },
      );
      expect(
        report.runs[0]?.steps.find((s) => s.stepNumber === "9")?.status,
      ).toBe("unmeasured");
    });
  });
});

describe("per-arm outcomes (DTA-8.2)", () => {
  const enr = (
    ciFixAttempts: number | null | undefined,
    pr: { patchCycles: number; reviewCycles: number } | null,
  ): RunEnrichment => ({
    task: {
      startedAt: null,
      pr: pr ? 1 : null,
      prCreatedAt: null,
      ...(ciFixAttempts === undefined ? {} : { ciFixAttempts }),
    },
    checks: [],
    pr: pr ? { commitsCiFix: null, ...pr } : null,
  });
  const r = (id: string, arm: string | null, itemId: string | null = id) =>
    buildRunAdherence(
      REQUIRED_STEPS,
      {
        id: `${id}-${arm}-${Math.random()}`,
        itemId,
        contextFingerprint: null,
        commandVariant: arm,
      },
      [],
    );
  const arm = (report: ReturnType<typeof buildReport>, v: string | null) =>
    report.byCommandVariant.find((s) => s.commandVariant === v)?.outcomes;

  it("computes single-arm means, shares and CI first-pass rate", () => {
    const runs = [
      r("a", "default"),
      r("b", "default"),
      r("c", "default"),
      r("d", "alternate"),
    ];
    const e = new Map<string, RunEnrichment | undefined>([
      ["a", enr(0, { patchCycles: 0, reviewCycles: 1 })],
      ["b", enr(2, { patchCycles: 2, reviewCycles: 3 })],
      ["c", enr(0, { patchCycles: 4, reviewCycles: 2 })],
      ["d", enr(1, { patchCycles: 1, reviewCycles: 0 })],
    ]);
    const rep = buildReport(REQUIRED_STEPS, runs, e);
    expect(arm(rep, "default")).toEqual({
      tasks: 3,
      prs: 3,
      meanPatchCycles: 2,
      shareZeroPatchCycles: 1 / 3,
      shareTwoPlusPatchCycles: 2 / 3,
      meanReviewCycles: 2,
      ciFirstPassRate: 2 / 3,
      meanCiFixAttempts: 2 / 3,
    });
    expect(arm(rep, "alternate")).toMatchObject({
      tasks: 1,
      meanPatchCycles: 1,
      ciFirstPassRate: 0,
      meanCiFixAttempts: 1,
    });
    expect(rep.counts.mixedTasks).toBe(0);
  });

  it("excludes tasks that ran in both arms and counts them", () => {
    const runs = [
      r("a", "default"),
      r("m", "default"),
      r("m", "alternate"),
      r("n", "default"),
      r("n", null),
    ];
    const e = new Map<string, RunEnrichment | undefined>([
      ["a", enr(0, { patchCycles: 1, reviewCycles: 1 })],
      ["m", enr(3, { patchCycles: 5, reviewCycles: 5 })],
      ["n", enr(3, { patchCycles: 5, reviewCycles: 5 })],
    ]);
    const rep = buildReport(REQUIRED_STEPS, runs, e);
    expect(rep.counts.mixedTasks).toBe(2);
    expect(arm(rep, "default")).toMatchObject({
      tasks: 1,
      meanPatchCycles: 1,
      ciFirstPassRate: 1,
    });
    expect(arm(rep, "alternate")?.tasks).toBe(0);
    expect(arm(rep, "alternate")?.meanPatchCycles).toBeNull();
    expect(arm(rep, null)?.tasks).toBe(0);
    // runs themselves still counted per arm
    expect(
      rep.byCommandVariant.find((s) => s.commandVariant === "alternate")?.runs,
    ).toBe(1);
  });

  it("dedupes a task with several runs in the same arm", () => {
    const runs = [r("a", "default"), r("a", "default"), r("a", "default")];
    const e = new Map([["a", enr(1, { patchCycles: 2, reviewCycles: 4 })]]);
    const rep = buildReport(REQUIRED_STEPS, runs, e);
    expect(arm(rep, "default")).toMatchObject({
      tasks: 1,
      prs: 1,
      meanPatchCycles: 2,
      meanReviewCycles: 4,
      meanCiFixAttempts: 1,
    });
    expect(rep.byVariant[0]?.outcomes.tasks).toBe(1);
    expect(rep.overall.outcomes.tasks).toBe(1);
  });

  it("handles unenriched tasks, missing PRs and null ciFixAttempts", () => {
    const runs = [
      r("u", "default"),
      r("nopr", "default"),
      r("nullci", "default"),
      r("silent", "default", null),
    ];
    const e = new Map<string, RunEnrichment | undefined>([
      ["u", undefined],
      ["nopr", enr(0, null)],
      ["nullci", enr(null, { patchCycles: 0, reviewCycles: 0 })],
    ]);
    const rep = buildReport(REQUIRED_STEPS, runs, e);
    expect(arm(rep, "default")).toEqual({
      tasks: 2,
      prs: 1,
      meanPatchCycles: 0,
      shareZeroPatchCycles: 1,
      shareTwoPlusPatchCycles: 0,
      meanReviewCycles: 0,
      ciFirstPassRate: 1,
      meanCiFixAttempts: 0,
    });
    // no enrichment map at all -> all-null outcomes, no leakage into runs
    const bare = buildReport(REQUIRED_STEPS, runs);
    expect(bare.overall.outcomes.tasks).toBe(0);
    expect(bare.overall.outcomes.ciFirstPassRate).toBeNull();
    expect(JSON.stringify(bare.runs)).not.toContain("patchCycles");
  });

  it("service passes cached enrichment through without extra lookups", async () => {
    const rows = ["T-1", "T-1", "T-2"].map((itemId, i) => ({
      id: `r${i}`,
      itemId,
      contextFingerprint: null,
      commandVariant: i === 1 ? "alternate" : "default",
      skillUsage: [],
    }));
    const calls = { task: 0, pr: 0 };
    const svc = new AdherenceService(
      { agentCronRun: { findMany: async () => rows } } as never,
      REQUIRED_STEPS,
      {
        getTask: async () => {
          calls.task++;
          return {
            repo: "o/r",
            startedAt: null,
            pr: 1,
            prCreatedAt: null,
            ciFixAttempts: 0,
          };
        },
        getPrByNumber: async () => {
          calls.pr++;
          return { commitsCiFix: 0, patchCycles: 1, reviewCycles: 2 };
        },
      },
    );
    const rep = await svc.report(undefined, undefined, undefined, undefined, {
      scope: ALL_ACCOUNTS,
    });
    expect(calls).toEqual({ task: 2, pr: 2 });
    expect(rep.counts.mixedTasks).toBe(1);
    expect(arm(rep, "default")).toMatchObject({
      tasks: 1,
      meanPatchCycles: 1,
      ciFirstPassRate: 1,
    });
  });
});

describe("patch adherence (DTA-9.2)", () => {
  const patchRun = (
    steps: RequiredStep[],
    r: Parameters<typeof buildRunAdherence>[1],
    usage: SkillUsageRow[],
    e?: RunEnrichment,
  ) => buildRunAdherence(steps, r, usage, e, "patch");
  const status = (
    r: { steps: { stepNumber: string; status: string }[] },
    n: string,
  ) => r.steps.find((s) => s.stepNumber === n)?.status;
  const pr = (id: string, cv: string | null = null) => ({
    id,
    itemId: `o/r#${id}`,
    contextFingerprint: null,
    commandVariant: cv,
  });

  it("never skips a dispatch step from a missing dispatch alone", () => {
    const none = patchRun(PATCH_REQUIRED_STEPS, pr("2"), [
      { kind: "skill", name: "shipwright:patch", invocations: 1 },
    ]);
    expect(status(none, "5b")).toBe("unmeasured");
    expect(status(none, "6c")).toBe("unmeasured");
    expect(none.missingSteps).toEqual([]);
  });

  it("leaves conflict, claim and marker steps unmeasured", () => {
    const r = patchRun(PATCH_REQUIRED_STEPS, pr("1"), [agent("a")]);
    for (const n of [
      "4b",
      "6c",
      "5c.5",
      "6d.5",
      "6.5",
      "3d",
      "4a.6",
      "5a.6",
      "6b.5",
      "5a.6b",
      "5a.7",
      "6b.6",
    ]) {
      expect(status(r, n)).toBe("unmeasured");
    }
  });

  it("does not prove the push (4c.5) from the PR record", () => {
    const run = patchRun(PATCH_REQUIRED_STEPS, pr("1"), [agent("a")], {
      task: { startedAt: null, pr: null, prCreatedAt: null },
      checks: [],
      pr: { commitsCiFix: null, patchCycles: 0, commitSha: "abc" },
    });
    expect(status(run, "4c.5")).toBe("unmeasured");
  });

  it("parses org/repo#N item ids", () => {
    expect(parsePrRef("app-vitals/shipwright#12")).toEqual({
      repo: "app-vitals/shipwright",
      pr: 12,
    });
    expect(parsePrRef("DTA-9.2")).toBeNull();
    expect(parsePrRef(null)).toBeNull();
  });

  it("bulk enrichment resolves a task-id itemId to its task's PR", () => {
    const enriched = enrichmentsFromFacts(
      ["T-1", "T-NOPR"],
      {
        tasks: [
          {
            id: "T-1",
            repo: "org/r",
            pr: 7,
            startedAt: null,
            prCreatedAt: null,
          },
          {
            id: "T-NOPR",
            repo: "org/r",
            pr: null,
            startedAt: null,
            prCreatedAt: null,
          },
        ],
        prs: [{ repo: "org/r", prNumber: 7, commitsCiFix: 0, patchCycles: 2 }],
        checks: [],
      },
      "patch",
    );
    const e = enriched.get("T-1");
    expect(e?.task).toMatchObject({ repo: "org/r", pr: 7 });
    expect(e?.pr?.patchCycles).toBe(2);
    expect(enriched.get("T-NOPR")).toBeUndefined();
  });

  it("reproduces ~5% fix dispatch over task-bearing runs, grouped by commandVariant", () => {
    const reviewPushed = (dispatches: number): StoredProof => ({
      patch: [
        {
          ids: ["p"],
          stepsRan: [{ step: "5a.7", result: "done" }],
          dispatches,
          cutOff: false,
          windows: [{ startedAt: new Date(0), endedAt: null }],
          facts: {
            lifecycleEvents: [
              {
                method: "patch",
                at: "2026-01-01T00:00:00.000Z",
                claimPhase: null,
                commitChanged: true,
                ciFailureChanged: false,
              },
            ],
          },
        },
      ],
    });
    const runs = Array.from({ length: 20 }, (_, i) =>
      buildRunAdherence(
        PATCH_REQUIRED_STEPS,
        pr(String(i), i % 2 ? "alternate" : "default"),
        i === 3 ? [agent("general-purpose")] : [],
        undefined,
        "patch",
        undefined,
        undefined,
        reviewPushed(i === 3 ? 1 : 0),
      ),
    );
    runs.push(
      patchRun(
        PATCH_REQUIRED_STEPS,
        {
          id: "silent",
          itemId: null,
          contextFingerprint: null,
          commandVariant: null,
        },
        [],
      ),
    );
    const report = buildReport(PATCH_REQUIRED_STEPS, runs, undefined, "patch");
    expect(report.counts).toEqual({
      totalRuns: 21,
      taskBearingRuns: 20,
      silentTicks: 1,
      mixedTasks: 0,
      mixedPrs: 0,
      notJudgedRuns: 0,
    });
    const rate = (s: {
      steps: { stepNumber: string; rate: number | null }[];
    }) => s.steps.find((x) => x.stepNumber === "5b")?.rate;
    expect(rate(report.overall)).toBe(0.05);
    expect(report.byCommandVariant.map((c) => c.commandVariant)).toEqual([
      "alternate",
      "default",
    ]);
    expect(rate(report.byCommandVariant[0])).toBe(0.1);
    expect(rate(report.byCommandVariant[1])).toBe(0);
    expect(
      report.overall.steps.find((x) => x.stepNumber === "4b")?.measured,
    ).toBe(false);
    expect(
      report.overall.steps.find((x) => x.stepNumber === "5b")?.measured,
    ).toBe(true);
  });

  describe("service", () => {
    const rows = [
      {
        id: "r1",
        itemId: "o/r#1",
        contextFingerprint: null,
        commandVariant: "default",
        skillUsage: [agent("general-purpose")],
        startedAt: new Date("2026-01-01T00:00:00.000Z"),
        completedAt: new Date("2026-01-01T00:10:00.000Z"),
      },
      {
        id: "r1b",
        itemId: "o/r#1",
        contextFingerprint: null,
        commandVariant: "default",
        skillUsage: [],
      },
      {
        id: "r2",
        itemId: "DTA-1.1",
        contextFingerprint: null,
        commandVariant: "alternate",
        skillUsage: [],
        startedAt: new Date("2026-01-01T00:00:00.000Z"),
        completedAt: new Date("2026-01-01T00:10:00.000Z"),
      },
      {
        id: "r3",
        itemId: null,
        contextFingerprint: null,
        commandVariant: null,
        skillUsage: [],
      },
    ];
    const make = () => {
      const where: unknown[] = [];
      const prisma = {
        agentCronRun: {
          findMany: async (a: { where: unknown }) => {
            where.push(a.where);
            return rows;
          },
        },
      } as never;
      return { prisma, where };
    };

    it("queries the shipwright-patch cron, merges resumes, and enriches via PR ref or task", async () => {
      const { prisma, where } = make();
      const prCalls: string[] = [];
      const svc = new AdherenceService(prisma, REQUIRED_STEPS, {
        getTask: async () => ({
          repo: "o/r",
          startedAt: null,
          pr: 9,
          prCreatedAt: null,
        }),
        getPrByNumber: async (repo: string, n: number) => {
          prCalls.push(`${repo}#${n}`);
          return { commitsCiFix: null, patchCycles: 1, commitSha: "s" };
        },
        getAdherenceFacts: async ({ prRefs }) => ({
          tasks: [],
          prs: [],
          checks: [],
          prRunFacts: (prRefs ?? []).map((ref) => ({
            repo: "o/r",
            prNumber: Number(ref.split("#")[1]),
            lifecycleEvents: [
              {
                method: "patch",
                at: "2026-01-01T00:05:00.000Z",
                claimPhase: null,
                commitChanged: true,
                ciFailureChanged: false,
              },
            ],
            resolvedFindings: [{ at: "2026-01-01T00:05:00.000Z" }],
          })),
        }),
      });
      const report = await svc.report(
        undefined,
        undefined,
        "agent-1",
        "patch",
        { scope: ALL_ACCOUNTS },
      );
      expect(where[0]).toMatchObject({
        skipped: false,
        phaseCron: { name: "shipwright-patch" },
        agentId: "agent-1",
      });
      expect(report.command).toBe("patch");
      expect(report.counts).toEqual({
        totalRuns: 3,
        taskBearingRuns: 2,
        silentTicks: 1,
        mixedTasks: 0,
        mixedPrs: 0,
        notJudgedRuns: 0,
      });
      expect(status(report.runs[0], "5b")).toBe("ran");
      // Review-only, so not the conflict path's upsert.
      expect(status(report.runs[0], "4c.5")).toBe("unmeasured");
      expect(status(report.runs[1], "5b")).toBe("skipped");
      expect(prCalls.sort()).toEqual(["o/r#1", "o/r#9"]);
    });

    it("defaults to dev-task with unchanged output (no command key)", async () => {
      const { prisma, where } = make();
      const report = await new AdherenceService(prisma).report(
        undefined,
        undefined,
        undefined,
        undefined,
        { scope: ALL_ACCOUNTS },
      );
      expect(where[0]).toMatchObject({
        phaseCron: { name: "shipwright-dev-task" },
      });
      expect("command" in report).toBe(false);
    });
  });
});

describe("cost and patch guardrail metrics (DTA-9.3)", () => {
  const mb = (costUsd: number, tokens = 100): ModelBreakdownRow => ({
    inputTokens: tokens,
    outputTokens: tokens / 2,
    cacheReadTokens: tokens * 10,
    cacheCreationTokens: tokens / 4,
    costUsd,
  });
  const rawRun = (
    id: string,
    arm: string | null,
    modelBreakdown: ModelBreakdownRow[] | undefined,
    itemId: string | null = id,
  ): CronRunRow => ({
    id: `${id}-run`,
    itemId,
    contextFingerprint: null,
    commandVariant: arm,
    skillUsage: [],
    modelBreakdown,
  });
  const build = (rows: CronRunRow[], command?: "patch") => {
    const steps = command ? PATCH_REQUIRED_STEPS : REQUIRED_STEPS;
    return rows.map((r) => buildRunAdherence(steps, r, [], undefined, command));
  };
  const cost = (rep: ReturnType<typeof buildReport>, v: string | null) =>
    rep.byCommandVariant.find((s) => s.commandVariant === v)?.cost;

  it("reproduces dev-task cost 0.90 vs 1.16 per run, summing models", () => {
    const runs = build([
      rawRun("a", "default", [mb(0.5), mb(0.3)]),
      rawRun("b", "default", [mb(1.0)]),
      rawRun("c", "alternate", [mb(1.1)]),
      rawRun("d", "alternate", [mb(0.6), mb(0.62)]),
    ]);
    const rep = buildReport(REQUIRED_STEPS, runs);
    expect(cost(rep, "default")?.meanCostUsd).toBeCloseTo(0.9, 2);
    expect(cost(rep, "alternate")?.meanCostUsd).toBeCloseTo(1.16, 2);
    expect(cost(rep, "default")).toMatchObject({
      runsWithCost: 2,
      inputTokens: 300,
      outputTokens: 150,
      cacheReadTokens: 3000,
      cacheCreationTokens: 75,
    });
    expect(rep.overall.cost.runsWithCost).toBe(4);
  });

  it("skips runs without a breakdown and returns null mean when none", () => {
    const runs = build([
      rawRun("a", "default", [mb(2)]),
      rawRun("b", "default", undefined),
      rawRun("c", "alternate", []),
    ]);
    const rep = buildReport(REQUIRED_STEPS, runs);
    expect(cost(rep, "default")?.meanCostUsd).toBe(2);
    expect(cost(rep, "alternate")?.meanCostUsd).toBeNull();
    expect(cost(rep, "alternate")?.runsWithCost).toBe(0);
  });

  it("sums a stalled+resumed run's breakdown rows via mergeRunRows", () => {
    const merged = mergeRunRows([
      rawRun("a", "default", [mb(0.4)]),
      rawRun("a2", "default", [mb(0.5)], "a"),
    ]);
    expect(merged).toHaveLength(1);
    const [r] = build(merged);
    expect(r.usage?.costUsd).toBeCloseTo(0.9, 5);
  });

  it("drops mixed-arm tasks from arm cost but keeps them in overall", () => {
    const rows = [
      rawRun("a", "default", [mb(1)]),
      rawRun("m1", "default", [mb(5)], "m"),
      rawRun("m2", "alternate", [mb(7)], "m"),
    ];
    const rep = buildReport(
      REQUIRED_STEPS,
      build(rows),
      undefined,
      "dev-task",
      rows,
    );
    expect(cost(rep, "default")?.totalCostUsd).toBe(1);
    expect(cost(rep, "alternate")?.runsWithCost).toBe(0);
    expect(rep.overall.cost.totalCostUsd).toBe(13);
  });

  describe("patch guardrails", () => {
    const prEnr = (
      patchCycles: number,
      consecutiveCiFailureCount: number | null | undefined,
    ): RunEnrichment => ({
      task: { startedAt: null, pr: 1, prCreatedAt: null },
      checks: [],
      pr: {
        commitsCiFix: null,
        patchCycles,
        reviewCycles: 0,
        consecutiveCiFailureCount,
      },
    });
    const gr = (rep: ReturnType<typeof buildReport>, v: string | null) =>
      rep.byCommandVariant.find((s) => s.commandVariant === v)?.patchGuardrails;

    it("computes repeat-patch and CI-green rates per arm, mixed PRs apart", () => {
      const rows = [
        rawRun("p1", "default", [mb(0.5)], "o/r#1"),
        rawRun("p2", "default", [mb(0.7)], "o/r#2"),
        rawRun("p3", "default", [mb(0.6)], "o/r#3"),
        rawRun("p4", "alternate", [mb(0.4)], "o/r#4"),
        rawRun("p5a", "default", [mb(0.4)], "o/r#5"),
        rawRun("p5b", "alternate", [mb(0.4)], "o/r#5"),
      ];
      const e = new Map<string, RunEnrichment | undefined>([
        ["o/r#1", prEnr(1, 0)],
        ["o/r#2", prEnr(3, 2)],
        ["o/r#3", prEnr(0, 0)],
        ["o/r#4", prEnr(2, 0)],
        ["o/r#5", prEnr(9, 9)],
      ]);
      const rep = buildReport(
        PATCH_REQUIRED_STEPS,
        build(rows, "patch"),
        e,
        "patch",
        rows,
      );
      expect(gr(rep, "default")).toEqual({
        prs: 3,
        repeatPatchRate: 1 / 3,
        // patched PRs only: #1 green, #2 not (#3 never patched)
        ciGreenAfterPatchRate: 0.5,
        meanPatchCycles: 4 / 3,
      });
      expect(gr(rep, "alternate")).toEqual({
        prs: 1,
        repeatPatchRate: 1,
        ciGreenAfterPatchRate: 1,
        meanPatchCycles: 2,
      });
      expect(rep.counts.mixedPrs).toBe(1);
      expect(cost(rep, "default")?.meanCostUsd).toBeCloseTo(0.6, 5);
    });

    it("is absent for dev-task and null-valued without PR records", () => {
      const rows = [rawRun("a", "default", [mb(1)])];
      const dev = buildReport(REQUIRED_STEPS, build(rows));
      expect(dev.overall.patchGuardrails).toBeUndefined();
      expect(dev.counts.mixedPrs).toBeUndefined();
      const patch = buildReport(
        PATCH_REQUIRED_STEPS,
        build(rows, "patch"),
        undefined,
        "patch",
      );
      expect(patch.overall.patchGuardrails).toEqual({
        prs: 0,
        repeatPatchRate: null,
        ciGreenAfterPatchRate: null,
        meanPatchCycles: null,
      });
    });
  });
});

describe("effort metrics: turns, duration, context (PAE-3.1)", () => {
  const T0 = new Date("2026-01-10T00:00:00Z");
  const at = (min: number) => new Date(T0.getTime() + min * 60_000);
  const row = (
    id: string,
    arm: string | null,
    o: {
      itemId?: string | null;
      turns?: number | null;
      mins?: number | null;
      ctx?: number | null;
      start?: number;
    } = {},
  ): CronRunRow => ({
    id: `${id}-run`,
    itemId: o.itemId === undefined ? id : o.itemId,
    contextFingerprint: null,
    commandVariant: arm,
    skillUsage: [],
    startedAt: at(o.start ?? 0),
    completedAt:
      o.mins == null || o.mins === undefined
        ? null
        : at((o.start ?? 0) + o.mins),
    turns: o.turns ?? null,
    baselineContextTokens: o.ctx ?? null,
  });
  const report = (
    rawRows: CronRunRow[],
    command: "dev-task" | "patch" | "review" = "dev-task",
  ) => {
    const steps = {
      "dev-task": REQUIRED_STEPS,
      patch: PATCH_REQUIRED_STEPS,
      review: REVIEW_REQUIRED_STEPS,
    }[command];
    const runs = mergeRunRows(rawRows).map((r) =>
      buildRunAdherence(steps, r, [], undefined, command),
    );
    return buildReport(steps, runs, undefined, command, rawRows);
  };
  const arm = (rep: ReturnType<typeof buildReport>, v: string | null) =>
    rep.byCommandVariant.find((s) => s.commandVariant === v)?.effort;

  it("reports means with sample counts per arm", () => {
    const rep = report([
      row("a", "default", { turns: 10, mins: 10, ctx: 1000 }),
      row("b", "default", { turns: 20, mins: 30, ctx: 3000 }),
      row("c", "alternate", { turns: 6, mins: 6, ctx: 500 }),
    ]);
    expect(arm(rep, "default")).toEqual({
      turns: { n: 2, missing: 0, mean: 15 },
      durationMs: { n: 2, missing: 0, mean: 20 * 60_000 },
      contextTokens: { n: 2, missing: 0, mean: 2000 },
    });
    expect(arm(rep, "alternate")?.turns.mean).toBe(6);
    expect(rep.overall.effort.turns).toEqual({ n: 3, missing: 0, mean: 12 });
  });

  it("excludes runs lacking a value from that mean and counts them", () => {
    const rep = report([
      row("a", "default", { turns: 10, mins: 10, ctx: 1000 }),
      row("b", "default", { turns: null, mins: null, ctx: null }),
    ]);
    expect(arm(rep, "default")).toEqual({
      turns: { n: 1, missing: 1, mean: 10 },
      durationMs: { n: 1, missing: 1, mean: 10 * 60_000 },
      contextTokens: { n: 1, missing: 1, mean: 1000 },
    });
  });

  it("returns null means when no run has the value", () => {
    const rep = report([row("a", "default")]);
    expect(arm(rep, "default")?.contextTokens).toEqual({
      n: 0,
      missing: 1,
      mean: null,
    });
  });

  it("sums a stalled+resumed run's turns and duration; keeps the first baseline", () => {
    const rep = report([
      row("a", "default", { turns: 10, mins: 10, ctx: 1000, start: 0 }),
      {
        ...row("a2", "default", { turns: 5, mins: 4, ctx: null, start: 60 }),
        itemId: "a",
      },
    ]);
    const e = arm(rep, "default");
    expect(e?.turns).toEqual({ n: 1, missing: 0, mean: 15 });
    expect(e?.durationMs.mean).toBe(14 * 60_000);
    expect(e?.contextTokens).toEqual({ n: 1, missing: 0, mean: 1000 });
  });

  it("keeps the known side when only one merged row has a value", () => {
    const rep = report([
      row("a", "default", { turns: null, mins: null }),
      {
        ...row("a2", "default", { turns: 5, mins: 4, start: 60 }),
        itemId: "a",
      },
    ]);
    expect(arm(rep, "default")?.turns.mean).toBe(5);
    expect(arm(rep, "default")?.durationMs.mean).toBe(4 * 60_000);
  });

  it("drops mixed-arm tasks from arm series but keeps them in overall", () => {
    const rep = report([
      row("a", "default", { turns: 10 }),
      row("m1", "default", { turns: 100, itemId: "m" }),
      row("m2", "alternate", { turns: 200, itemId: "m", start: 5 }),
    ]);
    expect(arm(rep, "default")?.turns).toEqual({ n: 1, missing: 0, mean: 10 });
    expect(arm(rep, "alternate")?.turns.n).toBe(0);
    // m1+m2 merge into one run (100 + 200 turns): (10 + 300) / 2.
    expect(rep.overall.effort.turns.mean).toBe(155);
  });

  it.each(["patch", "review"] as const)("applies to %s", (command) => {
    const rep = report(
      [row("a", "default", { turns: 8, mins: 2, ctx: 700 })],
      command,
    );
    expect(arm(rep, "default")?.turns.mean).toBe(8);
    expect(rep.overall.effort.contextTokens.mean).toBe(700);
  });
});

describe("review adherence (DTA-10.2)", () => {
  const review = (
    usage: SkillUsageRow[],
    e?: RunEnrichment,
    configured?: string | null,
  ) =>
    buildRunAdherence(
      REVIEW_REQUIRED_STEPS,
      {
        id: "1",
        itemId: "o/r#1",
        contextFingerprint: null,
        commandVariant: null,
      },
      usage,
      e,
      "review",
      configured,
    );
  const status = (
    r: { steps: { stepNumber: string; status: string }[] },
    n: string,
  ) => r.steps.find((s) => s.stepNumber === n)?.status;
  const base = {
    task: { startedAt: null, pr: null, prCreatedAt: null },
    checks: [],
  };

  it("falls back to shipwright:code-reviewer when no reviewers are configured", () => {
    for (const cfg of [undefined, null, "", " , "]) {
      expect(
        status(
          review([agent("shipwright:code-reviewer")], undefined, cfg),
          "7",
        ),
      ).toBe("ran");
      // Another reviewer ran and nothing recorded the list of the time: the
      // run is not judged (adherence-reasons 3.5), not skipped.
      const other = review([agent("x:security-reviewer")], undefined, cfg);
      expect(status(other, "7")).toBe("unmeasured");
      expect(other.notJudged).toBe(true);
      expect(other.missingReviewerTypes).toBeUndefined();
      const none = review([{ kind: "skill", name: "x", invocations: 1 }]);
      expect(status(none, "7")).toBe("skipped");
      expect(none.missingReviewerTypes).toEqual(["shipwright:code-reviewer"]);
    }
    expect(
      status(
        review([{ kind: "skill", name: "shipwright:review", invocations: 1 }]),
        "7",
      ),
    ).toBe("skipped");
  });

  it("scores a single configured reviewer adherent when it dispatched", () => {
    const r = review(
      [agent("x:security-reviewer")],
      undefined,
      "x:security-reviewer@opus",
    );
    expect(status(r, "7")).toBe("ran");
    expect(r.missingReviewerTypes).toBeUndefined();
  });

  it("scores a miss naming the missing type when 1 of 2 configured reviewers dispatched", () => {
    const r = review([agent("a:one")], undefined, "a:one@sonnet, b:two");
    expect(status(r, "7")).toBe("skipped");
    expect(r.missingSteps).toContain("7");
    expect(r.missingReviewerTypes).toEqual(["b:two"]);
    const both = review(
      [agent("a:one"), agent("b:two")],
      undefined,
      "a:one,b:two",
    );
    expect(status(both, "7")).toBe("ran");
  });

  describe("Step 11b from a complete write in the run window", () => {
    const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 0, min));
    const complete = (min: number) => ({
      field: "reviewState",
      method: "complete",
      at: at(min).toISOString(),
      newValue: "posted",
    });
    const pass = (from: number, to: number | null) => ({
      ids: ["1"],
      startedAt: at(from),
      completedAt: to === null ? null : at(to),
    });
    const score = (
      passes: ReturnType<typeof pass>[],
      events: ReturnType<typeof complete>[],
      otherPasses: ReturnType<typeof pass>[] = [],
      pr?: RunEnrichment["pr"],
    ) =>
      status(
        buildRunAdherence(
          REVIEW_REQUIRED_STEPS,
          {
            id: "1",
            itemId: "o/r#1",
            contextFingerprint: null,
            commandVariant: null,
          },
          [agent("a")],
          pr ? { ...base, pr } : undefined,
          "review",
          undefined,
          { passes, events, otherPasses },
        ),
        "11b",
      );

    it("reads ran, also after a patch reset reviewState to pending", () => {
      expect(score([pass(0, 10)], [complete(5)])).toBe("ran");
      const reset = {
        commitsCiFix: null,
        reviewState: "pending",
        reviewedCommitSha: "abc",
        agentId: "a1",
      };
      expect(score([pass(0, 10)], [complete(5)], [], reset)).toBe("ran");
    });

    it("reads unmeasured, never skipped, with no complete write", () => {
      expect(score([pass(0, 10)], [])).toBe("unmeasured");
      // A posted record is no proof: the write may be another pass's.
      const posted = {
        commitsCiFix: null,
        reviewState: "approved",
        reviewedCommitSha: "abc",
        agentId: "a1",
      };
      expect(score([pass(0, 10)], [], [], posted)).toBe("unmeasured");
    });

    it("ignores a write outside the run window, with no grace", () => {
      expect(score([pass(10, 20)], [complete(9)])).toBe("unmeasured");
      expect(score([pass(10, 20)], [complete(21)])).toBe("unmeasured");
    });

    it("counts a write of any pass of the run", () => {
      expect(score([pass(0, 10), pass(30, 40)], [complete(35)])).toBe("ran");
      expect(score([pass(0, 10), pass(30, 40)], [complete(20)])).toBe(
        "unmeasured",
      );
    });

    it("gives a write inside another pass's window to neither", () => {
      expect(score([pass(0, 30)], [complete(15)], [pass(10, 20)])).toBe(
        "unmeasured",
      );
      expect(score([pass(0, 30)], [complete(25)], [pass(10, 20)])).toBe("ran");
    });

    it("reads unmeasured for a run with no end", () => {
      expect(score([pass(0, null)], [complete(5)])).toBe("unmeasured");
    });
  });

  it("leaves marker-only steps unmeasured", () => {
    const r = review([agent("a")]);
    for (const n of ["5", "6.1", "9.5", "10.5"]) {
      expect(status(r, n)).toBe("unmeasured");
    }
  });
});

describe("review guardrail metrics (DTA-10.3)", () => {
  const row = (id: string, cv: string, itemId: string): CronRunRow => ({
    id,
    itemId,
    contextFingerprint: null,
    commandVariant: cv,
    skillUsage: [agent("shipwright:code-reviewer")],
  });
  const prEnr = (reviewCycles: number, reviewState: string): RunEnrichment => ({
    task: { startedAt: null, pr: 1, prCreatedAt: null },
    checks: [],
    pr: { commitsCiFix: null, reviewCycles, reviewState },
  });
  const gr = (rep: ReturnType<typeof buildReport>, v: string) =>
    rep.byCommandVariant.find((s) => s.commandVariant === v)?.reviewGuardrails;
  const mk = (rows: CronRunRow[], e?: Map<string, RunEnrichment | undefined>) =>
    buildReport(
      REVIEW_REQUIRED_STEPS,
      mergeRunRows(rows).map((r) =>
        buildRunAdherence(
          REVIEW_REQUIRED_STEPS,
          r,
          r.skillUsage,
          e?.get(r.itemId ?? ""),
          "review",
        ),
      ),
      e,
      "review",
      rows,
    );

  it("computes repeat-review, clean-first-pass and mean cycles per arm; mixed PRs apart", () => {
    const rows = [
      row("a", "default", "o/r#1"),
      row("b", "default", "o/r#2"),
      row("c", "default", "o/r#3"),
      row("d", "alternate", "o/r#4"),
      row("e1", "default", "o/r#5"),
      row("e2", "alternate", "o/r#5"),
    ];
    const e = new Map<string, RunEnrichment | undefined>([
      ["o/r#1", prEnr(1, "approved")],
      ["o/r#2", prEnr(3, "approved")],
      ["o/r#3", prEnr(1, "posted")],
      ["o/r#4", prEnr(2, "posted")],
      ["o/r#5", prEnr(9, "approved")],
    ]);
    const rep = mk(rows, e);
    expect(gr(rep, "default")).toEqual({
      prs: 3,
      repeatReviewRate: 1 / 3,
      cleanFirstPassApproveRate: 1 / 3,
      meanReviewCycles: 5 / 3,
    });
    expect(gr(rep, "alternate")).toEqual({
      prs: 1,
      repeatReviewRate: 1,
      cleanFirstPassApproveRate: 0,
      meanReviewCycles: 2,
    });
    expect(rep.counts.mixedPrs).toBe(1);
  });

  it("skips unreviewed PRs, is null without records, and is absent for other commands", () => {
    const rows = [row("a", "default", "o/r#1")];
    const unreviewed = mk(rows, new Map([["o/r#1", prEnr(0, "pending")]]));
    expect(gr(unreviewed, "default")).toEqual({
      prs: 0,
      repeatReviewRate: null,
      cleanFirstPassApproveRate: null,
      meanReviewCycles: null,
    });
    expect(mk(rows).overall.reviewGuardrails?.prs).toBe(0);
    const dev = buildReport(REQUIRED_STEPS, []);
    expect(dev.overall.reviewGuardrails).toBeUndefined();
    expect(dev.counts.mixedPrs).toBeUndefined();
  });
});

describe("gate outcomes (review-dispatch-gate-3.5)", () => {
  const g = (
    outcome: GateOutcomeValue,
    over: Partial<GateRunInput> = {},
  ): GateRunInput => ({
    agentId: "a1",
    phase: "review",
    outcome,
    verifierRan: false,
    reviewerDispatches: 1,
    ...over,
  });

  describe("aggregateGate", () => {
    it("counts outcomes and computes miss rate = miss/(pass+miss)", () => {
      const r = aggregateGate([
        g("pass"),
        g("pass"),
        g("pass"),
        g("miss"),
        g("exempt"),
        g("unrecorded"),
      ]);
      expect(r.counts).toEqual({
        pass: 3,
        miss: 1,
        exempt: 1,
        unrecorded: 1,
      });
      expect(r.missRate).toBeCloseTo(0.25);
    });

    it("miss rate is null with no pass/miss denominator", () => {
      const r = aggregateGate([g("exempt"), g("unrecorded")]);
      expect(r.missRate).toBeNull();
      expect(aggregateGate([]).missRate).toBeNull();
    });

    it("groups by phase and by agent", () => {
      const r = aggregateGate([
        g("miss", { agentId: "a1", phase: "review" }),
        g("pass", { agentId: "a1", phase: "review" }),
        g("pass", { agentId: "a2", phase: "dev-task" }),
        g("unrecorded", { agentId: null, phase: "dev-task" }),
      ]);
      const phase = (p: string) => r.byPhase.find((x) => x.phase === p);
      expect(phase("review")?.missRate).toBeCloseTo(0.5);
      expect(phase("dev-task")?.counts.unrecorded).toBe(1);
      const agent = (a: string | null) =>
        r.byAgent.find((x) => x.agentId === a);
      expect(agent("a1")?.counts).toEqual({
        pass: 1,
        miss: 1,
        exempt: 0,
        unrecorded: 0,
      });
      expect(agent("a2")?.missRate).toBe(0);
      expect(agent(null)?.missRate).toBeNull();
    });

    it("reports verifier and multi-reviewer separately without changing pass/miss", () => {
      const base = [g("pass"), g("miss"), g("pass")];
      const withVerifier = [
        g("pass", { verifierRan: true, reviewerDispatches: 3 }),
        g("miss", { verifierRan: true, reviewerDispatches: 2 }),
        g("pass"),
      ];
      const a = aggregateGate(base);
      const b = aggregateGate(withVerifier);
      expect(b.counts).toEqual(a.counts);
      expect(b.missRate).toBe(a.missRate);
      expect(b.verifier).toEqual({
        ran: 2,
        notRan: 1,
        multiReviewerRuns: 2,
      });
      expect(a.verifier).toEqual({ ran: 0, notRan: 3, multiReviewerRuns: 0 });
    });
  });

  describe("latestGateOutcome", () => {
    const ev = (newValue: string | null, over = {}) => ({
      field: "gate",
      method: "recordGate",
      newValue,
      ...over,
    });
    it("is unrecorded when there is no gate event", () => {
      expect(latestGateOutcome([])).toEqual({ outcome: "unrecorded" });
      expect(
        latestGateOutcome([
          { field: "status", method: "claim", newValue: "x" },
        ]),
      ).toEqual({ outcome: "unrecorded" });
      expect(latestGateOutcome(undefined)).toEqual({ outcome: "unrecorded" });
    });
    it("takes the latest gate event (events are oldest first)", () => {
      const r = latestGateOutcome([
        ev(
          JSON.stringify({ phase: "review", outcome: "miss", missing: ["x"] }),
        ),
        ev(JSON.stringify({ phase: "review", outcome: "pass", missing: [] })),
      ]);
      expect(r).toEqual({ outcome: "pass", phase: "review" });
    });
    it("treats malformed or unknown payloads as unrecorded", () => {
      expect(latestGateOutcome([ev("not json")])).toEqual({
        outcome: "unrecorded",
      });
      expect(
        latestGateOutcome([ev(JSON.stringify({ outcome: "weird" }))]),
      ).toEqual({ outcome: "unrecorded" });
    });
  });

  describe("matchGateEvent", () => {
    const T = Date.parse("2026-12-01T00:00:00Z");
    const min = (m: number) => new Date(T + m * 60_000);
    const run = { ids: ["r1"], startedAt: min(0), completedAt: min(5) };
    const ev = (outcome: string, atMin: number, runId?: string) => ({
      field: "gate",
      method: "recordGate",
      at: min(atMin).toISOString(),
      newValue: JSON.stringify({
        outcome,
        reason: outcome,
        ...(runId ? { runId } : {}),
      }),
    });
    const r1 = ev("exempt", 2, "r1");
    const other = ev("miss", 3, "other");
    const noId = ev("pass", 4);

    it("prefers the event whose runId matches over other runIds and time", () => {
      expect(matchGateEvent([r1, other, noId], run)).toEqual({
        outcome: "exempt",
        reason: "exempt",
        by: "runId",
      });
    });
    it("falls back to the runId-less event by time; a foreign runId never matches", () => {
      expect(matchGateEvent([noId, other], run)).toEqual({
        outcome: "pass",
        reason: "pass",
        by: "time",
      });
      expect(matchGateEvent([other], run)).toBeNull();
    });
    it("ignores runId-less events before the run started or past the grace window", () => {
      expect(matchGateEvent([ev("pass", -1)], run)).toBeNull();
      expect(matchGateEvent([ev("pass", 16)], run)).toBeNull();
      expect(matchGateEvent([ev("pass", 15)], run)?.by).toBe("time");
    });
  });

  describe("verifier / reviewer helpers", () => {
    it("verifier ran only with invocations > 0 on the agent row", () => {
      expect(findingVerifierRan([agent("shipwright:finding-verifier")])).toBe(
        true,
      );
      expect(
        findingVerifierRan([agent("shipwright:finding-verifier", 0)]),
      ).toBe(false);
      expect(
        findingVerifierRan([
          {
            kind: "skill",
            name: "shipwright:finding-verifier",
            invocations: 1,
          },
        ]),
      ).toBe(false);
    });
    it("counts reviewer dispatches across agent rows", () => {
      expect(
        reviewerDispatchCount([
          agent("shipwright:code-reviewer", 2),
          agent("shipwright:finding-verifier"),
          agent("shipwright:researcher"),
        ]),
      ).toBe(2);
    });
  });

  describe("AdherenceService skipped-step reason counts", () => {
    const rows = ["T-1", "T-2"].map((itemId, i) => ({
      id: `r${i}`,
      itemId,
      agentId: "a1",
      contextFingerprint: null,
      commandVariant: null,
      skillUsage: [],
    }));
    const prisma = { agentCronRun: { findMany: async () => rows } } as never;
    const stated = JSON.stringify({
      phase: "dev-task",
      outcome: "miss",
      missing: [],
      mode: "report",
      runId: "r0",
      statedReasons: [{ step: "5", reason: "docs only" }],
    });

    it("splits each step's skipped count; with + without equals skipped", async () => {
      const svc = new AdherenceService(prisma, REQUIRED_STEPS, {
        getTaskEvents: async (id: string) =>
          id === "T-1"
            ? [{ field: "gate", method: "recordGate", newValue: stated }]
            : [],
      } as never);
      const report = await svc.report(
        undefined,
        undefined,
        undefined,
        undefined,
        { scope: ALL_ACCOUNTS },
      );
      const dispatched = report.overall.steps.find((x) => x.stepNumber === "5");
      expect(dispatched?.skippedWithReason).toBe(1);
      expect(dispatched?.skippedNoReason).toBe(1);
      expect(dispatched?.skippedWithReasonBySource).toEqual({
        "self-reported": 1,
      });
      for (const st of report.overall.steps) {
        expect(st.skippedWithReason + st.skippedNoReason).toBe(st.skipped);
      }
    });

    const prRows = (itemIds: string[]) =>
      ({
        agentCronRun: {
          findMany: async () =>
            itemIds.map((itemId, i) => ({
              id: `r${i}`,
              itemId,
              agentId: "a1",
              contextFingerprint: null,
              commandVariant: null,
              skillUsage: [],
            })),
        },
      }) as never;
    const gateWithReasons = (step: string) => ({
      field: "gate",
      method: "recordGate",
      newValue: JSON.stringify({
        phase: "review",
        outcome: "miss",
        missing: ["shipwright:code-reviewer"],
        mode: "report",
        runId: "r0",
        statedReasons: [{ step, reason: "not needed" }],
      }),
    });
    const stepOf = (
      report: Awaited<ReturnType<AdherenceService["report"]>>,
      n: string,
    ) => report.overall.steps.find((x) => x.stepNumber === n);
    /** One patch run on o/r#5, and a commit it pushed in its window. */
    const patchRows = {
      agentCronRun: {
        findMany: async () => [
          {
            id: "r0",
            itemId: "o/r#5",
            agentId: "a1",
            contextFingerprint: null,
            commandVariant: null,
            skillUsage: [],
            startedAt: new Date("2026-01-01T00:00:00.000Z"),
            completedAt: new Date("2026-01-01T00:10:00.000Z"),
          },
        ],
      },
    } as never;
    const pushedRunFacts = {
      repo: "o/r",
      prNumber: 5,
      lifecycleEvents: [
        {
          method: "patch",
          at: "2026-01-01T00:05:00.000Z",
          commitChanged: true,
          ciFailureChanged: false,
        },
      ],
    };

    it("bulk: counts a PR gate event's stated reason; a run with none reads no-reason", async () => {
      const svc = new AdherenceService(
        prRows(["o/r#5", "o/r#6"]),
        REVIEW_REQUIRED_STEPS,
        {
          getAdherenceFacts: async () => ({
            tasks: [],
            prs: [
              { repo: "o/r", prNumber: 5 },
              { repo: "o/r", prNumber: 6 },
            ],
            checks: [],
            gateEvents: [{ ...gateWithReasons("7"), repo: "o/r", prNumber: 5 }],
          }),
        } as never,
      );
      const report = await svc.report(
        undefined,
        undefined,
        undefined,
        "review",
        { scope: ALL_ACCOUNTS, bulk: true },
      );
      const step = stepOf(report, "7");
      expect(step?.skipped).toBe(2);
      expect(step?.skippedWithReason).toBe(1);
      expect(step?.skippedNoReason).toBe(1);
      expect(step?.skippedWithReasonBySource).toEqual({ "self-reported": 1 });
    });

    it("review: a PR gate event's stated reason is counted self-reported", async () => {
      const svc = new AdherenceService(
        prRows(["o/r#5"]),
        REVIEW_REQUIRED_STEPS,
        {
          getPrByNumber: async () => ({ id: "pr-id-5" }),
          getPrEvents: async (id: string) =>
            id === "pr-id-5" ? [gateWithReasons("7")] : [],
        } as never,
      );
      const report = await svc.report(
        undefined,
        undefined,
        undefined,
        "review",
        { scope: ALL_ACCOUNTS },
      );
      const step = stepOf(report, "7");
      expect(step?.skippedWithReason).toBe(1);
      expect(step?.skippedNoReason).toBe(0);
      expect(step?.skippedWithReasonBySource).toEqual({ "self-reported": 1 });
    });

    it("patch: the closing event's stated reason is counted self-reported", async () => {
      const closing = {
        field: "closingMessage",
        method: "recordClosingMessage",
        newValue: JSON.stringify({
          runId: "r0",
          message: "done",
          statedReasons: [{ step: "5b", reason: "no findings" }],
          stepsRan: [{ step: "5a.7", result: "done" }],
        }),
      };
      const svc = new AdherenceService(patchRows, PATCH_REQUIRED_STEPS, {
        getPrByNumber: async () => ({ id: "pr-id-5" }),
        getPrEvents: async (id: string) => (id === "pr-id-5" ? [closing] : []),
        getAdherenceFacts: async () => ({ prRunFacts: [pushedRunFacts] }),
      } as never);
      const report = await svc.report(
        undefined,
        undefined,
        undefined,
        "patch",
        { scope: ALL_ACCOUNTS },
      );
      const step = stepOf(report, "5b");
      expect(step?.skippedWithReason).toBe(1);
      expect(step?.skippedNoReason).toBe(0);
      expect(step?.skippedWithReasonBySource).toEqual({ "self-reported": 1 });
    });

    it("bulk patch: counts a closing event's stated reason as self-reported", async () => {
      const svc = new AdherenceService(patchRows, PATCH_REQUIRED_STEPS, {
        getAdherenceFacts: async () => ({
          tasks: [],
          prs: [{ repo: "o/r", prNumber: 5 }],
          checks: [],
          gateEvents: [],
          prRunFacts: [pushedRunFacts],
          // No message text on the bulk read.
          prClosingEvents: [
            {
              repo: "o/r",
              prNumber: 5,
              runId: "r0",
              statedReasons: [{ step: "5b", reason: "no findings" }],
              stepsRan: [{ step: "5a.7", result: "done" }],
            },
          ],
        }),
      } as never);
      const report = await svc.report(
        undefined,
        undefined,
        undefined,
        "patch",
        { scope: ALL_ACCOUNTS, bulk: true },
      );
      const step = stepOf(report, "5b");
      expect(step?.skipped).toBe(1);
      expect(step?.skippedWithReason).toBe(1);
      expect(step?.skippedNoReason).toBe(0);
      expect(step?.skippedWithReasonBySource).toEqual({ "self-reported": 1 });
    });

    const devTask = (fields: object) => ({
      repo: "o/r",
      startedAt: "2026-10-01T00:00:00Z",
      pr: 7,
      prCreatedAt: null,
      mergedAt: null,
      deployedAt: null,
      ciFixAttempts: 0,
      ...fields,
    });
    const devRows = (itemIds: string[]) =>
      ({
        agentCronRun: {
          findMany: async () =>
            itemIds.map((itemId, i) => ({
              id: `r${i}`,
              itemId,
              agentId: "a1",
              contextFingerprint: null,
              commandVariant: null,
              skillUsage: [],
            })),
        },
      }) as never;

    it("counts a blocked task's reason as task-blocked", async () => {
      const svc = new AdherenceService(devRows(["T-1"]), REQUIRED_STEPS, {
        getTask: async () => devTask({ blockedReason: "waiting on infra" }),
      } as never);
      const report = await svc.report(
        undefined,
        undefined,
        undefined,
        undefined,
        { scope: ALL_ACCOUNTS },
      );
      const step = stepOf(report, "5");
      expect(step?.skipped).toBe(1);
      expect(step?.skippedWithReason).toBe(1);
      expect(step?.skippedNoReason).toBe(0);
      expect(step?.skippedWithReasonBySource).toEqual({ "task-blocked": 1 });
    });

    it("counts a skipped verification check's category on step 8 as verification-check", async () => {
      const svc = new AdherenceService(devRows(["T-1"]), REQUIRED_STEPS, {
        getTask: async () => devTask({}),
        getVerificationChecks: async () => [
          { status: "skipped", reasonCategory: "sandbox_limit" },
        ],
      } as never);
      const report = await svc.report(
        undefined,
        undefined,
        undefined,
        undefined,
        { scope: ALL_ACCOUNTS },
      );
      const step = stepOf(report, "8");
      expect(step?.skipped).toBe(1);
      expect(step?.skippedWithReason).toBe(1);
      expect(step?.skippedWithReasonBySource).toEqual({
        "verification-check": 1,
      });
      expect(step?.skippedNoReason).toBe(0);
    });

    it("counts the task's docsSkipReason on step 8.5 as docs-skip, also for an item's merged runs", async () => {
      for (const itemIds of [["T-1"], ["T-1", "T-1"]]) {
        const svc = new AdherenceService(devRows(itemIds), REQUIRED_STEPS, {
          getTask: async () => devTask({ docsSkipReason: "no docs touched" }),
        } as never);
        const report = await svc.report(
          undefined,
          undefined,
          undefined,
          undefined,
          { scope: ALL_ACCOUNTS },
        );
        const step = stepOf(report, "8.5");
        expect(step?.skipped).toBe(1);
        expect(step?.skippedWithReasonBySource).toEqual({ "docs-skip": 1 });
        expect(step?.skippedNoReason).toBe(0);
        // Task-level, so it never names another skipped step.
        expect(stepOf(report, "5")?.skippedWithReasonBySource).toEqual({});
      }
    });
  });

  describe("AdherenceService gate section", () => {
    const rows = ["T-1", "T-2", "T-3", "T-4"].map((itemId, i) => ({
      id: `r${i}`,
      itemId,
      agentId: i < 2 ? "a1" : "a2",
      contextFingerprint: null,
      commandVariant: null,
      skillUsage:
        itemId === "T-1"
          ? [
              agent("shipwright:code-reviewer", 2),
              agent("shipwright:finding-verifier"),
            ]
          : [],
    }));
    const prisma = { agentCronRun: { findMany: async () => rows } } as never;
    const gateEv = (outcome: string, phase = "dev-task") => [
      {
        field: "gate",
        method: "recordGate",
        newValue: JSON.stringify({
          phase,
          outcome,
          missing: outcome === "miss" ? ["x"] : [],
          mode: "report",
        }),
      },
    ];

    it("aggregates recorded events; failures and absent events are unrecorded", async () => {
      const calls: string[] = [];
      const svc = new AdherenceService(prisma, REQUIRED_STEPS, {
        getTaskEvents: async (id: string) => {
          calls.push(id);
          if (id === "T-1") return gateEv("pass");
          if (id === "T-2") return gateEv("miss");
          if (id === "T-3") throw new Error("boom");
          return [];
        },
      });
      const report = await svc.report(
        undefined,
        undefined,
        undefined,
        undefined,
        { scope: ALL_ACCOUNTS },
      );
      expect(report.gate?.counts).toEqual({
        pass: 1,
        miss: 1,
        exempt: 0,
        unrecorded: 2,
      });
      expect(report.gate?.missRate).toBeCloseTo(0.5);
      expect(
        report.gate?.byAgent.find((a) => a.agentId === "a2")?.counts,
      ).toEqual({ pass: 0, miss: 0, exempt: 0, unrecorded: 2 });
      expect(report.gate?.verifier.ran).toBe(1);
      expect(report.gate?.verifier.multiReviewerRuns).toBe(1);
      expect(calls.sort()).toEqual(["T-1", "T-2", "T-3", "T-4"]);
    });

    it("without gate fetchers every run is unrecorded, never pass", async () => {
      const report = await new AdherenceService(prisma).report(
        undefined,
        undefined,
        undefined,
        undefined,
        { scope: ALL_ACCOUNTS },
      );
      expect(report.gate?.counts).toEqual({
        pass: 0,
        miss: 0,
        exempt: 0,
        unrecorded: 4,
      });
    });

    it("patch reports carry no gate section", async () => {
      const report = await new AdherenceService(prisma).report(
        undefined,
        undefined,
        undefined,
        "patch",
        { scope: ALL_ACCOUNTS },
      );
      expect(report.gate).toBeUndefined();
    });

    it("review resolves the PR record id and reads PR events", async () => {
      const svc = new AdherenceService(
        {
          agentCronRun: {
            findMany: async () => [
              { ...rows[0], itemId: "o/r#5", agentId: "a1" },
            ],
          },
        } as never,
        REQUIRED_STEPS,
        {
          getPrByNumber: async () => ({ id: "pr-id-5" }) as never,
          getPrEvents: async (id: string) =>
            id === "pr-id-5" ? gateEv("miss", "review") : [],
        },
      );
      const report = await svc.report(
        undefined,
        undefined,
        undefined,
        "review",
        { scope: ALL_ACCOUNTS },
      );
      expect(report.gate?.counts.miss).toBe(1);
      expect(report.gate?.byPhase[0].phase).toBe("review");
    });
  });
});

describe("command adherence — proofKind schema", () => {
  const KINDS = [
    "dispatch",
    "apiCall",
    "taskStoreState",
    "selfReported",
    "unmeasured",
  ];
  const tables = {
    "dev-task": REQUIRED_STEPS,
    patch: PATCH_REQUIRED_STEPS,
    review: REVIEW_REQUIRED_STEPS,
  };

  for (const [name, steps] of Object.entries(tables)) {
    it(`${name}.json: every step has a valid proofKind consistent with measurable/proofOfRunning`, () => {
      for (const s of steps) {
        expect(KINDS).toContain(s.proofKind);
        if (!s.measurable) expect(s.proofKind).toBe("unmeasured");
        if (s.measurable) expect(s.proofKind).not.toBe("unmeasured");
        expect(s.proofOfRunning.startsWith("agent dispatch")).toBe(
          s.proofKind === "dispatch",
        );
      }
    });
  }

  it("review 9.5 is selfReported and 10.4 is taskStoreState, both measurable", () => {
    const by = (n: string) =>
      REVIEW_REQUIRED_STEPS.find((s) => s.stepNumber === n);
    expect(by("9.5")?.proofKind).toBe("selfReported");
    expect(by("9.5")?.measurable).toBe(true);
    expect(by("10.4")?.proofKind).toBe("taskStoreState");
    expect(by("10.4")?.measurable).toBe(true);
  });

  it("dev-task task-store steps are taskStoreState", () => {
    for (const n of ["6", "8", "9", "9b", "10"]) {
      expect(REQUIRED_STEPS.find((s) => s.stepNumber === n)?.proofKind).toBe(
        "taskStoreState",
      );
    }
  });

  it("accepts a non-dispatch step (taskStoreState) with no merge/plan/command file", () => {
    const step: RequiredStep = {
      stepNumber: "1",
      title: "Mark Merged",
      mandatory: true,
      proofOfRunning: "task-store: task.status merged",
      measurable: true,
      proofKind: "taskStoreState",
    };
    expect(step.proofKind).toBe("taskStoreState");
    expect(Object.keys(tables)).toEqual(["dev-task", "patch", "review"]);
  });
});

describe("review adherence: stored proof (one-shot-evidence 5.1)", () => {
  const review = (stored?: Parameters<typeof buildRunAdherence>[7]) =>
    buildRunAdherence(
      REVIEW_REQUIRED_STEPS,
      {
        id: "1",
        itemId: "o/r#1",
        contextFingerprint: null,
        commandVariant: null,
      },
      [agent("shipwright:code-reviewer")],
      undefined,
      "review",
      undefined,
      undefined,
      stored,
    );
  const status = (r: ReturnType<typeof review>, n: string) =>
    r.steps.find((s) => s.stepNumber === n)?.status;

  it("10.4 reads ran when any pass stored a scan status", () => {
    expect(
      status(review({ privateScanStatuses: [null, "clean"] }), "10.4"),
    ).toBe("ran");
    expect(status(review({ privateScanStatuses: ["skipped"] }), "10.4")).toBe(
      "ran",
    );
  });

  const scan = (r: ReturnType<typeof review>) =>
    r.steps.find((s) => s.stepNumber === "10.4");

  it("10.4 reads unmeasured with a reason, never skipped, with no stored status", () => {
    for (const stored of [
      undefined,
      {},
      { privateScanStatuses: [] },
      { privateScanStatuses: [null, ""] },
      { privateScanStatuses: ["not_recorded"] },
      { privateScanStatuses: ["not_recorded", "clean"] },
      { privateScanStatuses: ["clean", "not_recorded"] },
    ]) {
      const r = review(stored);
      expect(scan(r)).toEqual({
        stepNumber: "10.4",
        status: "unmeasured",
        reason: "no scan status stored",
      });
      expect(r.missingSteps).not.toContain("10.4");
    }
  });

  it("10.4 that ran carries no reason; blank passes are not not_recorded", () => {
    const r = review({ privateScanStatuses: [null, "", "clean"] });
    expect(scan(r)).toEqual({ stepNumber: "10.4", status: "ran" });
  });

  it("9.5 reads ran for a [step-ran:9.5] line, unmeasured without one", () => {
    const ran = review({
      stepsRan: [{ step: "9.5", result: "no unaddressed findings" }],
    });
    expect(status(ran, "9.5")).toBe("ran");
    expect(ran.adherent).toBe(true);
    const none = review({ stepsRan: [{ step: "10.5", result: "ok" }] });
    expect(status(none, "9.5")).toBe("unmeasured");
    expect(none.missingSteps).not.toContain("9.5");
    expect(status(review(), "9.5")).toBe("unmeasured");
  });

  it("11a reads ran for a [step-ran:11a] line; a run without it is unmeasured, never a block", () => {
    const ran = review({
      stepsRan: [
        {
          step: "11a",
          result: "Review pass recorded for PR record p1 (HTTP 201)",
        },
      ],
    });
    expect(status(ran, "11a")).toBe("ran");
    const none = review({ stepsRan: [{ step: "10.5", result: "ok" }] });
    expect(status(none, "11a")).toBe("unmeasured");
    expect(none.missingSteps).not.toContain("11a");
    expect(none.adherent).toBe(ran.adherent);
  });

  it("a step-ran line for a step that is not selfReported changes nothing", () => {
    const r = review({ stepsRan: [{ step: "11b", result: "done" }] });
    expect(status(r, "11b")).toBe("unmeasured");
    expect(status(r, "10.5")).toBe("unmeasured");
  });
});

describe("review report: 11b and 10.4 from stored PR data", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 0, min));
  const cronRows = {
    agentCronRun: {
      findMany: async ({ where }: { where: { skipped: boolean } }) =>
        where.skipped
          ? []
          : [
              {
                id: "r1",
                itemId: "o/r#5",
                agentId: "a1",
                contextFingerprint: null,
                commandVariant: null,
                startedAt: at(0),
                completedAt: at(10),
                skillUsage: [agent("shipwright:code-reviewer")],
              },
            ],
    },
  } as never;
  /** The record as a later patch left it. */
  const record = {
    id: "pr-5",
    commitsCiFix: null,
    reviewState: "pending",
    reviewedCommitSha: "abc",
    agentId: "a1",
  };
  const write = (method: string, min: number) => ({
    method,
    at: at(min).toISOString(),
    claimPhase: null,
    commitChanged: false,
    ciFailureChanged: false,
  });
  const service = (
    completes: number[],
    statuses: (string | null)[],
    otherWrites: ReturnType<typeof write>[] = [],
  ) => {
    const writes = [
      ...completes.map((m) => write("complete", m)),
      ...otherWrites,
      write("patch", 30),
    ];
    return new AdherenceService(cronRows, REVIEW_REQUIRED_STEPS, {
      getPrByNumber: async () => record,
      getPrEvents: async () =>
        writes.map((w) => ({
          field: w.method === "recordGate" ? "gate" : "reviewState",
          method: w.method,
          at: w.at,
          newValue: null,
        })),
      getReviewPasses: async () =>
        statuses.map((privateScanStatus) => ({
          privateScanStatus,
          outcomes: [],
          findings: [],
        })) as never,
      getAdherenceFacts: async () => ({
        tasks: [],
        prs: [{ ...record, repo: "o/r", prNumber: 5 }],
        checks: [],
        prRunFacts: [
          {
            repo: "o/r",
            prNumber: 5,
            lifecycleEvents: writes as never,
            privateScanStatuses: statuses.filter((v): v is string => !!v),
          },
        ],
      }),
    });
  };
  const read = async (svc: AdherenceService, bulk: boolean) => {
    const report = await svc.report(undefined, undefined, undefined, "review", {
      scope: ALL_ACCOUNTS,
      bulk,
      allItemRuns: true,
    });
    const of = (steps: { stepNumber: string; status: string }[] = []) =>
      Object.fromEntries(steps.map((s) => [s.stepNumber, s.status]));
    return {
      run: of(report.runs[0]?.steps),
      item: of(report.itemRuns?.[0]?.steps),
    };
  };

  for (const bulk of [false, true]) {
    const mode = bulk ? "bulk" : "per-run";
    it(`${mode}: ran after a reset to pending, with a stored scan status`, async () => {
      const got = await read(service([5], ["clean"]), bulk);
      for (const steps of [got.run, got.item]) {
        expect(steps["11b"]).toBe("ran");
        expect(steps["10.4"]).toBe("ran");
      }
    });

    it(`${mode}: unmeasured with no complete write and no scan status`, async () => {
      const got = await read(service([], [null]), bulk);
      for (const steps of [got.run, got.item]) {
        expect(steps["11b"]).toBe("unmeasured");
        expect(steps["10.4"]).toBe("unmeasured");
      }
    });

    it(`${mode}: 11b unmeasured when the run wrote only other events`, async () => {
      // Both inside the 0-10 run, so only the method rules them out.
      const others = [write("claim", 2), write("recordGate", 9)];
      const got = await read(service([], [null], others), bulk);
      for (const steps of [got.run, got.item]) {
        expect(steps["11b"]).toBe("unmeasured");
      }
    });
  }

  it("bulk: facts without run facts read both unmeasured", async () => {
    const svc = new AdherenceService(cronRows, REVIEW_REQUIRED_STEPS, {
      getAdherenceFacts: async () => ({
        tasks: [],
        prs: [{ ...record, repo: "o/r", prNumber: 5 }],
        checks: [],
      }),
    });
    const got = await read(svc, true);
    expect(got.run["11b"]).toBe("unmeasured");
    expect(got.run["10.4"]).toBe("unmeasured");
  });
});
