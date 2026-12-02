// Pure assembly of the suite/coverage metrics recorded in the test-readiness
// run record (RDY-10.1, planning/agent-readiness/SPEC-0002.md).
//
// Emits four finite numbers: suite_wall_seconds, suite_budget_seconds,
// clean_checkout_pass (1/0) and coverage_gate_pass (1/0).
//
// Fallback contract: an unmeasured wall time (NaN, +/-Infinity, negative or
// not a number) throws — the caller omits the metrics rather than recording a
// made-up duration. A missing/non-finite budget falls back to the 15 minute
// Full-PR-pipeline budget (skills/speed-budgets/SKILL.md). A null/unknown
// coverage verdict is 0; only the exact verdict "READY" is 1.
//
// CLI:
//   bun run "${CLAUDE_PLUGIN_ROOT}/scripts/test-readiness-metrics.ts" '{"suiteWallSeconds":312,"cleanCheckoutPassed":true,"coverageGateVerdict":"READY"}'
// or pipe the same JSON blob via stdin.

/** Full-PR-pipeline budget (15 min) from skills/speed-budgets/SKILL.md. */
export const DEFAULT_SUITE_BUDGET_SECONDS = 900;

export type AssembleSuiteMetricsInput = {
  suiteWallSeconds: number;
  suiteBudgetSeconds?: number | null;
  cleanCheckoutPassed: boolean;
  coverageGateVerdict: string | null;
};

export type SuiteMetrics = {
  suite_wall_seconds: number;
  suite_budget_seconds: number;
  clean_checkout_pass: 0 | 1;
  coverage_gate_pass: 0 | 1;
};

export function assembleSuiteMetrics(
  input: AssembleSuiteMetricsInput,
): SuiteMetrics {
  const wall = input.suiteWallSeconds;
  if (typeof wall !== "number" || !Number.isFinite(wall) || wall < 0) {
    throw new Error(
      "suiteWallSeconds must be a finite number >= 0 (suite wall time unmeasured)",
    );
  }
  const budget = input.suiteBudgetSeconds;
  const validBudget =
    typeof budget === "number" && Number.isFinite(budget) && budget > 0;
  return {
    suite_wall_seconds: wall,
    suite_budget_seconds: validBudget ? budget : DEFAULT_SUITE_BUDGET_SECONDS,
    clean_checkout_pass: input.cleanCheckoutPassed === true ? 1 : 0,
    coverage_gate_pass:
      typeof input.coverageGateVerdict === "string" &&
      input.coverageGateVerdict.trim() === "READY"
        ? 1
        : 0,
  };
}

export function parseCliInput(raw: string): AssembleSuiteMetricsInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("input must be a JSON object");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("input must be a JSON object");
  }
  return parsed as AssembleSuiteMetricsInput;
}

if (import.meta.main) {
  const arg = process.argv[2];
  const raw = arg && arg.length > 0 ? arg : await Bun.stdin.text();
  try {
    console.log(JSON.stringify(assembleSuiteMetrics(parseCliInput(raw))));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
