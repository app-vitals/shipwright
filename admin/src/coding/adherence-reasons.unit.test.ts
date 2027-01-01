import { describe, expect, it } from "bun:test";
import {
  didNothingReason,
  exemptRunReason,
  NOT_RECORDED,
  parseStatedReasons,
  parseStepsRan,
  skippedStepReason,
  STEP_ID_ALIASES,
  statedIdMatchesStep,
} from "./adherence-reasons.ts";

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
    ).toEqual({ reason: "no reason given" });
    // A different step with no matching missing type does not borrow its rank:
    // a task block names that step, and only without one does the recorded run
    // read as giving no reason.
    const other = { stepNumber: "6.5", dispatchTypes: () => [] };
    expect(skippedStepReason(other, { gate, blockedReason: "held" })).toEqual({
      reason: "blocked: held",
      source: "task-blocked",
    });
    expect(skippedStepReason(other, { gate })).toEqual({
      reason: "no reason given",
    });
  });

  it("gate miss: a stated reason matches by step number or dispatch type and is self-reported", () => {
    const gate = {
      outcome: "miss",
      missing: ["shipwright:code-reviewer"],
      statedReasons: [
        { step: "6.5", reason: "trivial spec" },
        { step: "shipwright:code-reviewer", reason: "tiny change" },
      ],
    };
    const dt = (m: string[]) => m;
    expect(
      skippedStepReason(
        { stepNumber: "6.5", dispatchTypes: () => ["x"] },
        { gate },
      ),
    ).toEqual({ reason: "trivial spec", source: "self-reported" });
    expect(
      skippedStepReason({ stepNumber: "5", dispatchTypes: dt }, { gate }),
    ).toEqual({ reason: "tiny change", source: "self-reported" });
  });

  it("a stated reason does not override a verification-check reason", () => {
    expect(
      skippedStepReason(
        { stepNumber: "8", verification: true },
        {
          checks: [{ status: "skipped", reasonCategory: "sandbox_limit" }],
          gate: {
            outcome: "miss",
            statedReasons: [{ step: "8", reason: "later" }],
          },
        },
      ),
    ).toEqual({ reason: "sandbox_limit", source: "verification-check" });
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

describe("parseStatedReasons", () => {
  it("keeps valid entries, trims, and never throws on malformed input", () => {
    expect(parseStatedReasons(undefined)).toEqual([]);
    expect(parseStatedReasons("x")).toEqual([]);
    expect(
      parseStatedReasons([
        { step: "6.5", reason: " why " },
        { step: "6.5" },
        { step: 1, reason: "a" },
        { step: "5", reason: "  " },
        null,
        7,
      ]),
    ).toEqual([{ step: "6.5", reason: "why" }]);
  });
});

describe("statedIdMatchesStep", () => {
  const al = STEP_ID_ALIASES["dev-task"];
  it("accepts the bare number, step- prefix with a trailing name, and aliases", () => {
    for (const id of [
      "5",
      "step-5",
      "step-5-dispatch",
      "STEP-5",
      "implementation-dispatch",
    ]) {
      expect(statedIdMatchesStep(id, "5", al["5"])).toBe(true);
    }
    for (const id of ["6.5", "step-6.5-spec-compliance", "spec-compliance"]) {
      expect(statedIdMatchesStep(id, "6.5", al["6.5"])).toBe(true);
    }
  });
  it("never matches a neighbouring step or an unknown id", () => {
    expect(statedIdMatchesStep("step-6", "6.5", al["6.5"])).toBe(false);
    expect(statedIdMatchesStep("5", "8.5", al["8.5"])).toBe(false);
    expect(statedIdMatchesStep("8.5", "5", al["5"])).toBe(false);
    expect(statedIdMatchesStep("bogus", "5", al["5"])).toBe(false);
    expect(statedIdMatchesStep("", "5", al["5"])).toBe(false);
  });
});

describe("skippedStepReason with stated ids and docs skip", () => {
  const stated = (step: string) => ({
    gate: { outcome: "exempt", statedReasons: [{ step, reason: "why" }] },
  });
  it("uses a stated reason for any skipped step, not only on a gate miss", () => {
    expect(
      skippedStepReason(
        { stepNumber: "7", aliases: STEP_ID_ALIASES["dev-task"]["7"] },
        stated("step-7-verify"),
      ),
    ).toEqual({ reason: "why", source: "self-reported" });
  });
  it("8.5: docsSkipReason first, then stated reason, then not recorded", () => {
    const step = {
      stepNumber: "8.5",
      aliases: STEP_ID_ALIASES["dev-task"]["8.5"],
    };
    expect(
      skippedStepReason({ ...step, docsSkipReason: "no docs" }, stated("8.5"))
        .reason,
    ).toBe("no docs");
    expect(skippedStepReason(step, stated("docs-refresh"))).toEqual({
      reason: "why",
      source: "self-reported",
    });
    expect(skippedStepReason(step, {})).toEqual(NOT_RECORDED);
  });
  it("verification-check reasons keep priority", () => {
    expect(
      skippedStepReason(
        { stepNumber: "8", verification: true },
        {
          checks: [{ status: "skipped", reasonCategory: "sandbox_limit" }],
          ...stated("8"),
        },
      ).source,
    ).toBe("verification-check");
  });
});

describe("skippedStepReason: closing-event fallback and records", () => {
  const step = { stepNumber: "5" };
  const line = (reason: string) => [{ step: "5", reason }];

  it("falls back to the closing event when the gate record has no line", () => {
    expect(
      skippedStepReason(step, {
        gate: { outcome: "pass" },
        statedReasons: line("from closing"),
      }),
    ).toEqual({ reason: "from closing", source: "self-reported" });
  });

  it("prefers the gate record's line over the closing event's", () => {
    expect(
      skippedStepReason(step, {
        gate: { outcome: "pass", statedReasons: line("from gate") },
        statedReasons: line("from closing"),
      }),
    ).toEqual({ reason: "from gate", source: "self-reported" });
  });

  it("reads 'no reason given' for a run with a record and no line", () => {
    for (const ctx of [{ gate: { outcome: "pass" } }, { statedReasons: [] }]) {
      expect(skippedStepReason(step, ctx)).toEqual({
        reason: "no reason given",
      });
    }
  });

  it("keeps a task block above 'no reason given' for a recorded run", () => {
    expect(
      skippedStepReason(step, {
        gate: { outcome: "pass" },
        statedReasons: [],
        blockedReason: "waiting",
      }),
    ).toEqual({ reason: "blocked: waiting", source: "task-blocked" });
  });
});

describe("parseStepsRan", () => {
  it("keeps valid entries and trims the result", () => {
    expect(parseStepsRan([{ step: "9.5", result: "  all clear " }])).toEqual([
      { step: "9.5", result: "all clear" },
    ]);
  });

  it("drops malformed entries and non-arrays without throwing", () => {
    expect(parseStepsRan(null)).toEqual([]);
    expect(parseStepsRan("x")).toEqual([]);
    expect(
      parseStepsRan([
        null,
        { step: "", result: "a" },
        { step: "1", result: "  " },
        { step: 1, result: "a" },
      ]),
    ).toEqual([]);
  });
});

describe("skippedStepReason with the run's skip reason", () => {
  const tag = "skip-reason:dev-task:already-satisfied";
  const gate = { outcome: "exempt", reason: tag };
  const blocked = { blockedReason: "held" };

  it("uses the tag as stored, ahead of a task blocked reason", () => {
    expect(
      skippedStepReason({ stepNumber: "6" }, { gate, ...blocked }),
    ).toEqual({ reason: tag, source: "run-skip" });
  });

  it("a step's own reason still wins", () => {
    expect(
      skippedStepReason(
        { stepNumber: "8", verification: true },
        {
          gate,
          checks: [{ status: "skipped", reasonCategory: "sandbox_limit" }],
        },
      ).source,
    ).toBe("verification-check");
    expect(
      skippedStepReason(
        { stepNumber: "8.5", docsSkipReason: "no docs impact" },
        { gate },
      ).source,
    ).toBe("docs-skip");
    expect(
      skippedStepReason(
        { stepNumber: "6" },
        { gate, statedReasons: [{ step: "6", reason: "why" }] },
      ),
    ).toEqual({ reason: "why", source: "self-reported" });
  });

  it("does not treat any other gate reason as a skip-reason tag", () => {
    for (const reason of ["silent", "blocked", "failed", undefined]) {
      const other = { outcome: "exempt", reason };
      expect(skippedStepReason({ stepNumber: "6" }, { gate: other })).toEqual({
        reason: "no reason given",
      });
      expect(
        skippedStepReason({ stepNumber: "6" }, { gate: other, ...blocked }),
      ).toEqual({ reason: "blocked: held", source: "task-blocked" });
    }
  });
});
