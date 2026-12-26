/**
 * plugins/shipwright/scripts/readiness-api-detectors.ts
 *
 * Deterministic detectors for the readiness-catalogue checks answered outside
 * the checkout: GitHub repo settings and the task store's cron-run /
 * patrol-finding history. No LLM calls, no ambient I/O: every source is an
 * injected client and time comes from an injected Clock.
 *
 * A missing run yields `fail` with a reason; an unreachable source yields
 * `unknown` with a reason (never `fail`, never a throw) — the scorer resolves
 * `unknown` against the previous snapshot (readiness-unknown.ts).
 *
 * Exports: detectorCheckIds, DETECTORS, runApiDetectors, and one function per
 * check (detectDefaultBranchProtected, detectDocsFresh, ...), plus the client
 * interfaces and `daysBetween`.
 */

import type { Clock } from "./clock.ts";
import {
  BASELINE_TREND_RUNS,
  type CheckResult,
  CRON_JOINS_AT,
  CRON_STALE_FINDING_DAYS,
  DOCS_FRESH_DAYS,
  ERROR_UNTRIAGED_LEVEL3_DAYS,
  ERROR_UNTRIAGED_LEVEL4_DAYS,
  PATROL_COVERAGE_DAYS,
  SECURITY_HIGH_FINDING_DAYS,
  STALE_DUPLICATION_DAYS,
  TEST_SUITE_SPEED_BUDGET_SECONDS,
} from "./readiness-catalogue.ts";

// ─── Real shapes (task-store openapi-schemas.ts, GitHub REST) ────────────────

export type CronRunOutcome = "ok" | "no_op" | "failed";

/** GET /cron-runs[/latest] row (subset the detectors read). */
export interface CronRun {
  cronId: string;
  repo: string;
  startedAt: string;
  finishedAt: string;
  outcome: CronRunOutcome;
  metrics: Record<string, number>;
  /** Returned by /cron-runs/latest; omitted from the /cron-runs list. */
  machineState?: Record<string, unknown> | null;
}

export type PatrolFindingStatus =
  | "tracking"
  | "ready_to_propose"
  | "open"
  | "resolved"
  | "suppressed";

/** GET /patrol-findings row (subset the detectors read). */
export interface PatrolFinding {
  cronId: string;
  repo: string;
  fingerprint: string;
  status: PatrolFindingStatus;
  firstSeen: string;
  lastSeen: string;
  history: {
    at: string;
    status: PatrolFindingStatus;
    occurrenceCount?: number;
  }[];
  detail: Record<string, unknown> | null;
  /** Fix task id once filed; null/absent = untriaged. */
  taskId?: string | null;
}

/** GET /tasks row (subset the self-maintaining detectors read). */
export interface CronTask {
  id: string;
  status: string;
  createdAt: string;
}

/** Task statuses that no longer count as open work. */
export const CLOSED_TASK_STATUSES: ReadonlySet<string> = new Set([
  "merged",
  "deployed",
  "released",
  "done",
  "cancelled",
]);

/** GET /system-crons row (subset). */
export interface SystemCron {
  id: string;
  enabled: boolean;
  repoScope: "all" | "selected";
  repos: string[];
}

/**
 * GitHub GET /repos/{r}/branches/{b} (subset). `protection` is present only
 * for classic protection the caller can read; `protected` is the readable flag.
 */
export interface BranchInfo {
  protected: boolean;
  protection?: {
    /** false for unprotected branches, which still carry a `protection` object. */
    enabled?: boolean;
    required_status_checks?: {
      contexts?: string[];
      checks?: { context: string }[];
    } | null;
  } | null;
}

/** GitHub GET /repos/{r}/rules/branches/{b} item (subset). */
export interface BranchRule {
  type: string;
  parameters?: { required_status_checks?: { context: string }[] };
}

// ─── Injected clients ────────────────────────────────────────────────────────

export interface GitHubSettingsClient {
  getDefaultBranch(repo: string): Promise<string>;
  /** get-a-branch; throws when unreadable (403/5xx/network). */
  getBranch(repo: string, branch: string): Promise<BranchInfo>;
  /** Active ruleset rules applying to the branch. */
  getBranchRules(repo: string, branch: string): Promise<BranchRule[]>;
}

