import { describe, expect, test } from "bun:test";
import { validateProposedPattern } from "./validate-proposed-pattern.ts";

const SAMPLE = {
  id: "single-retry-helper",
  kind: "enforce",
  description: "Retry with backoff lives only in src/lib/http",
  canonical_home: "src/lib/http",
  detector: {
    type: "single-home",
    symbol: "retryWithBackoff",
    home: "src/lib/http/**",
  },
  paths: ["src/**"],
};

describe("validateProposedPattern", () => {
  test("accepts a well-formed proposal", () => {
    expect(validateProposedPattern(SAMPLE)).toEqual({
      valid: true,
      errors: [],
    });
  });

  test("rejects an unknown field and a bad kind, naming each", () => {
    const r = validateProposedPattern({ ...SAMPLE, kind: "nope", extra: 1 });
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes("kind"))).toBe(true);
    expect(r.errors.some((e) => e.includes("extra"))).toBe(true);
  });

  test("rejects a proposal missing required fields", () => {
    const r = validateProposedPattern({ id: "x" });
    expect(r.valid).toBe(false);
  });

  test("rejects a non-mapping", () => {
    expect(validateProposedPattern("x").valid).toBe(false);
    expect(validateProposedPattern(null).valid).toBe(false);
  });
});
