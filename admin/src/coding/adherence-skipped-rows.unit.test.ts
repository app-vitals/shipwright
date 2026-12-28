/**
 * admin/src/coding/adherence-skipped-rows.unit.test.ts
 * The row builder shared by the skipped-steps CSV and the JSON read.
 */

import { describe, expect, it } from "bun:test";
import {
  type SkippedRunLike,
  skippedStepCsvCells,
  skippedStepRows,
} from "./adherence-skipped-rows.ts";

const RUN: SkippedRunLike = {
  runId: "run-1",
  command: "dev-task",
  startedAt: "2026-01-05T09:00:00.000Z",
  pr: { repo: "org/a", number: 7 },
  steps: [
    { stepNumber: "1", title: "Plan", status: "ran" },
    {
      stepNumber: "2",
      title: "Simplify",
      status: "skipped",
      reason: "tiny change",
      reasonSource: "self-reported",
    },
    { stepNumber: "3", title: "Verify", status: "unmeasured" },
    {
      stepNumber: "4",
      title: "Docs",
      status: "unmeasured",
      reason: "run did not finish; no record",
    },
    { stepNumber: "5", title: "Ship", status: "skipped" },
  ],
};

describe("skippedStepRows", () => {
  it("keeps skipped steps and unmeasured ones with a reason", () => {
    const rows = skippedStepRows([RUN]);
    expect(rows.map((r) => [r.stepNumber, r.status])).toEqual([
      ["2", "skipped"],
      ["4", "unmeasured"],
      ["5", "skipped"],
    ]);
    expect(rows[0]).toEqual({
      command: "dev-task",
      runId: "run-1",
      startedAt: "2026-01-05T09:00:00.000Z",
      repo: "org/a",
      prNumber: 7,
      stepNumber: "2",
      title: "Simplify",
      status: "skipped",
      reason: "tiny change",
      reasonSource: "self-reported",
    });
  });

  it("uses nulls for an unknown PR, start, reason and source", () => {
    const [row] = skippedStepRows([
      { ...RUN, startedAt: null, pr: null, steps: [RUN.steps[4]] },
    ]);
    expect([row.startedAt, row.repo, row.prNumber]).toEqual([null, null, null]);
    expect([row.reason, row.reasonSource]).toEqual([null, null]);
  });

  it("returns nothing for no runs", () => {
    expect(skippedStepRows([])).toEqual([]);
  });
});

describe("skippedStepCsvCells", () => {
  it("is the CSV line: nulls become empty cells", () => {
    const rows = skippedStepRows([RUN]);
    expect(skippedStepCsvCells(rows[0])).toEqual([
      "dev-task",
      "run-1",
      "2026-01-05T09:00:00.000Z",
      "org/a",
      7,
      "2",
      "Simplify",
      "tiny change",
      "self-reported",
    ]);
    expect(
      skippedStepCsvCells(
        skippedStepRows([{ ...RUN, startedAt: null, pr: null }])[2],
      ),
    ).toEqual(["dev-task", "run-1", "", "", "", "5", "Ship", "", ""]);
  });
});
