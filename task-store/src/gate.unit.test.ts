/**
 * task-store/src/gate.unit.test.ts
 *
 * Pure helpers behind POST /prs/:id/gate and POST /tasks/:id/gate
 * (review-dispatch-gate-3.3): the outcome/missing consistency rule and the
 * JSON value a gate event row stores.
 */

import { describe, expect, it } from "bun:test";
import {
  GATE_EVENT_FIELD,
  GATE_EVENT_METHOD,
  type GateOutcomeInput,
  gateEventValue,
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
