import { describe, expect, it } from "bun:test";
import {
  didNothingReason,
  exemptRunReason,
  NOT_RECORDED,
  skippedStepReason,
} from "./dev-task-adherence-reasons.ts";

describe("skippedStepReason", () => {
  it("verification step: returns the skipped check's category with source", () => {
    expect(
      skippedStepReason(
        { stepNumber: "8", verification: true },
        {
          checks: [
            { status: "ran_passed", checkName: "lint" },
            { status: "skipped", reasonCategory: "sandbox_limit" },
          ],
        },
      ),
    ).toEqual({ reason: "sandbox_limit", source: "verification-check" });
  });

  it("notes the original category of a learned skip", () => {
    const r = skippedStepReason(
      { stepNumber: "8", verification: true },
      {
        checks: [
          {
            status: "skipped",
            reasonCategory: "learned_skip",
            learnedFromCategory: "flaky",
          },
        ],
      },
    );
    expect(r.reason).toBe("learned_skip (learned from flaky)");
  });

  it("gate miss: names the missing types for the matching step", () => {
    const gate = { outcome: "miss", missing: ["shipwright:docs-refresher"] };
    expect(
      skippedStepReason(
        {
          stepNumber: "8.5",
          dispatchTypes: (m) =>
            m.filter((t) => t === "shipwright:docs-refresher"),
        },
        { gate },
      ),
    ).toEqual({
      reason: "missing shipwright:docs-refresher",
      source: "gate",
    });
    // A different step with no matching missing type does not borrow it.
    expect(
      skippedStepReason(
        { stepNumber: "6.5", dispatchTypes: () => [] },
        { gate },
      ),
    ).toEqual(NOT_RECORDED);
  });

  it("falls back to the task's blocked reason with its episode code", () => {
    expect(
      skippedStepReason(
        { stepNumber: "6" },
        { blockedReason: "ci_max_retries_exhausted", blockedReasonCode: "ci" },
      ),
    ).toEqual({
      reason: "blocked: ci_max_retries_exhausted [ci]",
      source: "task-blocked",
    });
  });

  it("reads 'not recorded' when nothing is stored", () => {
    expect(skippedStepReason({ stepNumber: "6" }, {})).toEqual(NOT_RECORDED);
    expect(NOT_RECORDED.reason).toBe("not recorded");
  });
});

describe("run-level reasons", () => {
  it("exempt run returns the gate reason", () => {
    expect(exemptRunReason("silent")).toEqual({
      reason: "silent",
      source: "gate",
    });
    expect(exemptRunReason(undefined)).toEqual(NOT_RECORDED);
  });

  it("did-nothing run returns its skip reason plus the item's last skip", () => {
    expect(didNothingReason("no-ready-task", null)).toEqual({
      reason: "no-ready-task",
      source: "run-skip",
    });
    expect(didNothingReason("a", "b").reason).toBe("a (item last skip: b)");
    expect(didNothingReason(null, "b")).toEqual({
      reason: "b",
      source: "task-skip",
    });
    expect(didNothingReason(null, null)).toEqual(NOT_RECORDED);
  });
});
