import { describe, expect, it } from "bun:test";
import {
  effectiveRank,
  lowAgingDays,
  normalizePriority,
  PRIORITIES,
} from "./priority.ts";

describe("normalizePriority", () => {
  it.each([
    ["urgent", "high"],
    ["critical", "high"],
    ["high", "high"],
    ["HIGH", "high"],
    ["low", "low"],
    [" Low ", "low"],
    ["medium", "medium"],
    ["normal", "medium"],
    ["3", "medium"],
    ["", "medium"],
    [null, "medium"],
    [undefined, "medium"],
    [3, "medium"],
  ])("%p -> %p", (input, expected) => {
    expect(normalizePriority(input) as string).toBe(expected as string);
  });

  it("exposes low|medium|high", () => {
    expect([...PRIORITIES]).toEqual(["low", "medium", "high"]);
  });
});

describe("lowAgingDays", () => {
  it("defaults to 7", () => {
    expect(lowAgingDays({})).toBe(7);
  });
  it("reads the env var", () => {
    expect(lowAgingDays({ SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS: "3" })).toBe(3);
  });
  it("falls back on invalid or negative", () => {
    expect(lowAgingDays({ SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS: "abc" })).toBe(7);
    expect(lowAgingDays({ SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS: "-1" })).toBe(7);
  });
});

describe("effectiveRank", () => {
  const now = new Date("2026-12-08T00:00:00.000Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const DAY = 86_400_000;

  it("orders low < medium < high when fresh", () => {
    const c = ago(0);
    expect(effectiveRank("low", c, now, 7)).toBeLessThan(
      effectiveRank("medium", c, now, 7),
    );
    expect(effectiveRank("medium", c, now, 7)).toBeLessThan(
      effectiveRank("high", c, now, 7),
    );
  });

  it("low stays low just under N days", () => {
    expect(effectiveRank("low", ago(7 * DAY - 1), now, 7)).toBe(
      effectiveRank("low", ago(0), now, 7),
    );
  });

  it("low ages to medium at exactly N days and beyond", () => {
    const medium = effectiveRank("medium", ago(0), now, 7);
    expect(effectiveRank("low", ago(7 * DAY), now, 7)).toBe(medium);
    expect(effectiveRank("low", ago(100 * DAY), now, 7)).toBe(medium);
  });

  it("honours a custom threshold", () => {
    const medium = effectiveRank("medium", ago(0), now, 7);
    expect(effectiveRank("low", ago(2 * DAY), now, 2)).toBe(medium);
  });

  it("high never ages and medium never exceeds medium", () => {
    const high = effectiveRank("high", ago(0), now, 7);
    expect(effectiveRank("high", ago(365 * DAY), now, 7)).toBe(high);
    expect(effectiveRank("medium", ago(365 * DAY), now, 7)).toBeLessThan(high);
  });

  it("normalizes legacy values and accepts ISO strings", () => {
    expect(effectiveRank("urgent", ago(0).toISOString(), now, 7)).toBe(
      effectiveRank("high", ago(0), now, 7),
    );
  });
});
