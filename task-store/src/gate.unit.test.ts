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
  GATE_EVENT_FIELD,
  GATE_EVENT_METHOD,
  GATE_MODES,
  type GateOutcomeInput,
  gateEventValue,
  gateFieldChanges,
  gateInputError,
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

describe("computeGateTransition (enforce)", () => {
  const miss = ["shipwright:code-reviewer", "shipwright:finding-verifier"];

  it("review first miss withdraws the review and bumps the count to 1", () => {
    const t = computeGateTransition({
      phase: "review",
      outcome: "miss",
      missing: miss,
      gateMissCount: 0,
    });
    expect(t.action).toBe("withdraw-review");
    expect(t.missCount).toBe(1);
  });

  it("dev-task first miss holds with a reason naming phase and types", () => {
    const t = computeGateTransition({
      phase: "dev-task",
      outcome: "miss",
      missing: ["shipwright:spec-compliance"],
      gateMissCount: 0,
    });
    expect(t.action).toBe("hold");
    expect(t.missCount).toBe(1);
    expect(t.reason).toContain("dev-task");
    expect(t.reason).toContain("shipwright:spec-compliance");
  });

  it("a second consecutive miss blocks, naming phase and missing types", () => {
    for (const phase of ["review", "dev-task"] as const) {
      const t = computeGateTransition({
        phase,
        outcome: "miss",
        missing: miss,
        gateMissCount: 1,
      });
      expect(t.action).toBe("block");
      expect(t.missCount).toBe(2);
      expect(t.reason).toContain(phase);
      expect(t.reason).toContain("shipwright:code-reviewer");
      expect(t.reason).toContain("shipwright:finding-verifier");
    }
  });

  it("further misses keep blocking and keep counting", () => {
    const t = computeGateTransition({
      phase: "review",
      outcome: "miss",
      missing: miss,
      gateMissCount: 2,
    });
    expect(t.action).toBe("block");
    expect(t.missCount).toBe(3);
  });

  it("a pass clears the hold and resets the count", () => {
    const t = computeGateTransition({
      phase: "dev-task",
      outcome: "pass",
      missing: [],
      gateMissCount: 1,
    });
    expect(t).toEqual({ action: "clear", missCount: 0 });
  });

  it("exempt changes nothing", () => {
    const t = computeGateTransition({
      phase: "review",
      outcome: "exempt",
      missing: [],
      gateMissCount: 1,
    });
    expect(t).toEqual({ action: "none", missCount: 1 });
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
