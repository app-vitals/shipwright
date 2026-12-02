/**
 * Unit tests for plugins/shipwright/scripts/test-readiness-metrics.ts
 */
import { describe, expect, it } from "bun:test";
import {
  assembleSuiteMetrics,
  DEFAULT_SUITE_BUDGET_SECONDS,
  parseCliInput,
} from "./test-readiness-metrics";

const fixture = {
  suiteWallSeconds: 312.5,
  suiteBudgetSeconds: 600,
  cleanCheckoutPassed: true,
  coverageGateVerdict: "READY",
};

describe("assembleSuiteMetrics", () => {
  it("assembles four finite numbers from a fixture result", () => {
    const m = assembleSuiteMetrics(fixture);
    expect(m).toEqual({
      suite_wall_seconds: 312.5,
      suite_budget_seconds: 600,
      clean_checkout_pass: 1,
      coverage_gate_pass: 1,
    });
    for (const v of Object.values(m)) expect(Number.isFinite(v)).toBe(true);
  });

  it("defaults the budget to 900 seconds", () => {
    expect(DEFAULT_SUITE_BUDGET_SECONDS).toBe(900);
    expect(
      assembleSuiteMetrics({ ...fixture, suiteBudgetSeconds: undefined })
        .suite_budget_seconds,
    ).toBe(900);
    expect(
      assembleSuiteMetrics({ ...fixture, suiteBudgetSeconds: Number.NaN })
        .suite_budget_seconds,
    ).toBe(900);
  });

  it("maps a failed clean checkout to 0", () => {
    expect(
      assembleSuiteMetrics({ ...fixture, cleanCheckoutPassed: false })
        .clean_checkout_pass,
    ).toBe(0);
  });

  it("maps non-READY and missing verdicts to 0", () => {
    for (const v of [null, "", "BLOCKED: line coverage not reporting"]) {
      expect(
        assembleSuiteMetrics({ ...fixture, coverageGateVerdict: v })
          .coverage_gate_pass,
      ).toBe(0);
    }
  });

  it("throws on unmeasured or non-finite wall time", () => {
    for (const w of [Number.NaN, Infinity, -Infinity, -1]) {
      expect(() =>
        assembleSuiteMetrics({ ...fixture, suiteWallSeconds: w }),
      ).toThrow();
    }
    expect(() =>
      assembleSuiteMetrics({
        ...fixture,
        suiteWallSeconds: undefined as unknown as number,
      }),
    ).toThrow();
  });
});

describe("parseCliInput", () => {
  it("parses a JSON object and rejects non-objects", () => {
    expect(parseCliInput('{"suiteWallSeconds":1}').suiteWallSeconds).toBe(1);
    expect(() => parseCliInput("nope")).toThrow();
    expect(() => parseCliInput("[]")).toThrow();
  });
});
