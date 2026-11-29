/**
 * admin/src/coding/ab-verdict.unit.test.ts
 * Unit tests for the A/B minimum-sample + MDE verdict helper.
 */

import { describe, expect, it } from "bun:test";
import {
  type AbArmSample,
  type AbMetricName,
  computeAbVerdict,
  MIN_RUNS_PER_ARM,
} from "./ab-verdict.ts";

const NAMES: AbMetricName[] = [
  "adherenceRate",
  "patchCycles",
  "turns",
  "contextTokens",
  "costUsd",
];

/** n values alternating base-d and base+d: mean = base, nonzero variance. */
const spread = (n: number, base: number, d = 1) =>
  Array.from({ length: n }, (_, i) => (i % 2 === 0 ? base - d : base + d));

const arm = (n: number, adherent: number, base: number): AbArmSample => ({
  runs: n,
  adherentRuns: adherent,
  patchCycles: spread(n, base),
  turns: spread(n, base * 10, 2),
  contextTokens: spread(n, base * 1000, 50),
  costUsd: spread(n, base, 0.2),
});

describe("computeAbVerdict sample gate", () => {
  it("is insufficient-data on every metric at 19 runs in either arm", () => {
    for (const [d, a] of [
      [arm(19, 19, 5), arm(40, 40, 5)],
      [arm(40, 40, 5), arm(19, 19, 5)],
    ] as const) {
      const r = computeAbVerdict(d, a);
      for (const n of NAMES) {
        expect(r.metrics[n].verdict).toBe("insufficient-data");
      }
    }
  });

  it("opens the gate at exactly 20 runs per arm", () => {
    expect(MIN_RUNS_PER_ARM).toBe(20);
    const r = computeAbVerdict(arm(20, 20, 5), arm(20, 20, 5));
    for (const n of NAMES) {
      expect(r.metrics[n].verdict).toBe("no-regression-detected-within-MDE");
    }
  });

  it("gates a metric on its own contributing values, not just run count", () => {
    const d = arm(30, 30, 5);
    const a = { ...arm(30, 30, 5), turns: spread(19, 50, 2) };
    const r = computeAbVerdict(d, a);
    expect(r.metrics.turns.verdict).toBe("insufficient-data");
    expect(r.metrics.costUsd.verdict).toBe("no-regression-detected-within-MDE");
  });

  it("handles empty arms", () => {
    const empty = arm(0, 0, 5);
    const r = computeAbVerdict(empty, empty);
    for (const n of NAMES) {
      expect(r.metrics[n].verdict).toBe("insufficient-data");
      expect(r.metrics[n].change).toBeNull();
    }
  });
});

describe("computeAbVerdict proportion verdict", () => {
  it("flags a significant 20-point adherence drop as regression", () => {
    const r = computeAbVerdict(arm(100, 90, 5), arm(100, 70, 5));
    expect(r.metrics.adherenceRate.verdict).toBe("regression");
    expect(r.metrics.adherenceRate.change).toBeCloseTo(-0.2, 10);
  });

  it("flags a significant adherence gain as improvement", () => {
    const r = computeAbVerdict(arm(100, 60, 5), arm(100, 90, 5));
    expect(r.metrics.adherenceRate.verdict).toBe("improvement");
  });

  it("does not call a drop at the bar regression when it is not significant", () => {
    // 10 points down with n=20 per arm is well inside the noise.
    const r = computeAbVerdict(arm(20, 18, 5), arm(20, 16, 5));
    expect(r.metrics.adherenceRate.verdict).toBe(
      "no-regression-detected-within-MDE",
    );
  });

  it("does not call a significant drop below the bar a regression", () => {
    const r = computeAbVerdict(arm(2000, 1900, 5), arm(2000, 1860, 5));
    expect(r.metrics.adherenceRate.change).toBeCloseTo(-0.02, 10);
    expect(r.metrics.adherenceRate.verdict).toBe(
      "no-regression-detected-within-MDE",
    );
  });

  it("reports a nonzero MDE when both arms are all-adherent or all-failing", () => {
    for (const hits of [0, 25]) {
      const r = computeAbVerdict(arm(25, hits, 5), arm(25, hits, 5));
      expect(r.metrics.adherenceRate.mde).toBeGreaterThan(0);
      expect(r.metrics.adherenceRate.verdict).toBe(
        "no-regression-detected-within-MDE",
      );
    }
  });
});

