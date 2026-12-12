import { describe, expect, it } from "bun:test";
import { causedByPrError, normalizePr, parseCausedByPr } from "./validate.ts";

describe("normalizePr", () => {
  it("passes undefined and null through", () => {
    expect(normalizePr(undefined)).toEqual({ ok: true, value: undefined });
    expect(normalizePr(null)).toEqual({ ok: true, value: null });
  });
  it("accepts integers and integer strings", () => {
    expect(normalizePr(12)).toEqual({ ok: true, value: 12 });
    expect(normalizePr(2147483647)).toEqual({ ok: true, value: 2147483647 });
    expect(normalizePr("12")).toEqual({ ok: true, value: 12 });
  });
  it("extracts the number from a github pull URL", () => {
    expect(
      normalizePr("https://github.com/app-vitals/shipwright/pull/6296"),
    ).toEqual({ ok: true, value: 6296 });
  });
  it.each([
    "abc",
    "",
    "1.5",
    0,
    -1,
    1.5,
    Number.NaN,
    "https://github.com/a/b/pull/x",
    2147483648,
    "99999999999",
    "https://github.com/a/b/pull/99999999999",
    {},
    [[]],
  ])("rejects %p", (v) => {
    const r = normalizePr(
      Array.isArray(v) && v.length === 1 && Array.isArray(v[0]) ? [] : v,
    );
    expect(r.ok).toBe(false);
  });
});

describe("causedByPrError / parseCausedByPr", () => {
  it("accepts org/repo#number", () => {
    expect(causedByPrError("org/repo#12")).toBeNull();
    expect(parseCausedByPr("org/re.po-x#7")).toEqual({
      repo: "org/re.po-x",
      prNumber: 7,
    });
  });

  it("rejects malformed values with a message naming the format", () => {
    for (const bad of [
      "org/repo",
      "org/repo#0",
      "x#1",
      "org/repo#1a",
      5,
      null,
    ]) {
      expect(causedByPrError(bad)).toContain("org/repo#number");
    }
    expect(parseCausedByPr("nope")).toBeNull();
  });
});
