/**
 * metrics/src/lib/perfect-pr.unit.test.ts
 * Unit: rate, anchor and weekly bucket helpers for the perfect-PR route.
 */

import { describe, expect, test } from "bun:test";
import {
  aggregatePerfectPrs,
  passRate,
  qualityPrAnchor,
  weeksInRange,
} from "./perfect-pr.ts";

const weekOf = (ts: string) => {
  // Monday-anchored UTC week, enough for the unit cases below.
  const d = new Date(ts);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};

describe("passRate", () => {
  test("pass over pass plus miss; null when nothing is known", () => {
    expect(passRate(3, 1)).toBe(0.75);
    expect(passRate(0, 0)).toBeNull();
    expect(passRate(0, 2)).toBe(0);
  });
});

describe("qualityPrAnchor", () => {
  test("merged PRs anchor on merge time, closed-without-merge on evaluation time", () => {
    expect(
      qualityPrAnchor({
        verdictOutcome: "perfect",
        mergedAt: "2026-06-09T00:00:00Z",
        verdictEvaluatedAt: "2026-06-10T00:00:00Z",
      }),
    ).toBe("2026-06-09T00:00:00Z");
    expect(
      qualityPrAnchor({
        verdictOutcome: "closed_without_merge",
        mergedAt: null,
        verdictEvaluatedAt: "2026-06-10T00:00:00Z",
      }),
    ).toBe("2026-06-10T00:00:00Z");
  });

  test("no verdict or no usable time gives null", () => {
    expect(qualityPrAnchor({ verdictOutcome: null })).toBeNull();
    expect(qualityPrAnchor({ verdictOutcome: "perfect" })).toBeNull();
  });
});

describe("weeksInRange", () => {
  test("one bucket per week, first to last, no gaps", () => {
    expect(
      weeksInRange("2026-06-01T07:00:00Z", "2026-06-23T12:00:00Z", weekOf),
    ).toEqual(["2026-06-01", "2026-06-08", "2026-06-15", "2026-06-22"]);
  });
  test("a range inside one week is one bucket", () => {
    expect(
      weeksInRange("2026-06-02T00:00:00Z", "2026-06-03T00:00:00Z", weekOf),
    ).toEqual(["2026-06-01"]);
  });
});

const win = { from: "2026-06-01T00:00:00Z", to: "2026-06-30T00:00:00Z" };
const pr = (over: Record<string, unknown>) => ({
  id: "x",
  origin: "shipwright",
  state: "merged",
  mergedAt: "2026-06-09T00:00:00Z",
  verdictOutcome: "perfect",
  verdictCommits: "pass",
  verdictCi: "pass",
  verdictReview: "pass",
  ...over,
});

describe("aggregatePerfectPrs", () => {
  test("blank is in neither numerator nor denominator; unknown is never counted", () => {
    const r = aggregatePerfectPrs(
      [
        pr({ id: "a" }),
        pr({ id: "b", verdictOutcome: "missed", verdictCi: "miss" }),
        pr({
          id: "c",
          verdictOutcome: "blank",
          verdictCommits: "unknown",
          verdictCi: "pass",
          verdictReview: "pass",
        }),
      ] as never,
      { ...win, weekOf },
    );
    expect(r.headline).toEqual({ perfect: 1, missed: 1, final: 2, rate: 0.5 });
    expect(r.blank).toBe(1);
    expect(r.parts.commits).toMatchObject({ pass: 2, miss: 0, unknown: 1 });
    expect(r.parts.commits.rate).toBe(1);
    expect(r.parts.ci).toMatchObject({ pass: 2, miss: 1, unknown: 0 });
  });

  test("non-Shipwright origin and out-of-range PRs are excluded", () => {
    const r = aggregatePerfectPrs(
      [
        pr({ id: "a" }),
        pr({ id: "b", origin: "human" }),
        pr({ id: "c", mergedAt: "2026-01-01T00:00:00Z" }),
      ] as never,
      { ...win, weekOf },
    );
    expect(r.headline.perfect).toBe(1);
    expect(r.headline.final).toBe(1);
  });

  test("closed-without-merge counted, bucketed by evaluation time, outside the headline", () => {
    const r = aggregatePerfectPrs(
      [
        pr({
          id: "a",
          state: "closed",
          mergedAt: null,
          verdictOutcome: "closed_without_merge",
          verdictCommits: null,
          verdictEvaluatedAt: "2026-06-17T00:00:00Z",
        }),
      ] as never,
      { ...win, weekOf },
    );
    expect(r.closedWithoutMerge).toBe(1);
    expect(r.headline).toEqual({ perfect: 0, missed: 0, final: 0, rate: null });
    expect(r.parts.commits.unknown).toBe(0);
    const wk = r.trend.weeks.find((w) => w.week === "2026-06-15");
    expect(wk?.closedWithoutMerge).toBe(1);
  });

  test("weekly buckets: merged PR in its merge week, one bucket per week, releases empty", () => {
    const r = aggregatePerfectPrs(
      [
        pr({ id: "a", mergedAt: "2026-06-09T00:00:00Z" }),
        pr({
          id: "b",
          mergedAt: "2026-06-10T00:00:00Z",
          verdictOutcome: "missed",
        }),
      ] as never,
      { ...win, weekOf },
    );
    expect(r.trend.weeks.map((w) => w.week)).toEqual([
      "2026-06-01",
      "2026-06-08",
      "2026-06-15",
      "2026-06-22",
      "2026-06-29",
    ]);
    expect(r.trend.weeks[1]).toMatchObject({ perfect: 1, final: 2 });
    expect(r.trend.weeks[0]).toMatchObject({ perfect: 0, final: 0 });
    expect(r.trend.releases).toEqual([]);
  });

  test("strict figure: known-perfect out of known among final merged PRs", () => {
    const r = aggregatePerfectPrs(
      [
        pr({ id: "a", strictPerfect: true }),
        pr({ id: "b", strictPerfect: false }),
        pr({ id: "c", strictPerfect: null }),
        pr({ id: "d", verdictOutcome: "missed", strictPerfect: false }),
      ] as never,
      { ...win, weekOf },
    );
    expect(r.strict).toEqual({ perfect: 1, known: 3, rate: 1 / 3 });
  });
});

describe("daily grouping", () => {
  test("weeksInRange with a 1-day step yields every day, no gaps", () => {
    const dayOf = (ts: string) => ts.slice(0, 10);
    expect(
      weeksInRange(
        "2026-12-16T08:00:00.000Z",
        "2026-12-17T07:59:59.999Z",
        dayOf,
        1,
      ),
    ).toEqual(["2026-12-16", "2026-12-17"]);
  });

  test("aggregatePerfectPrs buckets by the given function and reports the grouping", () => {
    const r = aggregatePerfectPrs([], {
      from: "2026-12-16T08:00:00.000Z",
      to: "2026-12-17T07:59:59.999Z",
      weekOf: (ts) => ts.slice(0, 10),
      groupBy: "day",
    });
    expect(r.trend.groupBy).toBe("day");
    expect(r.trend.weeks.map((w) => w.week)).toEqual([
      "2026-12-16",
      "2026-12-17",
    ]);
  });
});