export interface TaskStoreClient {
  /** Newest ok/no_op run, or null on 404. */
  latestRun(cronId: string, repo: string): Promise<CronRun | null>;
  /** Newest run of any outcome, or null when the cron never ran. */
  newestRun(cronId: string, repo: string): Promise<CronRun | null>;
  /** Up to `limit` runs of any outcome, newest first. */
  recentRuns(cronId: string, repo: string, limit: number): Promise<CronRun[]>;
  listFindings(query: {
    cronId: string;
    repo: string;
    status?: PatrolFindingStatus;
    /** Server-side exact match on `detail.severity`. */
    severity?: string;
    /** Server-side ISO cutoff: only findings first seen strictly before it. */
    olderThan?: string;
  }): Promise<PatrolFinding[]>;
  /** Tasks the cron originated (originKind=cron, originRef=cronId) for the repo. */
  listCronTasks(cronId: string, repo: string): Promise<CronTask[]>;
}

export interface SystemCronsClient {
  list(): Promise<SystemCron[]>;
}

export interface DetectorDeps {
  github: GitHubSettingsClient;
  taskStore: TaskStoreClient;
  systemCrons: SystemCronsClient;
  clock: Clock;
}

export interface DetectorResult {
  id: string;
  result: CheckResult;
  reason: string;
}

// ─── Constants ───────────────────────────────────────────────────────────────

export { STALE_DUPLICATION_DAYS };
export const FRESHNESS_DAYS = DOCS_FRESH_DAYS;
/** speed-budgets skill: full PR pipeline < 15 min wall (repos may only tighten). */
export const DEFAULT_SUITE_BUDGET_SECONDS = TEST_SUITE_SPEED_BUDGET_SECONDS;

/** System-cron ids that own readiness checks (the ladder's rows). */
export const OWNER_CRON_IDS = Object.keys(CRON_JOINS_AT);

/** Reason for a catalogue check whose detector has not shipped (counts as passing). */
export const DETECTOR_NOT_AVAILABLE_REASON = "detector not yet available";

const DAY_MS = 86_400_000;

/**
 * Runs read for the baseline trend: well over BASELINE_TREND_RUNS, so failed
 * runs do not crowd recorded totals out of the window.
 */
const BASELINE_RUN_FETCH_LIMIT = 30;

// ─── Pure helpers ────────────────────────────────────────────────────────────

