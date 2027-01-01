/**
 * metrics/src/lib/sibling-usefulness.unit.test.ts
 * Pure aggregation of review-pass sibling usage into the per-repo usefulness
 * figures. Fixtures only; no I/O.
 */

import { describe, expect, test } from "bun:test";
import {
  type AdvisoryFindingInput,
  aggregateSiblingUsefulness,
  nearestRank,
  type SiblingUsageInput,
} from "./sibling-usefulness.ts";

function usage(over: Partial<SiblingUsageInput> = {}): SiblingUsageInput {
  return {
    prRecordId: "pr1",
    passKey: "commit:a",
    repo: "o/a",
    reviewerType: "code",
    siblingsOffered: [],
    siblingsOpened: [],
    privateScanStatus: null,
    privateScanMs: null,
    ...over,
  };
}

function finding(
  over: Partial<AdvisoryFindingInput> = {},
): AdvisoryFindingInput {
  return {
    prRecordId: "pr1",
    passKey: "commit:a",
    repo: "o/a",
    reviewers: ["code"],
    verification: "verified",
    ...over,
  };
}

describe("nearestRank", () => {
  test("is 0 for no values and picks the nearest rank otherwise", () => {
    expect(nearestRank([], 95)).toBe(0);
    expect(nearestRank([5], 50)).toBe(5);
    const v = Array.from({ length: 20 }, (_, i) => (i + 1) * 10);
    expect(nearestRank(v, 50)).toBe(100);
    expect(nearestRank(v, 95)).toBe(190);
  });
});

