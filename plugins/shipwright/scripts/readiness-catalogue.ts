/**
 * plugins/shipwright/scripts/readiness-catalogue.ts
 *
 * The open, versioned agent-readiness model (catalogue version 5, the
 * "ladder"): five levels, pass/fail checks, exactly one owning system cron per
 * check, and a "joins at" level per cron. A cron's cells below its joins-at
 * level read "not yet" and pass automatically. This module is the source of
 * truth; docs/readiness.md mirrors it and a content test keeps them in sync.
 *
 * Exports:
 *   READINESS_CATALOGUE_VERSION, READINESS_LEVELS, READINESS_OWNERS,
 *   CRON_JOINS_AT, READINESS_CATALOGUE, buildLadder, computeLevel,
 *   computeCronLevels, and the named day-count / budget constants.
 *
 * Pure: no I/O, no clock.
 */

export const READINESS_CATALOGUE_VERSION = 5;

// ─── Named constants (day counts, budgets, thresholds) ───────────────────────

/** docs-fresh: the last docs-freshness run must have finished within this. */
export const DOCS_FRESH_DAYS = 30;
/**
 * no-stale-duplication-pattern: a pattern ready_to_propose for longer fails, as
 * does incomplete coverage (the patrol-coverage rule).
 */
export const STALE_DUPLICATION_DAYS = 30;
/** no-high-security-finding-stale: an open high finding older than this fails. */
export const SECURITY_HIGH_FINDING_DAYS = 30;
/** Level 3: a new or regressed error untriaged for longer than this fails. */
export const ERROR_UNTRIAGED_LEVEL3_DAYS = 7;
/** Level 4: the stricter untriaged-error window. */
export const ERROR_UNTRIAGED_LEVEL4_DAYS = 2;
/** `<cron>-self-maintaining`: an open finding/cron task older than this fails. */
export const CRON_STALE_FINDING_DAYS = 30;
/** speed-budgets skill: full PR pipeline < 15 min wall (repos may only tighten). */
export const TEST_SUITE_SPEED_BUDGET_SECONDS = 900;
/** large-files-within-limit: a source file over this many lines is "large". */
export const LARGE_FILE_LINES = 500;
/** large-files-within-limit: at most this percentage of source files may be large. */
export const LARGE_FILE_MAX_PERCENT = 5;
/**
 * pattern-baselines-shrinking: the newest total is compared with the minimum of
 * this many recent entropy runs that recorded one.
 */
export const BASELINE_TREND_RUNS = 5;
/**
 * patrol-coverage: every duplication partition must have been covered within
 * this. The duplication patrol runs weekly and covers ONE partition per run, so
 * a 28-day window (the scan's `partitions_covered_recent` metric) could never
 * pass for a repo with more than four partitions.
 */
export const PATROL_COVERAGE_DAYS = 90;

export type ReadinessLevel = 1 | 2 | 3 | 4 | 5;

export const READINESS_LEVELS: Record<ReadinessLevel, string> = {
  1: "Can an agent find its way around?",
  2: "Can it build and test locally?",
  3: "Will CI catch its mistakes?",
  4: "Is feedback fast and the code held to a standard?",
  5: "Does the repo keep itself healthy?",
};

export const READINESS_OWNERS = [
  "docs-freshness",
  "test-readiness",
  "entropy-patrol",
  "security-patrol",
  "environments",
  "error-patrol",
  "duplication-patrol",
] as const;

export type ReadinessOwner = (typeof READINESS_OWNERS)[number];

/** The level at which each system cron joins the ladder (cells below read "not yet"). */
export const CRON_JOINS_AT: Readonly<Record<ReadinessOwner, ReadinessLevel>> = {
  "docs-freshness": 1,
  "test-readiness": 1,
  "entropy-patrol": 1,
  "security-patrol": 2,
  environments: 2,
  "error-patrol": 3,
  "duplication-patrol": 5,
};

/**
 * `unknown` = the check's source could not be read (see readiness-unknown.ts).
 * `n/a` and `disabled` count as passing.
 */
export type CheckResult = "pass" | "fail" | "n/a" | "unknown" | "disabled";

export interface ReadinessCheck {
  level: ReadinessLevel;
  id: string;
  title: string;
  owner: ReadinessOwner;
}

const check = (
  level: ReadinessLevel,
  id: string,
  title: string,
  owner: ReadinessOwner,
): ReadinessCheck => ({ level, id, title, owner });

const selfMaintaining = (owner: ReadinessOwner): ReadinessCheck =>
  check(5, `${owner}-self-maintaining`, `Self-maintaining: ${owner}`, owner);

