/**
 * task-store/src/pr-verdict.unit.test.ts
 * Truth-table for the pure PR quality verdict rule (quality recording, Feature 3).
 */

import { describe, expect, it } from "bun:test";
import { computePrVerdict, type PrVerdictInput } from "./pr-verdict.ts";

const PASSING: PrVerdictInput = {
  merged: true,
  commitsAtOpen: 3,
  commitsAtMerge: 3,
  linkedTaskCiFixAttempts: [0],
  reviewed: true,
  patchCycles: 0,
};

describe("computePrVerdict", () => {
  it("all parts pass -> perfect", () => {
    expect(computePrVerdict(PASSING)).toEqual({
      outcome: "perfect",
      commits: "pass",
      ci: "pass",
      review: "pass",
      missedParts: [],
    });
  });

  it("one patch cycle -> missed with review listed", () => {
    const v = computePrVerdict({ ...PASSING, patchCycles: 1 });
    expect(v.outcome).toBe("missed");
    expect(v.review).toBe("miss");
    expect(v.missedParts).toEqual(["review"]);
  });

  it("commits added after open -> commits miss", () => {
    const v = computePrVerdict({ ...PASSING, commitsAtMerge: 5 });
    expect(v.commits).toBe("miss");
    expect(v.missedParts).toEqual(["commits"]);
    expect(v.outcome).toBe("missed");
  });

  it("two linked tasks, one with a CI fix attempt -> ci miss", () => {
    const v = computePrVerdict({
      ...PASSING,
      linkedTaskCiFixAttempts: [0, 2],
    });
    expect(v.ci).toBe("miss");
    expect(v.missedParts).toEqual(["ci"]);
  });

  it("lists every missed part in commits, ci, review order", () => {
    const v = computePrVerdict({
      ...PASSING,
      commitsAtMerge: 9,
      linkedTaskCiFixAttempts: [1],
      patchCycles: 2,
    });
    expect(v.missedParts).toEqual(["commits", "ci", "review"]);
  });

  it("a miss wins over an unknown part", () => {
    const v = computePrVerdict({
      ...PASSING,
      commitsAtOpen: null,
      commitsAtMerge: null,
      patchCycles: 1,
    });
    expect(v.commits).toBe("unknown");
    expect(v.outcome).toBe("missed");
    expect(v.missedParts).toEqual(["review"]);
  });

  it("closed unmerged -> closed_without_merge", () => {
    const v = computePrVerdict({ ...PASSING, merged: false });
    expect(v.outcome).toBe("closed_without_merge");
    expect(v.missedParts).toEqual([]);
  });

  it("closed unmerged stays closed_without_merge even with a miss", () => {
    const v = computePrVerdict({ ...PASSING, merged: false, patchCycles: 3 });
    expect(v.outcome).toBe("closed_without_merge");
    expect(v.review).toBe("miss");
  });

  it("no miss plus an unknown part -> blank", () => {
    const v = computePrVerdict({ ...PASSING, commitsAtMerge: null });
    expect(v.commits).toBe("unknown");
    expect(v.outcome).toBe("blank");
    expect(v.missedParts).toEqual([]);
  });

  it("no linked tasks -> ci unknown", () => {
    expect(
      computePrVerdict({ ...PASSING, linkedTaskCiFixAttempts: [] }).ci,
    ).toBe("unknown");
  });

  it("linked tasks with no recorded attempts -> ci unknown", () => {
    expect(
      computePrVerdict({ ...PASSING, linkedTaskCiFixAttempts: [null, null] })
        .ci,
    ).toBe("unknown");
  });

  it("a linked task with an unrecorded count is not a pass", () => {
    expect(
      computePrVerdict({ ...PASSING, linkedTaskCiFixAttempts: [0, null] }).ci,
    ).toBe("unknown");
  });

  it("an unrecorded task does not hide a CI miss on another", () => {
    expect(
      computePrVerdict({ ...PASSING, linkedTaskCiFixAttempts: [null, 1] }).ci,
    ).toBe("miss");
  });

  it("not reviewed by Shipwright -> review unknown", () => {
    const v = computePrVerdict({ ...PASSING, reviewed: false });
    expect(v.review).toBe("unknown");
    expect(v.outcome).toBe("blank");
  });

  it("a patch cycle is a miss even if the reviewed flag is false", () => {
    expect(
      computePrVerdict({ ...PASSING, reviewed: false, patchCycles: 1 }).review,
    ).toBe("miss");
  });
});
