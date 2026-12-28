/**
 * metrics/src/lib/compare.unit.test.ts
 * Unit: previous-period shifting and change maths for `compare=previous`.
 */

import { describe, expect, test } from "bun:test";
import { changeOf, compareFigures, previousPeriod } from "./compare.ts";

describe("previousPeriod", () => {
  test("a 7-day range maps to the 7 days immediately before", () => {
    expect(previousPeriod("2026-12-12", "2026-12-18")).toEqual({
      from: "2026-12-05",
      to: "2026-12-11",
    });
  });

  test("a single day maps to the day before", () => {
    expect(previousPeriod("2026-12-18", "2026-12-18")).toEqual({
      from: "2026-12-17",
      to: "2026-12-17",
    });
  });

  test("crosses month and year boundaries", () => {
    expect(previousPeriod("2027-01-01", "2027-01-10")).toEqual({
      from: "2026-12-22",
      to: "2026-12-31",
    });
  });

  test("handles a leap day", () => {
    expect(previousPeriod("2028-03-01", "2028-03-03")).toEqual({
      from: "2028-02-27",
      to: "2028-02-29",
    });
  });

  test("the previous period has the same length as the current one", () => {
    const p = previousPeriod("2026-09-20", "2026-12-18");
    const days = (a: string, b: string) =>
      Math.round(
        (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) /
          86_400_000,
      ) + 1;
    expect(days(p.from, p.to)).toBe(days("2026-09-20", "2026-12-18"));
    expect(p.to).toBe("2026-09-19");
  });
});

describe("changeOf", () => {
  test("absolute and relative percent change", () => {
    expect(changeOf(15, 10)).toEqual({ absolute: 5, relative: 50 });
    expect(changeOf(5, 10)).toEqual({ absolute: -5, relative: -50 });
  });

  test("relative is omitted when the base is zero", () => {
    const c = changeOf(4, 0);
    expect(c).toEqual({ absolute: 4 });
    expect("relative" in c).toBe(false);
    expect(changeOf(0, 0)).toEqual({ absolute: 0 });
  });

  test("no change is zero and zero", () => {
    expect(changeOf(7, 7)).toEqual({ absolute: 0, relative: 0 });
  });

  test("relative of a negative base uses its magnitude", () => {
    expect(changeOf(-5, -10)).toEqual({ absolute: 5, relative: 50 });
  });

  test("rounds to two decimals", () => {
    expect(changeOf(1, 3).relative).toBe(-66.67);
    expect(changeOf(2, 3).relative).toBe(-33.33);
    expect(changeOf(0.3, 0.1).absolute).toBe(0.2);
  });

  test("a null side leaves the change null", () => {
    expect(changeOf(null, 3)).toEqual({ absolute: null });
    expect(changeOf(3, null)).toEqual({ absolute: null });
    expect(changeOf(null, null)).toEqual({ absolute: null });
  });
});

describe("compareFigures", () => {
  test("changes only the named numeric figures", () => {
    const change = compareFigures(
      { a: 10, b: 2, rate: 50, skip: "x", nope: 1 },
      { a: 5, b: 0, rate: null, skip: "y", nope: 1 },
      ["a", "b", "rate", "skip"],
    );
    expect(change).toEqual({
      a: { absolute: 5, relative: 100 },
      b: { absolute: 2 },
      rate: { absolute: null },
    });
  });
});
