/** Matrix building, the pilot sample and the unit limit. No I/O. */
import { describe, expect, test } from "bun:test";
import {
  buildUnits,
  type Matrix,
  pilotMatrix,
  unitLimitProblem,
} from "./matrix.ts";

const matrix: Matrix = {
  caseIds: ["case-001", "case-002"],
  reviewerIds: ["code-reviewer", "baseline"],
  models: ["sonnet", "opus"],
  repetitions: 3,
};

describe("buildUnits", () => {
  test("holds every case, reviewer, model and repetition once", () => {
    const units = buildUnits(matrix);
    expect(units).toHaveLength(24);
    expect(units.filter((u) => u.caseId === "case-001")).toHaveLength(12);
    expect(new Set(units.map((u) => Object.values(u).join(" "))).size).toBe(24);
    expect(units[0]).toEqual({
      caseId: "case-001",
      reviewerId: "code-reviewer",
      model: "sonnet",
      repetition: 1,
    });
    expect(units.map((u) => u.repetition).slice(0, 4)).toEqual([1, 2, 3, 1]);
  });
});

describe("pilotMatrix", () => {
  test("is one repetition of every reviewer and model on the first case", () => {
    expect(pilotMatrix(matrix)).toEqual({
      ...matrix,
      caseIds: ["case-001"],
      repetitions: 1,
    });
    expect(buildUnits(pilotMatrix(matrix))).toHaveLength(4);
  });
});

describe("unitLimitProblem", () => {
  test("allows a matrix at the limit", () => {
    expect(unitLimitProblem(24, 24)).toBeNull();
  });

  test("names the units, the limit and the flag that raises it", () => {
    expect(unitLimitProblem(25, 24)).toBe(
      "the matrix has 25 units, above the limit of 24; raise it with --max-units 25",
    );
  });
});