/** ISO cutoff `days` before `now`, for the server's `olderThan` filter. */
export function daysAgo(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** Whole-and-fractional days from `from` to `to` (negative if `from` is later). */
export function daysBetween(from: string | Date, to: Date): number {
  return (to.getTime() - new Date(from).getTime()) / DAY_MS;
}

const pass = (id: string, reason: string): DetectorResult => ({
  id,
  result: "pass",
  reason,
});
const fail = (id: string, reason: string): DetectorResult => ({
  id,
  result: "fail",
  reason,
});

const unknown = (id: string, reason: string): DetectorResult => ({
  id,
  result: "unknown",
  reason,
});

const msg = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** A 401/403 from the task store: access is broken, so the run must abort. */
export class AccessError extends Error {
  constructor(
    readonly what: string,
    readonly status: number,
  ) {
    super(`${what} failed: HTTP ${status} (task-store access denied)`);
    this.name = "AccessError";
  }
}

/** Runs a detector body, converting any throw but an AccessError into `unknown`. */
async function guarded(
  id: string,
  body: () => Promise<DetectorResult>,
): Promise<DetectorResult> {
  try {
    return await body();
  } catch (e) {
    if (e instanceof AccessError) throw e;
    return unknown(id, `source unreachable: ${msg(e)}`);
  }
}

/**
 * Date the finding most recently became `ready_to_propose`: the start of the
 * trailing run of ready entries in its history (firstSeen when no history).
 */
export function readySince(f: PatrolFinding): string {
  let since: string | null = null;
  for (let i = f.history.length - 1; i >= 0; i--) {
    const h = f.history[i];
    if (h?.status !== "ready_to_propose") break;
    since = h.at;
  }
  return since ?? f.firstSeen;
}

// ─── Detectors ───────────────────────────────────────────────────────────────

export function detectDefaultBranchProtected(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = "default-branch-protected";
  return guarded(id, async () => {
    const branch = await deps.github.getDefaultBranch(repo);
    const info = await deps.github.getBranch(repo, branch);
    const rsc = info.protection?.required_status_checks;
    if ((rsc?.contexts?.length ?? 0) + (rsc?.checks?.length ?? 0) > 0) {
      return pass(id, `${branch} requires status checks (branch protection)`);
    }
    const rules = await deps.github.getBranchRules(repo, branch);
    const ruleChecks = rules
      .filter((r) => r.type === "required_status_checks")
      .flatMap((r) => r.parameters?.required_status_checks ?? []);
    if (ruleChecks.length > 0) {
      return pass(id, `${branch} requires status checks (ruleset)`);
    }
    if (info.protection?.enabled || rules.length > 0) {
      return fail(
        id,
        `${branch} is protected but requires no CI status checks`,
      );
    }
    if (info.protected) {
      return unknown(
        id,
        `${branch} is protected but its required checks are not readable with this token`,
      );
    }
    return fail(id, `${branch} has no branch protection or ruleset`);
  });
}

export function detectDocsFresh(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = "docs-fresh";
  return guarded(id, async () => {
    const run = await deps.taskStore.latestRun("docs-freshness", repo);
    if (!run) return fail(id, "no docs-freshness run recorded for this repo");
    const age = daysBetween(run.finishedAt, deps.clock.now());
    if (!Number.isFinite(age)) {
      return fail(
        id,
        `last docs-freshness run has an unparseable finishedAt (${JSON.stringify(run.finishedAt)})`,
      );
    }
    if (age > FRESHNESS_DAYS) {
      return fail(
        id,
        `last docs-freshness run finished ${Math.floor(age)} days ago (limit ${FRESHNESS_DAYS})`,
      );
    }
    return pass(id, `last docs-freshness run finished ${run.finishedAt}`);
  });
}

export function detectNoCriticalSecurityFindings(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = "no-critical-security-findings";
  return guarded(id, async () => {
    const run = await deps.taskStore.latestRun("security-patrol", repo);
    if (!run) return fail(id, "no security-patrol run recorded for this repo");
    const open = await deps.taskStore.listFindings({
      cronId: "security-patrol",
      repo,
      status: "open",
      severity: "critical",
    });
    // Client-side predicate kept as a safety net for task stores that
    // predate the server-side `severity` filter and ignore unknown params.
    const critical = open.filter(
      (f) => f.status === "open" && f.detail?.severity === "critical",
    );
    return critical.length > 0
      ? fail(id, `${critical.length} open critical security finding(s)`)
      : pass(id, "no open critical security findings");
  });
}

const NOT_RECORDED = "the owning cron has not recorded this yet";

/** Reads a finite numeric metric from the latest test-readiness run. */
async function testReadinessMetric(
  repo: string,
  deps: DetectorDeps,
  names: string[],
): Promise<{ ok: true; values: number[] } | { ok: false; reason: string }> {
  const run = await deps.taskStore.latestRun("test-readiness", repo);
  if (!run) return { ok: false, reason: NOT_RECORDED };
  const values: number[] = [];
  for (const n of names) {
    const v = run.metrics[n];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      return { ok: false, reason: NOT_RECORDED };
    }
    values.push(v);
  }
  return { ok: true, values };
}

export function detectTestSuiteSpeedBudget(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = "test-suite-speed-budget";
  return guarded(id, async () => {
    const m = await testReadinessMetric(repo, deps, [
      "suite_wall_seconds",
      "suite_budget_seconds",
    ]);
    if (!m.ok) return fail(id, m.reason);
    const [wall, budget] = m.values;
    return wall <= budget
      ? pass(id, `suite ran in ${wall}s (budget ${budget}s)`)
      : fail(id, `suite ran in ${wall}s, over its ${budget}s budget`);
  });
}

export function detectSuitePassesCleanCheckout(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = "suite-passes-clean-checkout";
  return guarded(id, async () => {
    const m = await testReadinessMetric(repo, deps, ["clean_checkout_pass"]);
    if (!m.ok) return fail(id, m.reason);
    return m.values[0] === 1
      ? pass(id, "suite passed from a clean checkout")
      : fail(id, "suite did not pass from a clean checkout");
  });
}

