/**
 * admin/src/coding/ab-verdict.ts
 * Minimum-sample + minimum-detectable-effect (MDE) verdict for a command's
 * default vs alternate arm. Pure and input-injected: no I/O, no LLM judge, no
 * new data sources — the adherence report feeds it per-run samples it already
 * holds.
 *
 * Method (normal approximation, two-sided alpha = 0.05, power = 0.80):
 *  - adherence rate: two-proportion z-test (pooled SE); change is in absolute
 *    proportion points (alternate - default).
 *  - patch cycles, mean turns, first-turn context tokens, cost per run:
 *    Welch z-test on the arm means; change is relative to the default mean
 *    ((alternate - default) / default).
 *  - MDE: smallest true difference the trial could detect with 80% power at
 *    the observed sample sizes and variance, (z_alpha/2 + z_power) * SE, in
 *    the same unit as the change (points, or relative to the default mean).
 *  - Sample gate: fewer than MIN_RUNS_PER_ARM runs in either arm, or fewer than
 *    MIN_RUNS_PER_ARM contributing values for a metric, is insufficient-data.
 *  - Zero baseline: when the gate is open but a relative metric's default mean
 *    is 0, the relative change is undefined; the verdict stays
 *    insufficient-data and the summary says so (not "need more values").
 *
 * Verdicts (a change smaller than the MDE is never called):
 *  - regression: the change is in the worse direction, at least the regression
 *    bar, and statistically significant.
 *  - improvement: the change is in the better direction and significant.
 *  - no-regression-detected-within-MDE: anything else. It means a regression
 *    at least as large as the reported MDE would likely have been seen; it
 *    never claims quality is unchanged, and smaller differences are not ruled
 *    out.
 */

/** Runs (and metric values) required per arm before any verdict is given. */
export const MIN_RUNS_PER_ARM = 20;
/** Adherence regression bar: alternate adherence at least this many points lower. */
export const ADHERENCE_REGRESSION_BAR_POINTS = 0.1;
/** Regression bar for turns / context tokens / cost / patch cycles: +20%. */
export const RELATIVE_REGRESSION_BAR = 0.2;
/** Two-sided significance level (z = 1.959964). */
export const Z_ALPHA_HALF = 1.959964;
/** Power 0.80 (z = 0.841621). */
export const Z_POWER = 0.841621;

export type AbVerdict =
  | "insufficient-data"
  | "regression"
  | "improvement"
  | "no-regression-detected-within-MDE";

export type AbMetricName =
  | "adherenceRate"
  | "patchCycles"
  | "turns"
  | "contextTokens"
  | "costUsd";

/** Per-arm inputs. Value arrays hold one number per contributing run/PR. */
export interface AbArmSample {
  runs: number;
  adherentRuns: number;
  patchCycles: number[];
  turns: number[];
  contextTokens: number[];
  costUsd: number[];
}

export interface AbMetricVerdict {
  verdict: AbVerdict;
  /** "points" = absolute proportion difference; "relative" = vs default mean. */
  unit: "points" | "relative";
  defaultN: number;
  alternateN: number;
  /** Rate (adherence) or mean; null when the arm has no values. */
  defaultValue: number | null;
  alternateValue: number | null;
  /** alternate - default (points) or relative to default; null if undefined. */
  change: number | null;
  /** Minimum detectable effect at 80% power for the observed sample; null if not computable. */
  mde: number | null;
  /** The named regression bar this metric is judged against. */
  regressionBar: number;
  /** Human-readable wording; never claims quality is unchanged. */
  summary: string;
}

export interface AbVerdictReport {
  minRunsPerArm: number;
  alpha: number;
  power: number;
  defaultRuns: number;
  alternateRuns: number;
  metrics: Record<AbMetricName, AbMetricVerdict>;
}

interface Moments {
  n: number;
  mean: number | null;
  /** Sample variance (n - 1); null when n < 2. */
  variance: number | null;
}