describe("computeAbVerdict relative-change verdicts", () => {
  it("flags a significant +30% turns increase as regression", () => {
    const r = computeAbVerdict(arm(30, 30, 5), {
      ...arm(30, 30, 5),
      turns: spread(30, 65, 2),
    });
    expect(r.metrics.turns.verdict).toBe("regression");
    expect(r.metrics.turns.change).toBeCloseTo(0.3, 10);
  });

  it("flags a significant decrease as improvement", () => {
    const r = computeAbVerdict(arm(30, 30, 5), {
      ...arm(30, 30, 5),
      costUsd: spread(30, 3, 0.2),
    });
    expect(r.metrics.costUsd.verdict).toBe("improvement");
  });

  it("does not flag a significant increase below the +20% bar", () => {
    const r = computeAbVerdict(arm(30, 30, 5), {
      ...arm(30, 30, 5),
      contextTokens: spread(30, 5500, 50),
    });
    expect(r.metrics.contextTokens.change).toBeCloseTo(0.1, 10);
    expect(r.metrics.contextTokens.verdict).toBe(
      "no-regression-detected-within-MDE",
    );
  });

  it("treats a noisy +25% change as within the MDE, not a regression", () => {
    const r = computeAbVerdict(arm(20, 20, 5), {
      ...arm(20, 20, 5),
      turns: spread(20, 62.5, 60),
    });
    expect(r.metrics.turns.verdict).toBe("no-regression-detected-within-MDE");
  });

  it("explains a zero default mean instead of blaming the sample size", () => {
    const zero = { ...arm(30, 30, 5), patchCycles: Array(30).fill(0) };
    const r = computeAbVerdict(zero, arm(30, 30, 5));
    const m = r.metrics.patchCycles;
    expect(m.change).toBeNull();
    expect(m.verdict).toBe("insufficient-data");
    expect(m.summary).toContain("baseline) mean is 0");
    expect(m.summary).toContain("relative change is undefined");
    expect(m.summary).toContain("alternate mean 5");
    expect(m.summary).not.toContain("need at least");
  });

  it("keeps the sample-size wording for a zero baseline when the gate is closed", () => {
    const zero = { ...arm(10, 10, 5), patchCycles: Array(10).fill(0) };
    const m = computeAbVerdict(zero, arm(10, 10, 5)).metrics.patchCycles;
    expect(m.verdict).toBe("insufficient-data");
    expect(m.summary).toContain(`need at least ${MIN_RUNS_PER_ARM} values`);
    expect(m.summary).not.toContain("mean is 0");
  });

  it("explains a zero baseline even when both arms are all zero", () => {
    const zero = { ...arm(30, 30, 5), patchCycles: Array(30).fill(0) };
    const m = computeAbVerdict(zero, zero).metrics.patchCycles;
    expect(m.verdict).toBe("insufficient-data");
    expect(m.summary).toContain("relative change is undefined");
    expect(m.summary).toContain("alternate mean 0");
  });

  it("handles zero-variance arms", () => {
    const flat = (v: number): AbArmSample => ({
      ...arm(25, 25, 5),
      turns: Array(25).fill(v),
    });
    expect(computeAbVerdict(flat(10), flat(10)).metrics.turns.verdict).toBe(
      "no-regression-detected-within-MDE",
    );
    expect(computeAbVerdict(flat(10), flat(15)).metrics.turns.verdict).toBe(
      "regression",
    );
  });
});

describe("computeAbVerdict MDE and wording", () => {
  it("shrinks the MDE as the sample grows", () => {
    const at = (n: number) =>
      computeAbVerdict(
        arm(n, Math.round(n * 0.8), 5),
        arm(n, Math.round(n * 0.8), 5),
      ).metrics;
    let prevA = Number.POSITIVE_INFINITY;
    let prevT = Number.POSITIVE_INFINITY;
    for (const n of [20, 40, 80, 160, 320]) {
      const m = at(n);
      expect(m.adherenceRate.mde as number).toBeLessThan(prevA);
      expect(m.turns.mde as number).toBeLessThan(prevT);
      prevA = m.adherenceRate.mde as number;
      prevT = m.turns.mde as number;
    }
  });

  it("states the MDE and never claims quality is unchanged", () => {
    const r = computeAbVerdict(arm(20, 16, 5), arm(20, 16, 5));
    for (const n of NAMES) {
      const m = r.metrics[n];
      expect(m.mde).not.toBeNull();
      expect(m.summary).toContain("minimum detectable effect");
      expect(m.summary.toLowerCase()).not.toContain("unchanged");
      expect(m.summary).toContain("cannot be ruled out");
    }
  });

  it("reports the MDE even when the sample gate is closed", () => {
    const r = computeAbVerdict(arm(10, 8, 5), arm(10, 8, 5));
    expect(r.metrics.adherenceRate.verdict).toBe("insufficient-data");
    expect(r.metrics.adherenceRate.mde).toBeGreaterThan(0);
  });
});

describe("computeAbVerdict MDE gating of verdicts", () => {
  it("never calls a change smaller than the MDE, even when significant", () => {
    const r = computeAbVerdict(arm(2000, 1900, 5), arm(2000, 1700, 5));
    const m = r.metrics.adherenceRate;
    expect(Math.abs(m.change as number)).toBeGreaterThanOrEqual(
      m.mde as number,
    );
    expect(m.verdict).toBe("regression");
    // Just over the significance line but under the MDE: not called.
    const close = computeAbVerdict(arm(100, 90, 5), arm(100, 78, 5));
    const c = close.metrics.adherenceRate;
    expect(Math.abs(c.change as number)).toBeLessThan(c.mde as number);
    expect(c.verdict).toBe("no-regression-detected-within-MDE");
  });
});
