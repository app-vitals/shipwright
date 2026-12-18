/**
 * task-store/src/gate.unit.test.ts
 *
 * Pure helpers behind POST /prs/:id/gate and POST /tasks/:id/gate
 * (review-dispatch-gate-3.3): the outcome/missing consistency rule and the
 * JSON value a gate event row stores.
 */

import { describe, expect, it } from "bun:test";
import {
  computeGateTransition,
  consecutiveGateMisses,
  GATE_EVENT_FIELD,
  GATE_EVENT_METHOD,
  GATE_MODES,
  type GateOutcomeInput,
  gateEventValue,
  gateFieldChanges,
  gateInputError,
  gateMissCountAfter,
  isGateBlockReason,
} from "./gate.ts";

function input(overrides: Partial<GateOutcomeInput> = {}): GateOutcomeInput {
  return {
    phase: "review",
    outcome: "pass",
    missing: [],
    mode: "report",
    ...overrides,
  };
}

describe("gateInputError", () => {
  it("accepts a pass with no missing types", () => {
    expect(gateInputError(input())).toBeNull();
  });

  it("accepts a miss that names its missing types", () => {
    expect(
      gateInputError(
        input({ outcome: "miss", missing: ["shipwright:code-reviewer"] }),
      ),
    ).toBeNull();
  });

  it("accepts an exempt with a reason and no missing types", () => {
    expect(
      gateInputError(input({ outcome: "exempt", reason: "silent" })),
    ).toBeNull();
  });

  it("rejects a miss with no missing types", () => {
    expect(gateInputError(input({ outcome: "miss" }))).toContain("missing");
  });

  it("rejects a pass that names missing types", () => {
    expect(
      gateInputError(input({ outcome: "pass", missing: ["general-purpose"] })),
    ).toContain("missing");
  });

  it("rejects an exempt that names missing types", () => {
    expect(
      gateInputError(
        input({ outcome: "exempt", missing: ["general-purpose"] }),
      ),
    ).toContain("missing");
  });
});

describe("gateEventValue", () => {
  it("serializes phase, outcome, missing and mode as JSON", () => {
    const value = gateEventValue(
      input({
        phase: "dev-task",
        outcome: "miss",
        missing: ["shipwright:spec-compliance"],
      }),
    );
    expect(JSON.parse(value)).toEqual({
      phase: "dev-task",
      outcome: "miss",
      missing: ["shipwright:spec-compliance"],
      mode: "report",
    });
  });

  it("includes runId only when one is given", () => {
    expect(JSON.parse(gateEventValue(input({ runId: "run-1" })))).toMatchObject(
      {
        runId: "run-1",
      },
    );
    expect(JSON.parse(gateEventValue(input({})))).not.toHaveProperty("runId");
  });

  it("stores statedReasons only when given and non-empty", () => {
    const statedReasons = [
      { step: "shipwright:code-reviewer", reason: "ran out of time" },
    ];
    expect(
      JSON.parse(
        gateEventValue(
          input({ outcome: "miss", missing: ["x"], statedReasons }),
        ),
      ),
    ).toMatchObject({ statedReasons });
    expect(
      JSON.parse(gateEventValue(input({ statedReasons: [] }))),
    ).not.toHaveProperty("statedReasons");
    expect(JSON.parse(gateEventValue(input()))).not.toHaveProperty(
      "statedReasons",
    );
  });

  it("stores stepsRan only when given and non-empty", () => {
    const stepsRan = [{ step: "9.5", result: "no unaddressed findings" }];
    expect(JSON.parse(gateEventValue(input({ stepsRan })))).toMatchObject({
      stepsRan,
    });
    expect(
      JSON.parse(gateEventValue(input({ stepsRan: [] }))),
    ).not.toHaveProperty("stepsRan");
    expect(JSON.parse(gateEventValue(input()))).not.toHaveProperty("stepsRan");
  });

  it("outcome checks and transitions are identical with and without statedReasons", () => {
    const statedReasons = [{ step: "s", reason: "r" }];
    for (const base of [
      input({ outcome: "miss", missing: ["x"] }),
      input({ outcome: "pass" }),
      input({ outcome: "exempt", reason: "silent" }),
    ]) {
      const withReasons = { ...base, statedReasons };
      expect(gateInputError(withReasons)).toBe(gateInputError(base));
      for (const consecutiveMisses of [0, 1]) {
        const { phase, outcome, missing } = base;
        expect(
          computeGateTransition({
            phase,
            outcome,
            missing: withReasons.missing,
            consecutiveMisses,
          }),
        ).toEqual(
          computeGateTransition({ phase, outcome, missing, consecutiveMisses }),
        );
      }
    }
  });

  it("includes the reason only when one is given", () => {
    expect(
      JSON.parse(
        gateEventValue(input({ outcome: "exempt", reason: "silent" })),
      ),
    ).toEqual({
      phase: "review",
      outcome: "exempt",
      missing: [],
      mode: "report",
      reason: "silent",
    });
  });

  it("names the event field and method", () => {
    expect(GATE_EVENT_FIELD).toBe("gate");
    expect(GATE_EVENT_METHOD).toBe("recordGate");
  });
});

