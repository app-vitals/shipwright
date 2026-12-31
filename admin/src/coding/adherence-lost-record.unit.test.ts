/**
 * admin/src/coding/adherence-lost-record.unit.test.ts
 * Scoring rule for runs whose record was lost (a row with completedAt null
 * and no skill usage): their dispatch-proven steps read "unmeasured", never
 * "skipped", and a run held only by that is counted as not judged. The same
 * holds for a cut-off run (partial record: dispatches but no completion) while
 * it is the latest run of its item.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS } from "./account-scope.ts";
import {
  type AdherenceCommand,
  type AdherenceFetchers,
  AdherenceService,
  buildAdherenceSummary,
  buildReport,
  buildRunAdherence,
  type CronRunRow,
  mergeRunRows,
  PATCH_REQUIRED_STEPS,
  REQUIRED_STEPS,
  REVIEW_REQUIRED_STEPS,
  type RunEnrichment,
  type SkillUsageRow,
} from "./adherence.ts";

const agent = (name: string, invocations = 1): SkillUsageRow => ({
  kind: "agent",
  name,
  invocations,
});

const T = new Date("2026-01-01T00:00:00Z");

const lost = (id: string, itemId: string): CronRunRow => ({
  id,
  itemId,
  contextFingerprint: null,
  commandVariant: null,
  skillUsage: [],
  startedAt: T,
  completedAt: null,
});

const done = (
  id: string,
  itemId: string,
  skillUsage: SkillUsageRow[],
): CronRunRow => ({
  id,
  itemId,
  contextFingerprint: null,
  commandVariant: null,
  skillUsage,
  startedAt: T,
  completedAt: new Date(T.getTime() + 60_000),
});

const score = (
  rows: CronRunRow[],
  command: "dev-task" | "review" | "patch" = "dev-task",
  enrichment?: RunEnrichment,
) => {
  const steps =
    command === "review"
      ? REVIEW_REQUIRED_STEPS
      : command === "patch"
        ? PATCH_REQUIRED_STEPS
        : REQUIRED_STEPS;
  const merged = mergeRunRows(rows);
  return merged.map((m) =>
    buildRunAdherence(steps, m, m.skillUsage, enrichment, command),
  );
};
const status = (
  r: { steps: { stepNumber: string; status: string }[] },
  n: string,
) => r.steps.find((s) => s.stepNumber === n)?.status;

const IMPLEMENTER = agent("general-purpose", 2);

describe("lost run record scoring", () => {
  it("dev-task: lost row + completed row without step 5 reads 5 unmeasured, run not judged", () => {
    const [r] = score([lost("a", "T-1"), done("b", "T-1", [])]);
    expect(status(r, "5")).toBe("unmeasured");
    expect(status(r, "6.5")).toBe("unmeasured");
    expect(r.adherent).toBe(false);
    expect(r.notJudged).toBe(true);
    expect(r.missingSteps).toEqual([]);
  });

  it("dev-task: a step dispatched in the surviving row still reads ran", () => {
    const [r] = score([lost("a", "T-1"), done("b", "T-1", [IMPLEMENTER])]);
    expect(status(r, "5")).toBe("ran");
    expect(status(r, "6.5")).toBe("ran");
    expect(r.adherent).toBe(true);
    expect(r.notJudged).toBeUndefined();
  });

  it("dev-task: all rows complete and no step 5 dispatch still reads skipped", () => {
    const [r] = score([done("a", "T-1", []), done("b", "T-1", [])]);
    expect(status(r, "5")).toBe("skipped");
    expect(r.adherent).toBe(false);
    expect(r.notJudged).toBeUndefined();
    expect(r.missingSteps).toContain("5");
  });

  it("dev-task: a really skipped task-store step keeps the run non-adherent", () => {
    const enrichment: RunEnrichment = {
      task: { startedAt: null, pr: null, prCreatedAt: null },
      checks: [{ status: "skipped" }],
      pr: null,
    };
    const [r] = score(
      [lost("a", "T-1"), done("b", "T-1", [])],
      "dev-task",
      enrichment,
    );
    expect(status(r, "5")).toBe("unmeasured");
    expect(status(r, "8")).toBe("skipped");
    expect(r.adherent).toBe(false);
    expect(r.notJudged).toBeUndefined();
    expect(r.missingSteps).toEqual(["8"]);
  });

  it("an in-progress run (no usage yet) is not counted as skipping steps", () => {
    const [r] = score([lost("a", "T-1")]);
    expect(status(r, "5")).toBe("unmeasured");
    expect(r.notJudged).toBe(true);
  });

  it("a row with no completedAt key (not a Prisma null) is not lost", () => {
    const row: CronRunRow = { ...lost("a", "T-1"), completedAt: undefined };
    const [r] = score([row]);
    expect(status(r, "5")).toBe("skipped");
  });

  it("review: lost pass is ignored when a completed pass exists", () => {
    const [ran] = score(
      [
        lost("a", "o/r#1"),
        done("b", "o/r#1", [agent("shipwright:code-reviewer")]),
      ],
      "review",
    );
    expect(status(ran, "7")).toBe("ran");
    const [missed] = score(
      [lost("a", "o/r#1"), done("b", "o/r#1", [])],
      "review",
    );
    // The completed pass really did not dispatch the reviewer.
    expect(status(missed, "7")).toBe("skipped");
    expect(missed.notJudged).toBeUndefined();
  });

  it("review and patch: an item with only lost passes is not judged", () => {
    const [rv] = score([lost("a", "o/r#1"), lost("b", "o/r#1")], "review");
    expect(status(rv, "7")).toBe("unmeasured");
    expect(rv.notJudged).toBe(true);
    expect(rv.missingReviewerTypes).toBeUndefined();
    const [pt] = score([lost("a", "o/r#2")], "patch");
    expect(status(pt, "5b")).toBe("unmeasured");
    expect(pt.notJudged).toBe(true);
  });

  it("report and summary count the not-judged runs and keep rates over measured runs", () => {
    const runs = score([
      lost("a", "T-1"),
      done("b", "T-1", []),
      done("c", "T-2", [IMPLEMENTER]),
    ]);
    const report = buildReport(REQUIRED_STEPS, runs);
    expect(report.counts.notJudgedRuns).toBe(1);
    expect(report.overall.runs).toBe(1);
    expect(report.overall.adherentRuns).toBe(1);
    expect(report.overall.adherenceRate).toBe(1);
    const five = report.overall.steps.find((s) => s.stepNumber === "5");
    expect(five).toMatchObject({ ran: 1, skipped: 0, rate: 1 });
    const summary = buildAdherenceSummary("dev-task", report);
    expect(summary.notJudgedRuns).toBe(1);
    expect(summary.runs).toBe(1);
    expect(summary.adherentRuns).toBe(1);
    const s5 = summary.steps.find((s) => s.stepNumber === "5");
    expect(s5).toMatchObject({ followed: 1, skipped: 0, unmeasured: 1 });
  });

  it("abVerdict excludes a not-judged run from the arm's adherence sample", () => {
    const arm = (row: CronRunRow, commandVariant: string): CronRunRow => ({
      ...row,
      commandVariant,
    });
    const runs = score([
      arm(done("a", "T-1", [IMPLEMENTER]), "default"),
      arm(done("b", "T-2", [IMPLEMENTER]), "alternate"),
      arm(lost("c", "T-3"), "alternate"),
      arm(done("d", "T-3", []), "alternate"),
    ]);
    expect(runs.find((r) => r.itemId === "T-3")?.notJudged).toBe(true);
    const { abVerdict } = buildReport(REQUIRED_STEPS, runs);
    expect(abVerdict.defaultRuns).toBe(1);
    expect(abVerdict.alternateRuns).toBe(1);
    expect(abVerdict.metrics.adherenceRate).toMatchObject({
      defaultN: 1,
      alternateN: 1,
      alternateValue: 1,
    });
  });
});

/** A cut-off run: it recorded dispatches but never completed. */
const partial = (
  id: string,
  itemId: string,
  skillUsage: SkillUsageRow[],
): CronRunRow => ({ ...lost(id, itemId), skillUsage });