export function detectCoverageAtGateTarget(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = "coverage-at-gate-target";
  return guarded(id, async () => {
    const m = await testReadinessMetric(repo, deps, ["coverage_gate_pass"]);
    if (!m.ok) return fail(id, m.reason);
    return m.values[0] === 1
      ? pass(id, "coverage meets the gate's target")
      : fail(id, "coverage is below the gate's target");
  });
}

export function detectNoHighEntropyFindings(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = "no-high-entropy-findings";
  return guarded(id, async () => {
    const run = await deps.taskStore.latestRun("entropy-patrol", repo);
    if (!run) return fail(id, "no entropy-patrol run recorded for this repo");
    const high = run.metrics.high;
    if (typeof high !== "number" || !Number.isFinite(high)) {
      return fail(id, "latest entropy-patrol run recorded no `high` count");
    }
    return high === 0
      ? pass(id, "latest entropy run found no high-severity findings")
      : fail(id, `${high} high-severity entropy finding(s) open`);
  });
}

/**
 * The coverage rule both duplication checks apply to the patrol's latest run:
 * every partition was covered within PATROL_COVERAGE_DAYS of `now`, so a cron
 * that stopped running goes stale. An unparseable timestamp counts as not
 * covered.
 */
function duplicationCoverage(
  run: CronRun | null,
  now: Date,
): { ok: true; total: number } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!run) return no("no duplication-patrol run recorded for this repo");
  const total = run.metrics.partitions_total;
  if (!(Number.isFinite(total) && total >= 1)) {
    return no("latest duplication-patrol run recorded no partition count yet");
  }
  const coverage = run.machineState?.partition_coverage;
  if (
    typeof coverage !== "object" ||
    coverage === null ||
    Array.isArray(coverage)
  ) {
    return no(
      "latest duplication-patrol run recorded no partition coverage yet",
    );
  }
  // An unparseable date gives a NaN age, which fails the comparison.
  const covered = Object.values(coverage).filter(
    (at) =>
      typeof at === "string" && daysBetween(at, now) <= PATROL_COVERAGE_DAYS,
  ).length;
  return covered >= total
    ? { ok: true, total }
    : no(
        `${total - covered} of ${total} partition(s) not covered in the last ${PATROL_COVERAGE_DAYS} days`,
      );
}

/**
 * Fails unless the duplication patrol has covered the repo and no pattern has
 * been ready_to_propose for over STALE_DUPLICATION_DAYS, so finding nothing
 * only passes after looking everywhere.
 */
export function detectNoStaleDuplicationPattern(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = "no-stale-duplication-pattern";
  return guarded(id, async () => {
    const run = await deps.taskStore.latestRun("duplication-patrol", repo);
    const now = deps.clock.now();
    const coverage = duplicationCoverage(run, now);
    if (!coverage.ok) return fail(id, coverage.reason);
    const ready = await deps.taskStore.listFindings({
      cronId: "duplication-patrol",
      repo,
      status: "ready_to_propose",
    });
    // A non-finite age (unparseable date) counts as stale so it fails closed.
    const stale = ready.filter((f) => {
      if (f.status !== "ready_to_propose") return false;
      const age = daysBetween(readySince(f), now);
      return !Number.isFinite(age) || age > STALE_DUPLICATION_DAYS;
    });
    return stale.length > 0
      ? fail(
          id,
          `${stale.length} pattern(s) ready_to_propose for over ${STALE_DUPLICATION_DAYS} days`,
        )
      : pass(
          id,
          `no duplication pattern ready for over ${STALE_DUPLICATION_DAYS} days`,
        );
  });
}

/**
 * Fails when the newest recorded pattern baseline total is above the lowest one
 * in the last BASELINE_TREND_RUNS successful entropy runs that recorded it.
 */
