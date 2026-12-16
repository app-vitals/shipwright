/**
 * admin/src/coding/dev-task-adherence-reviewer-list.unit.test.ts
 * Review dispatch (step 7) judged against the reviewer list in force when the
 * review ran (adherence-reasons 3.5): the pure scoring rule.
 */

import { describe, expect, it } from "bun:test";
import {
  buildRunAdherence,
  type GateEventRow,
  REVIEW_REQUIRED_STEPS,
  type ReviewPassKey,
  reviewPassKeys,
  type SkillUsageRow,
  scoreReviewDispatch,
} from "./dev-task-adherence.ts";

const agent = (name: string): SkillUsageRow => ({
  kind: "agent",
  name,
  invocations: 1,
});
const CODE = "shipwright:code-reviewer";
const SEC = "x:security-reviewer";
const NEW = "x:new-reviewer";

const T = Date.parse("2026-12-01T00:00:00Z");
const pass = (id: string, min = 0): ReviewPassKey => ({
  ids: [id],
  startedAt: new Date(T + min * 60_000),
  completedAt: new Date(T + (min + 5) * 60_000),
});
const ev = (outcome: string, extra: object = {}, atMin = 3): GateEventRow => ({
  field: "gate",
  method: "recordGate",
  at: new Date(T + atMin * 60_000).toISOString(),
  newValue: JSON.stringify({ phase: "review", outcome, missing: [], ...extra }),
});

describe("scoreReviewDispatch: recorded gate", () => {
  it("a recorded pass reads ran after a new type joined the list", () => {
    const r = scoreReviewDispatch({
      passes: [pass("r1")],
      events: [ev("pass", { runId: "r1" })],
      usage: [agent(CODE)],
      currentTypes: [CODE, NEW],
    });
    expect(r).toEqual({ status: "ran", missing: [] });
  });

  it("a recorded miss reads skipped with exactly the recorded types", () => {
    const r = scoreReviewDispatch({
      passes: [pass("r1")],
      events: [ev("miss", { runId: "r1", missing: [SEC] })],
      usage: [agent(CODE)],
      currentTypes: [CODE, NEW, "x:other"],
    });
    expect(r).toEqual({ status: "skipped", missing: [SEC] });
  });

  it("a type recorded missing on one pass but dispatched in another reads ran", () => {
    const r = scoreReviewDispatch({
      passes: [pass("r1"), pass("r2", 30)],
      events: [
        ev("miss", { runId: "r1", missing: [SEC] }),
        ev("pass", { runId: "r2" }, 33),
      ],
      usage: [agent(CODE), agent(SEC)],
      currentTypes: [CODE, SEC, NEW],
    });
    expect(r.status).toBe("ran");
  });

  it("one recorded pass is enough to leave the no-record rule", () => {
    const r = scoreReviewDispatch({
      passes: [pass("r1"), pass("r2", 30)],
      events: [ev("pass", { runId: "r2" }, 33)],
      usage: [agent(CODE)],
      currentTypes: [CODE, NEW],
    });
    expect(r.status).toBe("ran");
  });

  it("an event carrying a run id never matches a different run", () => {
    const r = scoreReviewDispatch({
      passes: [pass("r1")],
      events: [ev("pass", { runId: "someone-else" })],
      usage: [agent(CODE)],
      currentTypes: [CODE, NEW],
    });
    expect(r.status).toBe("unmeasured");
  });

  it("matches an older event with no run id by time", () => {
    const r = scoreReviewDispatch({
      passes: [pass("r1")],
      events: [ev("miss", { missing: [SEC] })],
      usage: [agent(CODE)],
      currentTypes: [CODE],
    });
    expect(r).toEqual({ status: "skipped", missing: [SEC] });
  });
});

describe("scoreReviewDispatch: no recorded pass or miss", () => {
  const none: GateEventRow[][] = [
    [],
    [ev("exempt", { runId: "r1", reason: "draft" })],
  ];

  it("every current type dispatched reads ran", () => {
    for (const events of none) {
      expect(
        scoreReviewDispatch({
          passes: [pass("r1")],
          events,
          usage: [agent(CODE), agent(NEW)],
          currentTypes: [CODE, NEW],
        }).status,
      ).toBe("ran");
    }
  });

  it("no reviewer dispatched reads skipped, naming the current types", () => {
    for (const events of none) {
      expect(
        scoreReviewDispatch({
          passes: [pass("r1")],
          events,
          usage: [{ kind: "skill", name: "shipwright:review", invocations: 1 }],
          currentTypes: [CODE, NEW],
        }),
      ).toEqual({ status: "skipped", missing: [CODE, NEW] });
    }
  });

  it("some but not all reads unmeasured", () => {
    for (const events of none) {
      expect(
        scoreReviewDispatch({
          passes: [pass("r1")],
          events,
          usage: [agent(CODE)],
          currentTypes: [CODE, NEW],
        }),
      ).toEqual({ status: "unmeasured", missing: [] });
    }
  });

  it("the finding verifier alone is not a reviewer dispatch", () => {
    expect(
      scoreReviewDispatch({
        passes: [pass("r1")],
        events: undefined,
        usage: [agent("shipwright:finding-verifier")],
        currentTypes: [CODE],
      }).status,
    ).toBe("skipped");
  });
});

describe("buildRunAdherence: review step 7 against the list at the time", () => {
  const run = {
    id: "r1",
    itemId: "o/r#1",
    contextFingerprint: null,
    commandVariant: null,
  };
  const score = (
    usage: SkillUsageRow[],
    events: GateEventRow[],
    configured: string,
  ) =>
    buildRunAdherence(
      REVIEW_REQUIRED_STEPS,
      run,
      usage,
      undefined,
      "review",
      configured,
      { passes: [pass("r1")], events },
    );

  it("an unmeasured step 7 makes the run not judged, neither adherent nor skipped", () => {
    const r = score([agent(CODE)], [], `${CODE},${NEW}`);
    expect(r.steps.find((s) => s.stepNumber === "7")?.status).toBe(
      "unmeasured",
    );
    expect(r.notJudged).toBe(true);
    expect(r.adherent).toBe(false);
    expect(r.missingSteps).not.toContain("7");
    expect(r.missingReviewerTypes).toBeUndefined();
  });

  it("a recorded pass keeps the run adherent on step 7, whatever the list", () => {
    const r = score(
      [agent(CODE)],
      [ev("pass", { runId: "r1" })],
      `${CODE},${NEW}`,
    );
    expect(r.steps.find((s) => s.stepNumber === "7")?.status).toBe("ran");
    expect(r.missingSteps).not.toContain("7");
    expect(r.notJudged).toBeUndefined();
  });

  it("lists only the recorded missing types on a miss", () => {
    const r = score(
      [agent(CODE)],
      [ev("miss", { runId: "r1", missing: [SEC] })],
      `${CODE},${NEW}`,
    );
    expect(r.missingSteps).toContain("7");
    expect(r.missingReviewerTypes).toEqual([SEC]);
  });
});

describe("reviewPassKeys", () => {
  it("leaves out passes whose record was lost", () => {
    const base = { itemId: "o/r#1", contextFingerprint: null, skillUsage: [] };
    const keys = reviewPassKeys([
      { ...base, id: "lost", completedAt: null },
      {
        ...base,
        id: "ok",
        skillUsage: [agent(CODE)],
        startedAt: new Date(T),
        completedAt: new Date(T + 1000),
      },
    ]);
    expect(keys.map((k) => k.ids)).toEqual([["ok"]]);
  });
});