describe("aggregateSiblingUsefulness", () => {
  test("an empty window is all zeros with no repos", () => {
    const r = aggregateSiblingUsefulness([], []);
    expect(r.repos).toEqual([]);
    expect(r.total).toEqual({
      reviewsWithSiblingsOffered: 0,
      reviewsWithSiblingOpened: 0,
      advisoryFindings: 0,
      advisoryVerified: 0,
      verifiedShare: 0,
      advisoryNotRaisedBySameRepo: 0,
      scan: { statusCounts: {}, durationMs: { p50: 0, p95: 0 } },
    });
  });

  test("counts each pass once however many reviewer rows it has", () => {
    const rows = [
      usage({ siblingsOffered: ["o/s"], reviewerType: "code" }),
      usage({ siblingsOffered: ["o/s"], reviewerType: "spec" }),
      usage({ passKey: "commit:b", siblingsOffered: [] }),
    ];
    const r = aggregateSiblingUsefulness(rows, []);
    expect(r.total.reviewsWithSiblingsOffered).toBe(1);
    expect(r.total.reviewsWithSiblingOpened).toBe(0);
  });

  test("a pass counts as opened when any reviewer opened a sibling", () => {
    const rows = [
      usage({ siblingsOffered: ["o/s"] }),
      usage({
        reviewerType: "spec",
        siblingsOffered: ["o/s"],
        siblingsOpened: ["o/s"],
      }),
    ];
    const r = aggregateSiblingUsefulness(rows, []);
    expect(r.total.reviewsWithSiblingsOffered).toBe(1);
    expect(r.total.reviewsWithSiblingOpened).toBe(1);
  });

  test("advisory findings: verified share and the not-raised-by-same-repo count", () => {
    const rows = [
      usage({
        reviewerType: "sib",
        siblingsOffered: ["o/s"],
        siblingsOpened: ["o/s"],
      }),
      usage({ reviewerType: "code", siblingsOffered: ["o/s"] }),
    ];
    const findings = [
      finding({ reviewers: ["sib"], verification: "verified" }),
      finding({ reviewers: ["sib", "code"], verification: "verified" }),
      finding({ reviewers: ["sib"], verification: "dropped" }),
      finding({ reviewers: ["sib"], verification: "unverified" }),
      finding({ reviewers: [], verification: "verified" }),
    ];
    const r = aggregateSiblingUsefulness(rows, findings);
    expect(r.total.advisoryFindings).toBe(5);
    expect(r.total.advisoryVerified).toBe(3);
    expect(r.total.verifiedShare).toBe(0.6);
    // Only the findings raised solely by a reviewer that opened a sibling.
    expect(r.total.advisoryNotRaisedBySameRepo).toBe(3);
  });

  test("a finding whose pass has no reviewer rows is never counted as sibling-only", () => {
    const r = aggregateSiblingUsefulness(
      [],
      [finding({ passKey: "commit:zz", reviewers: ["sib"] })],
    );
    expect(r.total.advisoryFindings).toBe(1);
    expect(r.total.advisoryNotRaisedBySameRepo).toBe(0);
  });

  test("scan statuses are counted per pass, with median and p95 duration", () => {
    const rows: SiblingUsageInput[] = [];
    for (let i = 1; i <= 20; i++) {
      // Two reviewer rows per pass repeat the same pass-level scan fields.
      for (const reviewerType of ["code", "spec"]) {
        rows.push(
          usage({
            passKey: `commit:${i}`,
            reviewerType,
            privateScanStatus: i <= 15 ? "clean" : "timeout",
            privateScanMs: i * 10,
          }),
        );
      }
    }
    rows.push(usage({ passKey: "commit:none" }));
    const { scan } = aggregateSiblingUsefulness(rows, []).total;
    expect(scan.statusCounts).toEqual({ clean: 15, timeout: 5 });
    expect(scan.durationMs).toEqual({ p50: 100, p95: 190 });
  });

  test("skipped passes are counted by status but left out of the duration percentiles", () => {
    const rows: SiblingUsageInput[] = [
      usage({
        passKey: "commit:a",
        privateScanStatus: "unchanged",
        privateScanMs: 500,
      }),
      usage({
        passKey: "commit:b",
        privateScanStatus: "skipped",
        privateScanMs: 0,
      }),
      usage({
        passKey: "commit:c",
        privateScanStatus: "skipped",
        privateScanMs: 1,
      }),
    ];
    const { scan } = aggregateSiblingUsefulness(rows, []).total;
    expect(scan.statusCounts).toEqual({ unchanged: 1, skipped: 2 });
    expect(scan.durationMs).toEqual({ p50: 500, p95: 500 });
  });

  test("not_recorded passes are counted by status but add no scan time", () => {
    const rows: SiblingUsageInput[] = [
      usage({
        passKey: "commit:a",
        privateScanStatus: "unchanged",
        privateScanMs: 500,
      }),
      usage({ passKey: "commit:b", privateScanStatus: "not_recorded" }),
      usage({
        passKey: "commit:c",
        privateScanStatus: "not_recorded",
        privateScanMs: 9000,
      }),
    ];
    const { scan } = aggregateSiblingUsefulness(rows, []).total;
    expect(scan.statusCounts).toEqual({ unchanged: 1, not_recorded: 2 });
    expect(scan.durationMs).toEqual({ p50: 500, p95: 500 });
  });

  test("groups per repo, sorted by repo, and the total sums them", () => {
    const rows = [
      usage({ repo: "o/b", siblingsOffered: ["o/s"] }),
      usage({
        repo: "o/a",
        prRecordId: "pr2",
        siblingsOffered: ["o/s"],
        siblingsOpened: ["o/s"],
        privateScanStatus: "clean",
        privateScanMs: 40,
      }),
    ];
    const findings = [finding({ repo: "o/c", reviewers: ["x"] })];
    const r = aggregateSiblingUsefulness(rows, findings);
    expect(r.repos.map((x) => x.repo)).toEqual(["o/a", "o/b", "o/c"]);
    expect(r.repos[0]).toMatchObject({
      repo: "o/a",
      reviewsWithSiblingsOffered: 1,
      reviewsWithSiblingOpened: 1,
    });
    expect(r.repos[1]?.reviewsWithSiblingOpened).toBe(0);
    expect(r.repos[2]?.advisoryFindings).toBe(1);
    expect(r.total.reviewsWithSiblingsOffered).toBe(2);
    expect(r.total.advisoryFindings).toBe(1);
    expect(r.total.scan.statusCounts).toEqual({ clean: 1 });
  });

  test("the same passKey on two PRs is two passes", () => {
    const rows = [
      usage({ prRecordId: "pr1", siblingsOffered: ["o/s"] }),
      usage({ prRecordId: "pr2", siblingsOffered: ["o/s"] }),
    ];
    expect(
      aggregateSiblingUsefulness(rows, []).total.reviewsWithSiblingsOffered,
    ).toBe(2);
  });
});
