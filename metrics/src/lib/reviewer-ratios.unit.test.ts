/**
 * metrics/src/lib/reviewer-ratios.unit.test.ts
 * Unit: findings-per-pass and share-upheld helpers, and the row builder.
 */

import { describe, expect, test } from "bun:test";
import {
  findingsPerPass,
  shareUpheld,
  toReviewerRow,
} from "./reviewer-ratios.ts";

describe("findingsPerPass", () => {
  test("is returned over passes", () => {
    expect(findingsPerPass(6, 4)).toBe(1.5);
    expect(findingsPerPass(0, 3)).toBe(0);
  });
  test("is null with no passes", () => {
    expect(findingsPerPass(0, 0)).toBeNull();
  });
});

describe("shareUpheld", () => {
  test("carries both counts and their ratio", () => {
    expect(shareUpheld(3, 4)).toEqual({
      survived: 3,
      returned: 4,
      ratio: 0.75,
    });
  });
  test("ratio is null when the reviewer returned no findings", () => {
    expect(shareUpheld(0, 0)).toEqual({
      survived: 0,
      returned: 0,
      ratio: null,
    });
  });
  test("zero survivors of some returned is a real 0", () => {
    expect(shareUpheld(0, 5).ratio).toBe(0);
  });
});

describe("toReviewerRow", () => {
  const base = {
    reviewerType: "shipwright:code-reviewer",
    passes: 2,
    returned: 5,
    survived: 4,
    posted: 3,
    caughtAlone: 1,
    alsoRaised: 2,
  };
  test("adds the ratios, keeps counts, and reports ran-when-configured as unavailable", () => {
    expect(toReviewerRow(base)).toEqual({
      ...base,
      findingsPerPass: 2.5,
      shareUpheld: { survived: 4, returned: 5, ratio: 0.8 },
      ranWhenConfigured: { available: false, value: null },
    });
  });
  test("has no rejected-at-patch field", () => {
    expect(Object.keys(toReviewerRow(base))).not.toContain("rejectedAtPatch");
  });
  test("a reviewer with no findings has null share upheld", () => {
    const row = toReviewerRow({ ...base, returned: 0, survived: 0, posted: 0 });
    expect(row.shareUpheld.ratio).toBeNull();
    expect(row.findingsPerPass).toBe(0);
  });
});
