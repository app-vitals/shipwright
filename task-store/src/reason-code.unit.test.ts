import { describe, expect, it } from "bun:test";
import {
  deriveReasonCode,
  GENERIC_REASON_CODES,
  parseMainRedGroupKey,
  resolverFor,
  SEEDED_REASON_CODES,
} from "./reason-code";

describe("deriveReasonCode", () => {
  it("has 20 pattern rows and 12 generic codes", () => {
    expect(SEEDED_REASON_CODES.length).toBe(21);
    expect(Object.keys(GENERIC_REASON_CODES).length).toBe(12);
  });

  for (const row of SEEDED_REASON_CODES) {
    it(`maps the ${row.code} sample to ${row.code}`, () => {
      expect(deriveReasonCode(row.sample)).toBe(row.code);
    });
  }

  it("takes the first row when two match", () => {
    expect(
      deriveReasonCode("main_red: x @ y is failing z — Post-merge CI failed"),
    ).toBe("main_red");
    expect(deriveReasonCode("Squash merge failed — merge-conflict")).toBe(
      "squash_merge_failed",
    );
  });

  it("is case-sensitive", () => {
    expect(deriveReasonCode("MAIN_RED: x @ y is failing z")).toBe(
      "unclassified",
    );
    expect(deriveReasonCode("post-merge ci failed")).toBe("unclassified");
  });

  it("classifies a reason-bearing skip auto-block as skip_spin", () => {
    expect(
      deriveReasonCode("Auto-blocked after 3 consecutive skips: no-progress"),
    ).toBe("skip_spin");
  });

  it("requires the prefix, not just the substring, for prefixed rows", () => {
    expect(deriveReasonCode("note: main_red: x")).toBe("unclassified");
    expect(deriveReasonCode("Auto-blocked after 3 retries")).toBe(
      "unclassified",
    );
    expect(deriveReasonCode("x Auto-blocked after 3 consecutive skips")).toBe(
      "unclassified",
    );
  });

  it("maps unmatched text to unclassified and blank to none", () => {
    expect(deriveReasonCode("something odd")).toBe("unclassified");
    expect(deriveReasonCode("")).toBe("none");
    expect(deriveReasonCode("   ")).toBe("none");
    expect(deriveReasonCode(null)).toBe("none");
    expect(deriveReasonCode(undefined)).toBe("none");
  });

  it("lets an explicit code win over parsing", () => {
    expect(
      deriveReasonCode("main_red: x @ y is failing z", "needs_decision"),
    ).toBe("needs_decision");
    expect(deriveReasonCode("", "orphaned")).toBe("orphaned");
    expect(deriveReasonCode("main_red: x @ y is failing z", "")).toBe(
      "main_red",
    );
  });
});

describe("resolverFor", () => {
  it("returns the table resolver for seeded and generic codes", () => {
    expect(resolverFor("main_red")).toBe("either");
    expect(resolverFor("ci_flaky")).toBe("automation");
    expect(resolverFor("external_ci")).toBe("human");
    expect(resolverFor("orphaned")).toBe("automation");
    for (const row of SEEDED_REASON_CODES)
      expect(resolverFor(row.code)).toBe(row.resolver);
    for (const [code, r] of Object.entries(GENERIC_REASON_CODES))
      expect(resolverFor(code)).toBe(r);
  });

  it("returns unknown for unseeded and unclassified codes", () => {
    expect(resolverFor("brand_new_code")).toBe("unknown");
    expect(resolverFor("unclassified")).toBe("unknown");
    expect(resolverFor("none")).toBe("unknown");
  });
});

describe("parseMainRedGroupKey", () => {
  it("returns the base commit and failing check", () => {
    expect(
      parseMainRedGroupKey("main_red: main @ abc1234 is failing build, test"),
    ).toEqual({
      baseCommit: "abc1234",
      check: "build, test",
    });
  });

  it("returns null for text without both parts", () => {
    expect(parseMainRedGroupKey("main_red: main is red")).toBeNull();
    expect(
      parseMainRedGroupKey("main_red: main @ abc1234 is failing "),
    ).toBeNull();
    expect(parseMainRedGroupKey("external_ci: a @ b is failing c")).toBeNull();
    expect(parseMainRedGroupKey("")).toBeNull();
    expect(parseMainRedGroupKey(null)).toBeNull();
  });
});