export const READINESS_CATALOGUE: readonly ReadinessCheck[] = [
  check(1, "readme-present", "README present", "docs-freshness"),
  check(1, "unit-tests-exist", "Unit tests exist", "test-readiness"),
  check(1, "linter-configured", "Linter configured", "entropy-patrol"),
  check(
    1,
    "type-checker-configured",
    "Type checker configured (where the language has one)",
    "entropy-patrol",
  ),
  check(1, "formatter-configured", "Formatter configured", "entropy-patrol"),

  check(
    2,
    "agent-instructions-present",
    "AGENTS.md or CLAUDE.md present",
    "docs-freshness",
  ),
  check(
    2,
    "build-test-documented",
    "Build and test commands documented",
    "docs-freshness",
  ),
  check(
    2,
    "suite-passes-clean-checkout",
    "Test suite passes from a clean checkout with one command",
    "test-readiness",
  ),
  check(
    2,
    "pre-commit-configured",
    "Pre-commit hooks meet the standard",
    "entropy-patrol",
  ),
  check(
    2,
    "default-branch-protected",
    "Default branch protected and requires CI",
    "security-patrol",
  ),
  check(2, "codeowners-present", "CODEOWNERS present", "security-patrol"),
  check(
    2,
    "dependencies-pinned",
    "Dependencies pinned (lockfile)",
    "environments",
  ),
  check(
    2,
    "tool-versions-pinned",
    "Tool versions pinned (tool-version file, container or devcontainer)",
    "environments",
  ),
  check(2, "structured-logging", "Structured logging", "environments"),

  check(
    3,
    "docs-fresh",
    `Docs fresh (last docs-freshness run ok within ${DOCS_FRESH_DAYS} days)`,
    "docs-freshness",
  ),
  check(3, "ci-runs-tests", "CI runs tests", "test-readiness"),
  check(
    3,
    "smoke-e2e-layer-exists",
    "Smoke or end-to-end test layer exists",
    "test-readiness",
  ),
  check(
    3,
    "ci-runs-lint-typecheck",
    "CI runs lint and type check",
    "entropy-patrol",
  ),
  check(3, "secret-scanning-ci", "Secret scanning in CI", "security-patrol"),
  check(
    3,
    "dependency-automation",
    "Dependency update automation configured",
    "security-patrol",
  ),
  check(3, "cve-scan-ci", "CVE scan runs in CI", "security-patrol"),
  check(
    3,
    "security-contract-present",
    "A valid .shipwright/security.yml security contract exists",
    "security-patrol",
  ),
  check(
    3,
    "sast-scan-ci",
    "CI runs a recognised SAST tool and uploads a named SARIF artifact",
    "security-patrol",
  ),
  check(
    3,
    "no-critical-security-findings",
    "No open critical security findings",
    "security-patrol",
  ),
  check(
    3,
    "preview-environment",
    "Preview environment: the stack comes up from a PR's own source, locally and in CI, and the smoke/e2e layer runs against it",
    "environments",
  ),
  check(
    3,
    "error-tracking-configured",
    "Error tracking configured",
    "environments",
  ),
  check(
    3,
    "tracing-metrics-instrumented",
    "Tracing and metrics instrumented",
    "environments",
  ),
  check(
    3,
    "no-untriaged-error-7d",
    `No new or regressed error untriaged over ${ERROR_UNTRIAGED_LEVEL3_DAYS} days`,
    "error-patrol",
  ),

  check(
    4,
    "docs-links-commands-ci",
    "Links and documented commands checked in CI",
    "docs-freshness",
  ),
  check(
    4,
    "test-suite-speed-budget",
    "Test suite within its speed budget",
    "test-readiness",
  ),
  check(
    4,
    "coverage-at-gate-target",
    "Coverage at the gate's target",
    "test-readiness",
  ),
  check(
    4,
    "patterns-declared",
    "At least one enforce pattern declared by the repo",
    "entropy-patrol",
  ),
  check(4, "pattern-gate-in-ci", "CI runs pattern-check", "entropy-patrol"),
  check(
    4,
    "no-high-entropy-findings",
    "No high-severity entropy findings open",
    "entropy-patrol",
  ),
  check(
    4,
    "large-files-within-limit",
    `Source files over ${LARGE_FILE_LINES} lines ≤ ${LARGE_FILE_MAX_PERCENT}%`,
    "entropy-patrol",
  ),
  check(
    4,
    "pattern-baselines-shrinking",
    "Pattern baselines not growing across recent entropy runs",
    "entropy-patrol",
  ),
  check(
    4,
    "no-high-security-finding-stale",
    `No high security finding open over ${SECURITY_HIGH_FINDING_DAYS} days`,
    "security-patrol",
  ),
  check(4, "staged-canary-deploy", "Staged or canary deploy", "environments"),
  check(
    4,
    "no-untriaged-error-2d",
    `No new or regressed error untriaged over ${ERROR_UNTRIAGED_LEVEL4_DAYS} days`,
    "error-patrol",
  ),

  selfMaintaining("docs-freshness"),
  selfMaintaining("test-readiness"),
  selfMaintaining("entropy-patrol"),
  selfMaintaining("security-patrol"),
  selfMaintaining("environments"),
  selfMaintaining("error-patrol"),
  check(
    5,
    "no-stale-duplication-pattern",
    `Every duplication partition covered within ${PATROL_COVERAGE_DAYS} days and no pattern ready for over ${STALE_DUPLICATION_DAYS} days`,
    "duplication-patrol",
  ),
  check(
    5,
    "patrol-coverage",
    `Every duplication partition covered within ${PATROL_COVERAGE_DAYS} days`,
    "duplication-patrol",
  ),
  selfMaintaining("duplication-patrol"),
];