export function detectPatternBaselinesShrinking(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = "pattern-baselines-shrinking";
  return guarded(id, async () => {
    const runs = (
      await deps.taskStore.recentRuns(
        "entropy-patrol",
        repo,
        BASELINE_RUN_FETCH_LIMIT,
      )
    ).filter((r) => r.outcome !== "failed");
    const newest = runs[0];
    if (!newest) {
      return fail(id, "no entropy-patrol run recorded for this repo");
    }
    const latest = newest.metrics.patternBaselineTotal;
    if (!Number.isFinite(latest)) {
      return fail(
        id,
        "latest entropy-patrol run recorded no pattern baseline size",
      );
    }
    const window = runs
      .map((r) => r.metrics.patternBaselineTotal)
      .filter((v) => Number.isFinite(v))
      .slice(0, BASELINE_TREND_RUNS);
    const low = Math.min(...window);
    return latest > low
      ? fail(
          id,
          `pattern baseline total grew to ${latest} from a low of ${low} over the last ${window.length} run(s)`,
        )
      : pass(
          id,
          `pattern baseline total is ${latest}, the lowest of the last ${window.length} run(s)`,
        );
  });
}

/** Fails unless the duplication patrol has covered the repo. */
export function detectPatrolCoverage(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = "patrol-coverage";
  return guarded(id, async () => {
    const run = await deps.taskStore.latestRun("duplication-patrol", repo);
    const coverage = duplicationCoverage(run, deps.clock.now());
    return coverage.ok
      ? pass(
          id,
          `all ${coverage.total} partition(s) covered in the last ${PATROL_COVERAGE_DAYS} days`,
        )
      : fail(id, coverage.reason);
  });
}

/**
 * Fails when an open error-patrol finding with no linked task was first seen
 * more than `days` ago. A non-finite age (unparseable date) fails closed.
 */
function detectUntriagedError(
  id: string,
  days: number,
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  return guarded(id, async () => {
    const run = await deps.taskStore.latestRun("error-patrol", repo);
    if (!run) return fail(id, "no error-patrol run recorded for this repo");
    const open = await deps.taskStore.listFindings({
      cronId: "error-patrol",
      repo,
      status: "open",
      olderThan: daysAgo(deps.clock.now(), days),
    });
    // Client-side age check is a safety net for stores ignoring `olderThan`.
    const now = deps.clock.now();
    const stale = open.filter((f) => {
      if (f.status !== "open" || f.taskId) return false;
      const age = daysBetween(f.firstSeen, now);
      return !Number.isFinite(age) || age > days;
    });
    return stale.length > 0
      ? fail(id, `${stale.length} error(s) untriaged for over ${days} days`)
      : pass(id, `no error untriaged for over ${days} days`);
  });
}

export const detectNoUntriagedError7d = (repo: string, deps: DetectorDeps) =>
  detectUntriagedError(
    "no-untriaged-error-7d",
    ERROR_UNTRIAGED_LEVEL3_DAYS,
    repo,
    deps,
  );

export const detectNoUntriagedError2d = (repo: string, deps: DetectorDeps) =>
  detectUntriagedError(
    "no-untriaged-error-2d",
    ERROR_UNTRIAGED_LEVEL4_DAYS,
    repo,
    deps,
  );

export function detectNoHighSecurityFindingStale(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = "no-high-security-finding-stale";
  return guarded(id, async () => {
    const run = await deps.taskStore.latestRun("security-patrol", repo);
    if (!run) return fail(id, "no security-patrol run recorded for this repo");
    const now = deps.clock.now();
    const open = await deps.taskStore.listFindings({
      cronId: "security-patrol",
      repo,
      status: "open",
      severity: "high",
      olderThan: daysAgo(now, SECURITY_HIGH_FINDING_DAYS),
    });
    // Client-side predicate is a safety net for stores ignoring the filters.
    const stale = open.filter((f) => {
      if (f.status !== "open" || f.detail?.severity !== "high") return false;
      const age = daysBetween(f.firstSeen, now);
      return !Number.isFinite(age) || age > SECURITY_HIGH_FINDING_DAYS;
    });
    return stale.length > 0
      ? fail(
          id,
          `${stale.length} high security finding(s) open over ${SECURITY_HIGH_FINDING_DAYS} days`,
        )
      : pass(
          id,
          `no high security finding open over ${SECURITY_HIGH_FINDING_DAYS} days`,
        );
  });
}

// ─── Self-maintaining (Level 5) ──────────────────────────────────────────────