describe("consecutiveGateMisses", () => {
  const ev = (outcome: string) => ({
    newValue: JSON.stringify({ phase: "review", outcome, missing: [] }),
  });

  it("is 0 with no events", () => {
    expect(consecutiveGateMisses([])).toBe(0);
  });

  it("counts trailing misses (rows are newest first)", () => {
    expect(consecutiveGateMisses([ev("miss")])).toBe(1);
    expect(consecutiveGateMisses([ev("miss"), ev("miss")])).toBe(2);
    expect(consecutiveGateMisses([ev("miss"), ev("miss"), ev("miss")])).toBe(3);
  });

  it("stops at the most recent pass", () => {
    expect(consecutiveGateMisses([ev("miss"), ev("pass"), ev("miss")])).toBe(1);
    expect(consecutiveGateMisses([ev("pass"), ev("miss"), ev("miss")])).toBe(0);
  });

  it("skips exempt events without resetting the streak", () => {
    expect(
      consecutiveGateMisses([
        ev("exempt"),
        ev("miss"),
        ev("exempt"),
        ev("miss"),
      ]),
    ).toBe(2);
    expect(consecutiveGateMisses([ev("exempt")])).toBe(0);
  });

  it("ignores unparseable or null values", () => {
    expect(
      consecutiveGateMisses([
        { newValue: null },
        { newValue: "not json" },
        ev("miss"),
      ]),
    ).toBe(1);
  });
});

describe("computeGateTransition (enforce)", () => {
  const miss = ["shipwright:code-reviewer", "shipwright:finding-verifier"];

  it("review first miss withdraws the review", () => {
    const t = computeGateTransition({
      phase: "review",
      outcome: "miss",
      missing: miss,
      consecutiveMisses: 0,
    });
    expect(t.action).toBe("withdraw-review");
  });

  it("dev-task first miss blocks the PR with a gate: reason naming phase and types", () => {
    const t = computeGateTransition({
      phase: "dev-task",
      outcome: "miss",
      missing: ["shipwright:spec-compliance"],
      consecutiveMisses: 0,
    });
    expect(t.action).toBe("hold");
    expect(t.reason).toBe("gate: dev-task missing shipwright:spec-compliance");
  });

  it("a second consecutive miss blocks, naming phase and missing types", () => {
    for (const phase of ["review", "dev-task"] as const) {
      const t = computeGateTransition({
        phase,
        outcome: "miss",
        missing: miss,
        consecutiveMisses: 1,
      });
      expect(t.action).toBe("block");
      expect(t.reason?.startsWith("gate: ")).toBe(true);
      expect(t.reason).toContain(phase);
      expect(t.reason).toContain("shipwright:code-reviewer");
      expect(t.reason).toContain("shipwright:finding-verifier");
      expect(t.reason).toContain("2 consecutive misses");
    }
  });

  it("further misses keep blocking and keep counting", () => {
    const t = computeGateTransition({
      phase: "review",
      outcome: "miss",
      missing: miss,
      consecutiveMisses: 2,
    });
    expect(t.action).toBe("block");
    expect(t.reason).toContain("3 consecutive misses");
  });

  it("a pass clears", () => {
    const t = computeGateTransition({
      phase: "dev-task",
      outcome: "pass",
      missing: [],
      consecutiveMisses: 1,
    });
    expect(t).toEqual({ action: "clear" });
  });

  it("exempt changes nothing", () => {
    const t = computeGateTransition({
      phase: "review",
      outcome: "exempt",
      missing: [],
      consecutiveMisses: 1,
    });
    expect(t).toEqual({ action: "none" });
  });
});

describe("gateMissCountAfter", () => {
  it("adds one on a miss, resets on a pass, keeps the count on an exempt", () => {
    expect(gateMissCountAfter("miss", 0)).toBe(1);
    expect(gateMissCountAfter("miss", 1)).toBe(2);
    expect(gateMissCountAfter("pass", 3)).toBe(0);
    expect(gateMissCountAfter("exempt", 1)).toBe(1);
  });
});

describe("isGateBlockReason", () => {
  it("matches only reasons with the gate: prefix", () => {
    expect(isGateBlockReason("gate: dev-task missing x")).toBe(true);
    expect(isGateBlockReason("skip auto-block")).toBe(false);
    expect(isGateBlockReason(null)).toBe(false);
  });
});

describe("gateFieldChanges", () => {
  it("lists only changed fields, stringified", () => {
    expect(
      gateFieldChanges(
        { a: "x", b: 0, c: null, d: false },
        { a: "x", b: 1, c: "why", d: false },
        ["a", "b", "c", "d"],
      ),
    ).toEqual([
      { field: "b", oldValue: "0", newValue: "1" },
      { field: "c", oldValue: null, newValue: "why" },
    ]);
  });
});

describe("GATE_MODES", () => {
  it("accepts report and enforce", () => {
    expect([...GATE_MODES]).toEqual(["report", "enforce"]);
  });
});