const SKILL: SkillUsageRow = {
  kind: "skill",
  name: "shipwright:dev-task",
  invocations: 1,
};
const ONE_DISPATCH = agent("general-purpose");

describe("cut-off run scoring", () => {
  it("dev-task: recorded dispatches count as ran, later dispatch steps unmeasured", () => {
    const [r] = score([partial("a", "T-1", [ONE_DISPATCH])]);
    expect(status(r, "5")).toBe("ran");
    expect(status(r, "6.5")).toBe("unmeasured");
    expect(status(r, "8.5")).toBe("unmeasured");
    expect(r.missingSteps).toEqual([]);
    expect(r.adherent).toBe(false);
    expect(r.notJudged).toBe(true);
  });

  it("dev-task: a cut-off run that recorded every dispatch is judged adherent", () => {
    const [r] = score([
      partial("a", "T-1", [IMPLEMENTER, agent("shipwright:docs-refresher")]),
    ]);
    expect(status(r, "5")).toBe("ran");
    expect(status(r, "6.5")).toBe("ran");
    expect(status(r, "8.5")).toBe("ran");
    expect(r.adherent).toBe(true);
    expect(r.notJudged).toBeUndefined();
  });

  it("dev-task: a latest run that never completed leaves the item not judged", () => {
    const [r] = score([done("a", "T-1", []), partial("b", "T-1", [SKILL])]);
    expect(status(r, "5")).toBe("unmeasured");
    expect(status(r, "6.5")).toBe("unmeasured");
    expect(r.missingSteps).toEqual([]);
    expect(r.notJudged).toBe(true);
  });

  it("dev-task: once a later run completes, missing steps read skipped", () => {
    const [r] = score([partial("a", "T-1", [SKILL]), done("b", "T-1", [])]);
    expect(status(r, "5")).toBe("skipped");
    expect(status(r, "6.5")).toBe("skipped");
    expect(r.missingSteps).toContain("5");
    expect(r.notJudged).toBeUndefined();
    expect(r.lostRecord).toBeUndefined();
  });

  it("dev-task: a lost row after a cut-off one does not count as completion", () => {
    const [r] = score([partial("a", "T-1", [SKILL]), lost("b", "T-1")]);
    expect(status(r, "5")).toBe("unmeasured");
    expect(r.notJudged).toBe(true);
  });

  it("review: a cut-off latest pass holds step 7, a later completed one does not", () => {
    const [cut] = score(
      [done("a", "o/r#1", []), partial("b", "o/r#1", [SKILL])],
      "review",
    );
    expect(status(cut, "7")).toBe("unmeasured");
    expect(cut.notJudged).toBe(true);
    expect(cut.missingReviewerTypes).toBeUndefined();
    const [completed] = score(
      [
        partial("a", "o/r#1", [SKILL]),
        done("b", "o/r#1", []),
        lost("c", "o/r#1"),
      ],
      "review",
    );
    expect(status(completed, "7")).toBe("skipped");
    expect(completed.notJudged).toBeUndefined();
  });

  it("patch: a cut-off latest run holds the fix dispatch, a later completed one does not", () => {
    const [cut] = score(
      [done("a", "o/r#2", []), partial("b", "o/r#2", [SKILL])],
      "patch",
    );
    expect(status(cut, "5b")).toBe("unmeasured");
    expect(cut.notJudged).toBe(true);
    // A later completed run on the review path that pushed with no dispatch.
    const [merged] = mergeRunRows([
      partial("a", "o/r#2", [SKILL]),
      done("b", "o/r#2", []),
    ]);
    const completed = buildRunAdherence(
      PATCH_REQUIRED_STEPS,
      merged,
      merged.skillUsage,
      undefined,
      "patch",
      undefined,
      undefined,
      {
        patch: [
          {
            ids: ["a"],
            stepsRan: [],
            dispatches: 0,
            cutOff: true,
            windows: [],
          },
          {
            ids: ["b"],
            stepsRan: [{ step: "5a.7", result: "done" }],
            dispatches: 0,
            cutOff: false,
            windows: [{ startedAt: T, endedAt: null }],
            facts: {
              lifecycleEvents: [
                {
                  method: "patch",
                  at: T.toISOString(),
                  claimPhase: null,
                  commitChanged: true,
                  ciFailureChanged: false,
                },
              ],
            },
          },
        ],
      },
    );
    expect(status(completed, "5b")).toBe("skipped");
    expect(completed.notJudged).toBeUndefined();
  });
});