/**
 * `<cron>-self-maintaining`: the cron is enabled and in scope for the repo, its
 * newest run of any outcome did not fail, and nothing it raised (an open
 * finding or an open cron-origin task) has sat for over
 * CRON_STALE_FINDING_DAYS. Each failure mode has its own reason.
 */
export function detectSelfMaintaining(
  cronId: string,
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult> {
  const id = `${cronId}-self-maintaining`;
  return guarded(id, async () => {
    const cron = (await deps.systemCrons.list()).find((c) => c.id === cronId);
    if (!cron) return fail(id, `${cronId} is not a known system cron`);
    if (!cron.enabled) return fail(id, `${cronId} cron is disabled`);
    if (cron.repoScope !== "all" && !cron.repos.includes(repo)) {
      return fail(id, `${repo} is outside the scope of the ${cronId} cron`);
    }
    const run = await deps.taskStore.newestRun(cronId, repo);
    if (run?.outcome === "failed") {
      return fail(id, `newest ${cronId} run failed (${run.finishedAt})`);
    }
    const now = deps.clock.now();
    // A non-finite age (unparseable date) counts as stale so it fails closed.
    const stale = (since: string): boolean => {
      const age = daysBetween(since, now);
      return !Number.isFinite(age) || age > CRON_STALE_FINDING_DAYS;
    };
    const [open, ready, tasks] = await Promise.all([
      deps.taskStore.listFindings({
        cronId,
        repo,
        status: "open",
        olderThan: daysAgo(now, CRON_STALE_FINDING_DAYS),
      }),
      deps.taskStore.listFindings({
        cronId,
        repo,
        status: "ready_to_propose",
      }),
      deps.taskStore.listCronTasks(cronId, repo),
    ]);
    const staleFindings =
      open.filter((f) => f.status === "open" && stale(f.firstSeen)).length +
      ready.filter(
        (f) => f.status === "ready_to_propose" && stale(readySince(f)),
      ).length;
    if (staleFindings > 0) {
      return fail(
        id,
        `${staleFindings} open ${cronId} finding(s) older than ${CRON_STALE_FINDING_DAYS} days`,
      );
    }
    const staleTasks = tasks.filter(
      (t) => !CLOSED_TASK_STATUSES.has(t.status) && stale(t.createdAt),
    ).length;
    if (staleTasks > 0) {
      return fail(
        id,
        `${staleTasks} open ${cronId} task(s) for this repo older than ${CRON_STALE_FINDING_DAYS} days`,
      );
    }
    return pass(id, `${cronId} is enabled, in scope, healthy and keeping up`);
  });
}

// ─── Registry ────────────────────────────────────────────────────────────────

export const DETECTORS: Record<
  string,
  (repo: string, deps: DetectorDeps) => Promise<DetectorResult>
> = {
  "default-branch-protected": detectDefaultBranchProtected,
  "docs-fresh": detectDocsFresh,
  "no-critical-security-findings": detectNoCriticalSecurityFindings,
  "test-suite-speed-budget": detectTestSuiteSpeedBudget,
  "suite-passes-clean-checkout": detectSuitePassesCleanCheckout,
  "coverage-at-gate-target": detectCoverageAtGateTarget,
  "no-high-entropy-findings": detectNoHighEntropyFindings,
  "no-stale-duplication-pattern": detectNoStaleDuplicationPattern,
  "no-untriaged-error-7d": detectNoUntriagedError7d,
  "no-untriaged-error-2d": detectNoUntriagedError2d,
  "no-high-security-finding-stale": detectNoHighSecurityFindingStale,
  "pattern-baselines-shrinking": detectPatternBaselinesShrinking,
  "patrol-coverage": detectPatrolCoverage,
};

for (const cronId of OWNER_CRON_IDS) {
  DETECTORS[`${cronId}-self-maintaining`] = (repo, deps) =>
    detectSelfMaintaining(cronId, repo, deps);
}

export const detectorCheckIds: string[] = Object.keys(DETECTORS);

/** Runs every detector for `repo`; never throws. */
export async function runApiDetectors(
  repo: string,
  deps: DetectorDeps,
): Promise<DetectorResult[]> {
  return Promise.all(Object.values(DETECTORS).map((d) => d(repo, deps)));
}