function moments(values: number[]): Moments {
  const n = values.length;
  if (n === 0) return { n, mean: null, variance: null };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { n, mean, variance: null };
  const ss = values.reduce((a, b) => a + (b - mean) ** 2, 0);
  return { n, mean, variance: ss / (n - 1) };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const pts = (x: number) => `${(x * 100).toFixed(1)} points`;

interface Core {
  unit: "points" | "relative";
  defaultN: number;
  alternateN: number;
  defaultValue: number | null;
  alternateValue: number | null;
  change: number | null;
  mde: number | null;
  /** |change| / SE; null when SE is not computable or zero. */
  z: number | null;
  regressionBar: number;
  /** +1 when higher is worse (all metrics except none here), kept explicit. */
  worseWhenHigher: boolean;
  gateOpen: boolean;
  /** Relative metric whose default mean is exactly 0: relative change undefined. */
  zeroBaseline: boolean;
}

function render(c: Core, label: string): AbMetricVerdict {
  const fmtChange = (x: number) => (c.unit === "points" ? pts(x) : pct(x));
  const bar = fmtChange(c.regressionBar);
  const base = {
    unit: c.unit,
    defaultN: c.defaultN,
    alternateN: c.alternateN,
    defaultValue: c.defaultValue,
    alternateValue: c.alternateValue,
    change: c.change,
    mde: c.mde,
    regressionBar: c.regressionBar,
  };
  const mdeText =
    c.mde === null
      ? "the minimum detectable effect could not be computed"
      : `minimum detectable effect at 80% power is ${fmtChange(c.mde)}`;

  if (c.gateOpen && c.zeroBaseline) {
    const alt =
      c.alternateValue === null ? "n/a" : String(+c.alternateValue.toFixed(3));
    return {
      ...base,
      verdict: "insufficient-data",
      summary: `${label}: insufficient data — default (baseline) mean is 0, so the relative change is undefined (default ${c.defaultN} values, alternate ${c.alternateN} values, alternate mean ${alt}); no verdict is given.`,
    };
  }
  if (!c.gateOpen || c.change === null) {
    return {
      ...base,
      verdict: "insufficient-data",
      summary: `${label}: insufficient data — need at least ${MIN_RUNS_PER_ARM} values per arm (default ${c.defaultN}, alternate ${c.alternateN}); ${mdeText}.`,
    };
  }

  const magnitude = Math.abs(c.change);
  // A difference smaller than the MDE is never called: it is within what this
  // sample could not reliably distinguish from noise.
  const significant =
    c.z !== null &&
    c.z >= Z_ALPHA_HALF &&
    (c.mde === null || magnitude >= c.mde);
  const worse = c.worseWhenHigher ? c.change > 0 : c.change < 0;

  if (significant && worse && magnitude >= c.regressionBar - 1e-9) {
    return {
      ...base,
      verdict: "regression",
      summary: `${label}: regression — alternate is ${fmtChange(magnitude)} worse than default (bar ${bar}, ${mdeText}).`,
    };
  }
  if (significant && !worse) {
    return {
      ...base,
      verdict: "improvement",
      summary: `${label}: improvement — alternate is ${fmtChange(magnitude)} better than default (${mdeText}).`,
    };
  }
  return {
    ...base,
    verdict: "no-regression-detected-within-MDE",
    summary: `${label}: no regression detected within the MDE — observed change ${fmtChange(c.change)}, ${mdeText}. A difference smaller than the MDE cannot be ruled out; this does not show quality is the same.`,
  };
}

function proportionCore(
  def: { n: number; hits: number },
  alt: { n: number; hits: number },
): Core {
  const gateOpen = def.n >= MIN_RUNS_PER_ARM && alt.n >= MIN_RUNS_PER_ARM;
  const p1 = def.n === 0 ? null : def.hits / def.n;
  const p2 = alt.n === 0 ? null : alt.hits / alt.n;
  const change = p1 === null || p2 === null ? null : p2 - p1;
  let mde: number | null = null;
  let z: number | null = null;
  if (def.n > 0 && alt.n > 0 && p1 !== null && p2 !== null) {
    const pooled = (def.hits + alt.hits) / (def.n + alt.n);
    // A pooled rate of exactly 0 or 1 has zero variance; fall back to the
    // worst case (0.5) so the MDE is never reported as 0.
    const pq = pooled > 0 && pooled < 1 ? pooled * (1 - pooled) : 0.25;
    const se = Math.sqrt(pq * (1 / def.n + 1 / alt.n));
    mde = (Z_ALPHA_HALF + Z_POWER) * se;
    z = change !== null && se > 0 ? Math.abs(change) / se : null;
    // Identical all-0 / all-1 arms: no difference at all.
    if (pooled === 0 || pooled === 1) z = 0;
  }
  return {
    unit: "points",
    defaultN: def.n,
    alternateN: alt.n,
    defaultValue: p1,
    alternateValue: p2,
    change,
    mde,
    z,
    regressionBar: ADHERENCE_REGRESSION_BAR_POINTS,
    worseWhenHigher: false,
    gateOpen,
    zeroBaseline: false,
  };
}

function relativeCore(def: number[], alt: number[]): Core {
  const d = moments(def);
  const a = moments(alt);
  const gateOpen = d.n >= MIN_RUNS_PER_ARM && a.n >= MIN_RUNS_PER_ARM;
  // A zero (or missing) default mean makes a relative change undefined.
  const dm = d.mean;
  const am = a.mean;
  const defined = dm !== null && am !== null && dm !== 0;
  const change = defined ? (am - dm) / dm : null;
  let mde: number | null = null;
  let z: number | null = null;
  if (defined && d.variance !== null && a.variance !== null) {
    const se = Math.sqrt(d.variance / d.n + a.variance / a.n);
    mde = ((Z_ALPHA_HALF + Z_POWER) * se) / Math.abs(dm);
    z = change !== null && se > 0 ? Math.abs(am - dm) / se : null;
    // Zero variance and equal means: no difference; unequal means with zero
    // variance is a deterministic difference.
    if (se === 0) z = am === dm ? 0 : Number.POSITIVE_INFINITY;
  }
  return {
    unit: "relative",
    defaultN: d.n,
    alternateN: a.n,
    defaultValue: d.mean,
    alternateValue: a.mean,
    change,
    mde,
    z,
    regressionBar: RELATIVE_REGRESSION_BAR,
    worseWhenHigher: true,
    gateOpen,
    zeroBaseline: dm === 0 && am !== null,
  };
}

/**
 * Compare the alternate arm against the default arm. Every metric is
 * insufficient-data unless both arms have at least MIN_RUNS_PER_ARM runs and
 * at least that many contributing values for the metric.
 */
export function computeAbVerdict(
  def: AbArmSample,
  alt: AbArmSample,
): AbVerdictReport {
  const runsGate = def.runs >= MIN_RUNS_PER_ARM && alt.runs >= MIN_RUNS_PER_ARM;
  const gate = (c: Core): Core => ({ ...c, gateOpen: c.gateOpen && runsGate });
  return {
    minRunsPerArm: MIN_RUNS_PER_ARM,
    alpha: 2 * (1 - 0.975),
    power: 0.8,
    defaultRuns: def.runs,
    alternateRuns: alt.runs,
    metrics: {
      adherenceRate: render(
        gate(
          proportionCore(
            { n: def.runs, hits: def.adherentRuns },
            { n: alt.runs, hits: alt.adherentRuns },
          ),
        ),
        "Adherence rate",
      ),
      patchCycles: render(
        gate(relativeCore(def.patchCycles, alt.patchCycles)),
        "Patch cycles",
      ),
      turns: render(gate(relativeCore(def.turns, alt.turns)), "Mean turns"),
      contextTokens: render(
        gate(relativeCore(def.contextTokens, alt.contextTokens)),
        "Context tokens",
      ),
      costUsd: render(
        gate(relativeCore(def.costUsd, alt.costUsd)),
        "Cost per run",
      ),
    },
  };
}
