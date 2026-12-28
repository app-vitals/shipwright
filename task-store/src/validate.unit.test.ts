import { describe, expect, it } from "bun:test";
import {
  causedByPrError,
  normalizeHandoffFields,
  normalizePr,
} from "./validate.ts";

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

describe("causedByPrError", () => {
  it("accepts org/repo#number", () => {
    expect(causedByPrError("org/repo#12")).toBeNull();
    expect(causedByPrError("org/re.po-x#7")).toBeNull();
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
  });
});

describe("normalizeHandoffFields", () => {
  it("accepts the reviewer's spellings of result and stores the canonical form", () => {
    const body: Record<string, unknown> = {
      specComplianceResult: [
        { criterion: "a", result: "MET" },
        { criterion: "b", result: "Partial" },
        { criterion: "c", result: "NOT MET" },
        { criterion: "d", result: "not-met" },
        { criterion: "e", result: "not_met" },
      ],
    };
    expect(normalizeHandoffFields(body)).toEqual([]);
    expect(
      (body.specComplianceResult as { result: string }[]).map((e) => e.result),
    ).toEqual(["met", "partial", "not_met", "not_met", "not_met"]);
  });

  it("drops a malformed field and names it with a reason", () => {
    const body: Record<string, unknown> = {
      status: "pr_open",
      specComplianceResult: "MET",
      ciGateResult: 5,
      docsSkipReason: { a: 1 },
    };
    const ignored = normalizeHandoffFields(body);
    expect(ignored.map((i) => i.field).sort()).toEqual([
      "ciGateResult",
      "docsSkipReason",
      "specComplianceResult",
    ]);
    for (const i of ignored) expect(i.reason.length).toBeGreaterThan(0);
    expect(body).toEqual({ status: "pr_open" });
  });

  it("ignores an array with an unknown result or bad entry as a whole", () => {
    for (const bad of [
      [
        { criterion: "a", result: "met" },
        { criterion: "b", result: "maybe" },
      ],
      [{ result: "met" }],
      [null],
      { criterion: "a", result: "met" },
    ]) {
      const body: Record<string, unknown> = { specComplianceResult: bad };
      expect(normalizeHandoffFields(body)).toHaveLength(1);
      expect("specComplianceResult" in body).toBe(false);
    }
  });

  it("leaves valid values, null and absent fields alone", () => {
    const body: Record<string, unknown> = {
      specComplianceResult: null,
      ciGateResult: "passed",
    };
    expect(normalizeHandoffFields(body)).toEqual([]);
    expect(body).toEqual({
      specComplianceResult: null,
      ciGateResult: "passed",
    });
  });
});