describe("cut-off run on the per-run list", () => {
  const LOST_REASON = "run did not finish; no record";

  const itemRuns = async (
    command: AdherenceCommand,
    rows: (CronRunRow & { sessionId: string })[],
    fetchers: AdherenceFetchers = {},
  ) => {
    const prisma = {
      agentCronRun: {
        findMany: async ({ where }: { where: { skipped: boolean } }) =>
          where.skipped ? [] : rows,
      },
    };
    const report = await new AdherenceService(
      prisma as never,
      REQUIRED_STEPS,
      fetchers,
    ).report(undefined, undefined, undefined, command, {
      scope: ALL_ACCOUNTS,
      allItemRuns: true,
    });
    return Object.fromEntries(
      (report.itemRuns ?? []).map((r) => [
        r.runId,
        Object.fromEntries(r.steps.map((s) => [s.stepNumber, s])),
      ]),
    );
  };
  const inSession = (row: CronRunRow, sessionId: string) => ({
    ...row,
    sessionId,
  });

  it("dev-task: its own missing steps read unmeasured, and so do a later run's", async () => {
    const runs = await itemRuns("dev-task", [
      inSession(partial("a", "T-1", [ONE_DISPATCH]), "s1"),
      inSession(done("b", "T-1", []), "s2"),
    ]);
    expect(runs.a["5"].status).toBe("ran");
    expect(runs.a["6.5"]).toMatchObject({
      status: "unmeasured",
      reason: LOST_REASON,
    });
    expect(runs.b["5"].status).toBe("unmeasured");
    expect(runs.b["6.5"].status).toBe("unmeasured");
  });

  it("dev-task: a session resumed to completion still holds the next run's steps", async () => {
    const runs = await itemRuns("dev-task", [
      inSession(partial("a", "T-1", [SKILL]), "s1"),
      inSession(done("b", "T-1", []), "s1"),
      inSession(done("c", "T-1", []), "s2"),
    ]);
    // The session's own row completed, so it is judged as usual.
    expect(runs.b["5"].status).toBe("skipped");
    expect(runs.c["5"].status).toBe("unmeasured");
  });

  it("review: a cut-off run reads as unfinished, not as an unknown reviewer list", async () => {
    const runs = await itemRuns("review", [
      inSession(partial("a", "o/r#1", [agent("example:other-reviewer")]), "s1"),
    ]);
    expect(runs.a["7"]).toMatchObject({
      status: "unmeasured",
      reason: LOST_REASON,
    });
  });

  it("patch: a cut-off run's fix dispatch reads unmeasured", async () => {
    const runs = await itemRuns("patch", [
      inSession(partial("a", "o/r#2", [SKILL]), "s1"),
    ]);
    expect(runs.a["5b"]).toMatchObject({
      status: "unmeasured",
      reason: LOST_REASON,
    });
  });

  it("dev-task: a cut-off run with an empty task record never reads skipped", async () => {
    const runs = await itemRuns(
      "dev-task",
      [inSession(partial("a", "T-1", [SKILL]), "s1")],
      {
        getTask: async () => ({
          startedAt: null,
          pr: null,
          prCreatedAt: null,
        }),
      },
    );
    const statuses = Object.values(runs.a).map((s) => s.status);
    expect(statuses).not.toContain("skipped");
  });

  it("dev-task: a cut-off run keeps a recorded step-8 skip", async () => {
    const runs = await itemRuns(
      "dev-task",
      [inSession(partial("a", "T-1", [SKILL]), "s1")],
      {
        getTask: async () => ({
          startedAt: null,
          pr: null,
          prCreatedAt: null,
        }),
        getVerificationChecks: async () => [{ status: "skipped" }],
      },
    );
    expect(runs.a["8"].status).toBe("skipped");
  });

  it("patch and review: a PR-record step with no write in the run reads unmeasured", async () => {
    // A PR record with no review result and no pushed patch.
    const fetchers = {
      getPrByNumber: async () => ({
        id: "pr-1",
        patchCycles: 0,
        commitsCiFix: null,
      }),
    };
    // Patch 4c.5 and review 11b are never skipped: with no write in the run's
    // window they read unmeasured, cut off or lost.
    for (const [command, step] of [
      ["patch", "4c.5"],
      ["review", "11b"],
    ] as const) {
      for (const run of [partial("a", "o/r#1", [SKILL]), lost("a", "o/r#1")]) {
        const got = await itemRuns(command, [inSession(run, "s1")], fetchers);
        expect(got.a[step].status).toBe("unmeasured");
      }
    }
  });
});
