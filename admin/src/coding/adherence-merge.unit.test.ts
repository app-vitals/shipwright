import { describe, expect, it } from "bun:test";
import {
  ADHERENCE_COMMANDS,
  buildReport,
  buildRunAdherence,
  MERGE_REQUIRED_STEPS,
  storedStepsRan,
} from "./adherence.ts";

const mergeRun = (id: string, cv: string | null = null) => ({
  id,
  itemId: `o/r#${id}`,
  contextFingerprint: null,
  commandVariant: cv,
});
const status = (
  r: { steps: { stepNumber: string; status: string }[] },
  n: string,
) => r.steps.find((s) => s.stepNumber === n)?.status;
const score = (
  stepsRan: { step: string; result: string }[] | undefined,
  cv: string | null = null,
  id = "1",
) =>
  buildRunAdherence(
    MERGE_REQUIRED_STEPS,
    mergeRun(id, cv),
    [],
    undefined,
    "merge",
    undefined,
    undefined,
    stepsRan ? { stepsRan } : undefined,
  );

describe("merge scorer lane", () => {
  it("is a registered adherence command", () => {
    expect(ADHERENCE_COMMANDS).toContain("merge");
  });

  it("reads a step as ran when the run stated its [step-ran] line", () => {
    const r = score([
      { step: "3b", result: "squash merged abc1234" },
      { step: "4", result: "CI green" },
    ]);
    expect(status(r, "3b")).toBe("ran");
    expect(status(r, "4")).toBe("ran");
  });

  it("reads a step with no stated line as unmeasured, never skipped", () => {
    const r = score([{ step: "3b", result: "merged" }]);
    expect(status(r, "1a")).toBe("unmeasured");
    expect(status(r, "3c")).toBe("unmeasured");
    expect(r.steps.some((s) => s.status === "skipped")).toBe(false);
    expect(r.missingSteps).toEqual([]);
    expect(score(undefined).steps.every((s) => s.status === "unmeasured")).toBe(
      true,
    );
  });

  it("a run that stated every step is fully ran", () => {
    const r = score(
      MERGE_REQUIRED_STEPS.map((s) => ({ step: s.stepNumber, result: "ok" })),
    );
    expect(r.steps.every((s) => s.status === "ran")).toBe(true);
    expect(r.adherent).toBe(true);
  });

  it("storedStepsRan reads merge stated steps from the PR closing-message event", () => {
    const events = [
      {
        field: "closingMessage",
        method: "recordClosingMessage",
        at: "2026-12-01T00:00:00Z",
        newValue: JSON.stringify({
          runId: "r1",
          phase: "merge",
          message: "m",
          stepsRan: [{ step: "1a", result: "own PR" }],
        }),
      },
    ];
    expect(
      storedStepsRan(
        "merge",
        [{ ids: ["r1"], startedAt: null, completedAt: null }],
        events,
      ),
    ).toEqual([{ step: "1a", result: "own PR" }]);
  });

  it("builds a report with byVariant, byCommandVariant and abVerdict", () => {
    const runs = [
      score([{ step: "3b", result: "ok" }], "default", "1"),
      score([{ step: "3b", result: "ok" }], "alternate", "2"),
      score(undefined, "alternate", "3"),
    ];
    const report = buildReport(MERGE_REQUIRED_STEPS, runs, undefined, "merge");
    expect(report.command).toBe("merge");
    expect(report.overall.steps.map((s) => s.stepNumber)).toEqual(
      MERGE_REQUIRED_STEPS.map((s) => s.stepNumber),
    );
    expect(report.byCommandVariant.map((c) => c.commandVariant).sort()).toEqual(
      ["alternate", "default"],
    );
    expect(report.byVariant).toBeDefined();
    expect(report.abVerdict).toBeDefined();
    expect(report.counts.mixedPrs).toBe(0);
  });
});