/**
 * Checks that read data produced by their owning cron (open findings,
 * untriaged errors, run history). With that cron off for the repo they are
 * `n/a` ("cron off"), not failing: nothing is producing the data to judge.
 * The `<cron>-self-maintaining` checks are the exception and fail instead.
 */
export const CRON_DATA_CHECK_IDS: ReadonlySet<string> = new Set([
  "docs-fresh",
  "test-suite-speed-budget",
  "no-critical-security-findings",
  "no-high-security-finding-stale",
  "no-high-entropy-findings",
  "no-untriaged-error-7d",
  "no-untriaged-error-2d",
  "no-stale-duplication-pattern",
  "pattern-baselines-shrinking",
  "patrol-coverage",
]);

/** Reason recorded when the cron-off rule applies. */
export const CRON_OFF_REASON = "cron off";

/** Metric key for a cron's level on the run record: `level_<cron_id>`. */
export const cronLevelMetric = (cron: string): string =>
  `level_${cron.replaceAll("-", "_")}`;

export interface LadderCell {
  /** True below the cron's joins-at level: no checks, passes automatically. */
  notYet: boolean;
  checks: readonly ReadinessCheck[];
}

export interface LadderRow {
  cron: ReadinessOwner;
  joinsAt: ReadinessLevel;
  cells: Record<ReadinessLevel, LadderCell>;
}

const LEVELS: readonly ReadinessLevel[] = [1, 2, 3, 4, 5];

/** The ladder: one row per system cron, five cells each. */
export function buildLadder(
  catalogue: readonly ReadinessCheck[] = READINESS_CATALOGUE,
): LadderRow[] {
  return READINESS_OWNERS.map((cron) => {
    const joinsAt = CRON_JOINS_AT[cron];
    const cells = Object.fromEntries(
      LEVELS.map((level) => [
        level,
        {
          notYet: level < joinsAt,
          checks: catalogue.filter(
            (c) => c.owner === cron && c.level === level,
          ),
        },
      ]),
    ) as unknown as Record<ReadinessLevel, LadderCell>;
    return { cron, joinsAt, cells };
  });
}

const passes = (r: CheckResult | undefined): boolean =>
  r === "pass" || r === "n/a" || r === "disabled";

/**
 * Highest N where every check at levels 1..N passes; `n/a` and `disabled`
 * count as pass. Returns 0 when a Level 1 check fails. A catalogue check with
 * no entry in `results` is treated as failing (a missing result is not
 * evidence of a pass). Equals the minimum of `computeCronLevels`.
 */
export function computeLevel(
  results: Readonly<Record<string, CheckResult>>,
  catalogue: readonly ReadinessCheck[] = READINESS_CATALOGUE,
): 0 | ReadinessLevel {
  let level: 0 | ReadinessLevel = 0;
  for (const n of LEVELS) {
    const ok = catalogue
      .filter((c) => c.level === n)
      .every((c) => passes(results[c.id]));
    if (!ok) break;
    level = n;
  }
  return level;
}

/**
 * Per-cron level by the same rule as `computeLevel` over that cron's own
 * checks. Cells below the cron's joins-at level are "not yet" and pass
 * automatically, so a cron that has not joined yet is never the lowest cell.
 */
export function computeCronLevels(
  results: Readonly<Record<string, CheckResult>>,
  catalogue: readonly ReadinessCheck[] = READINESS_CATALOGUE,
): Record<ReadinessOwner, 0 | ReadinessLevel> {
  const out = {} as Record<ReadinessOwner, 0 | ReadinessLevel>;
  for (const row of buildLadder(catalogue)) {
    let level: 0 | ReadinessLevel = 0;
    for (const n of LEVELS) {
      const cell = row.cells[n];
      if (!cell.notYet && !cell.checks.every((c) => passes(results[c.id])))
        break;
      level = n;
    }
    out[row.cron] = level;
  }
  return out;
}
