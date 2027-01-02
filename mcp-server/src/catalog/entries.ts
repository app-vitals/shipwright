/**
 * catalog/entries.ts
 * One entry per metric. Later route tasks append their own entry here; the
 * coverage test fails for a route that has neither an entry nor an exclusion.
 */

import type { MetricEntry } from "./types.ts";

const DATE_RANGE = ["accountId", "preset", "from", "to"] as const;
const REPO_RANGE = [...DATE_RANGE, "repo"] as const;
const COMPARABLE = [...REPO_RANGE, "compare"] as const;
const WINDOW = ["repo", "from", "to", "accountId"] as const;
const SINCE_UNTIL = ["repo", "since", "until", "accountId"] as const;

const TASK_STORE = ["task-store"] as const;
const QUALITY_TAB = ["task-store", "quality tab enabled"] as const;
const ADMIN = ["task-store", "admin service"] as const;

export const catalog: readonly MetricEntry[] = [
  // ─── Operations ──────────────────────────────────────────────────────────
  {
    id: "operations-summary",
    title: "Operations summary",
    meaning:
      "The headline pipeline figures for the range: task counts, CI gate results, simplify fixes, coverage, reviews and Shipwright PRs merged. Start here for a health check, then drill into a specific family.",
    unit: "counts and rates per range",
    upstream: "metrics",
    route: "/metrics/summary",
    filters: COMPARABLE,
    buckets: [],
    graphed: false,
    dependencies: TASK_STORE,
  },
  {
    id: "operations-trends",
    title: "Operations trends",
    meaning:
      "Event counts over time, grouped by hour, day or week, for spotting a change in pace or a spike in failures.",
    unit: "events per bucket",
    upstream: "metrics",
    route: "/metrics/trends",
    filters: REPO_RANGE,
    buckets: ["groupBy: hour | day | week"],
    graphed: true,
    dependencies: TASK_STORE,
  },
  {
    id: "features",
    title: "Features",
    meaning:
      "Per feature prefix (the task id prefix, for example MQ or DR): how many tasks, the average hours each took, and the share whose CI passed first time.",
    unit: "tasks, hours, first-pass rate per feature prefix",
    upstream: "metrics",
    route: "/metrics/features",
    filters: REPO_RANGE,
    buckets: [],
    graphed: false,
    dependencies: TASK_STORE,
  },
  {
    id: "merged-prs",
    title: "Merged PRs",
    meaning:
      "Merged pull requests by repo and origin (shipwright, ci, dependency bot, human, unknown) per time bucket. Shows how much of the merged work the factory produced.",
    unit: "merged PRs per bucket",
    upstream: "metrics",
    route: "/metrics/merged-prs",
    filters: COMPARABLE,
    buckets: ["groupBy: day | week (required)"],
    graphed: true,
    dependencies: TASK_STORE,
  },
  {
    id: "coverage",
    title: "Test coverage",
    meaning:
      "The newest coverage snapshot per repo with the line-coverage change since the previous snapshot, a stale flag past 14 days, and a line-coverage trend over the range.",
    unit: "percent of lines covered",
    upstream: "metrics",
    route: "/metrics/coverage",
    filters: REPO_RANGE,
    buckets: [],
    graphed: true,
    dependencies: TASK_STORE,
  },
  {
    id: "pr-outcomes",
    title: "PR outcomes",
    meaning:
      "PR outcomes per context fingerprint window: review state mix, average review cycles, average patch cycles and median time to merge. A time-window correlation, not per-PR attribution.",
    unit: "PRs, cycles per PR, time to merge",
    upstream: "metrics",
    route: "/metrics/pr-outcomes",
    filters: REPO_RANGE,
    buckets: [],
    graphed: false,
    dependencies: TASK_STORE,
  },
  {
    id: "system-crons",
    title: "System crons",
    meaning:
      "Per registered system cron: how often it fired, the tasks it created, and where those tasks ended up (shipped, in flight, stuck, failed, no-op, pending), plus follow-on tasks.",
    unit: "fires and tasks per cron",
    upstream: "metrics",
    route: "/metrics/system-crons",
    filters: DATE_RANGE,
    buckets: [],
    graphed: false,
    dependencies: TASK_STORE,
  },
  {
    id: "readiness",
    title: "Agent readiness",
    meaning:
      "Fleet agent-readiness roll-up: percent of repos at level 3 or above, each repo's level and failing checks with their owner cron, level changes over a window, and a 12-week trend.",
    unit: "percent of repos, readiness level 0-5",
    upstream: "metrics",
    route: "/metrics/readiness",
    filters: ["accountId", "changeWindowDays"],
    buckets: [],
    graphed: true,
    dependencies: TASK_STORE,
  },
  {
    id: "readiness-fleet-summary",
    title: "Agent readiness (task store summary)",
    meaning:
      "The task store's fleet readiness summary that the metrics readiness figure is built from: per-repo level, failing checks and level change over a window.",
    unit: "readiness level 0-5, percent of repos",
    upstream: "task-store",
    route: "/readiness/summary",
    filters: ["accountId", "changeWindowDays"],
    buckets: [],
    graphed: false,
    dependencies: TASK_STORE,
  },

  // ─── Quality ─────────────────────────────────────────────────────────────
  {
    id: "quality-status",
    title: "Quality status",
    meaning:
      "Whether the Quality tab is switched on. Every other quality figure answers 404 while it is off, so check this first.",
    unit: "boolean (enabled)",
    upstream: "metrics",
    route: "/metrics/quality/status",
    filters: [],
    buckets: [],
    graphed: false,
    dependencies: [],
  },
  {
    id: "perfect-pr",
    title: "Perfect PR",
    meaning:
      "Share of Shipwright-origin PRs that were perfect (right commits, CI green first time, review clean), as perfect over perfect plus missed, with each of the three parts, the stricter 30-day outcome and a trend.",
    unit: "ratio of PRs (0-1) per range and per bucket",
    upstream: "metrics",
    route: "/metrics/quality/perfect-pr",
    filters: COMPARABLE,
    buckets: ["groupBy: day | week"],
    graphed: true,
    dependencies: QUALITY_TAB,
  },
  {
    id: "quality-stages",
    title: "Stages",
    meaning:
      "The numbers behind the six stage cards (PRD, plan session, dev task, review, patch, ship). A number that cannot be computed is null, never 0.",
    unit: "counts, durations and rates per stage",
    upstream: "metrics",
    route: "/metrics/quality/stages",
    filters: REPO_RANGE,
    buckets: [],
    graphed: false,
    dependencies: QUALITY_TAB,
  },
  {
    id: "quality-reviewers",
    title: "Reviewers",
    meaning:
      "One row per reviewer type: passes, findings returned, survived, posted, caught alone, findings per pass and the share upheld.",
    unit: "passes and findings per reviewer type; ratio 0-1",
    upstream: "metrics",
    route: "/metrics/quality/reviewers",
    filters: REPO_RANGE,
    buckets: [],
    graphed: false,
    dependencies: QUALITY_TAB,
  },
  {
    id: "quality-blocks",
    title: "Blocked work",
    meaning:
      "Blocks started in the range: how many are still open, the share with a named reason (named over total), categories with their reason codes and time blocked, a weekly trend, the most frequent unnamed reason texts, how reasons arrived (sent, parsed and missing shares, missing by writing method) and the tasks waiting on an earlier task now.",
    unit: "blocks and milliseconds blocked",
    upstream: "metrics",
    route: "/metrics/quality/blocks",
    filters: REPO_RANGE,
    buckets: [],
    graphed: true,
    dependencies: QUALITY_TAB,
  },
  {
    id: "sibling-usefulness",
    title: "Sibling usefulness",
    meaning:
      "How useful sibling repos were to reviews: reviews that were offered or opened a sibling, advisory findings, how many were verified, and scan duration.",
    unit: "reviews and findings per repo; ratio 0-1; milliseconds",
    upstream: "metrics",
    route: "/metrics/quality/sibling-usefulness",
    filters: REPO_RANGE,
    buckets: [],
    graphed: false,
    dependencies: QUALITY_TAB,
  },
  {
    id: "adherence",
    title: "Adherence",
    meaning:
      "Skill adherence per command (dev-task, review, patch): judged runs, adherent runs, and per required step how many followed, skipped or could not be measured.",
    unit: "runs and steps",
    upstream: "metrics",
    route: "/metrics/quality/adherence",
    filters: DATE_RANGE,
    buckets: [],
    graphed: false,
    dependencies: [...QUALITY_TAB, "admin service"],
  },
  {
    id: "adherence-trend",
    title: "Adherence trend",
    meaning:
      "Adherence over time: per command and day or week bucket, the judged runs, adherent runs, rate and per required step the followed, skipped and unmeasured counts. Use it to see when adherence moved.",
    unit: "runs and steps per bucket",
    upstream: "metrics",
    route: "/metrics/quality/adherence/trend",
    filters: [...DATE_RANGE, "repo", "command", "agent"],
    buckets: ["groupBy: day | week"],
    graphed: false,
    dependencies: [...QUALITY_TAB, "admin service"],
  },
  {
    id: "adherence-compare",
    title: "Adherence compared with the previous period",
    meaning:
      "One command (default dev-task) over the range against the equal-length period before: each period's rate and runs, the change, and when both have enough runs the steps skipped more often, the reasons given and splits by repo, agent, command variant and plugin version.",
    unit: "runs; rate 0-1; skipped share per step",
    upstream: "metrics",
    route: "/metrics/quality/adherence/compare",
    filters: [...DATE_RANGE, "repo", "command", "agent", "compare", "minRuns"],
    buckets: [],
    graphed: false,
    dependencies: [...QUALITY_TAB, "admin service"],
  },
  {
    id: "adherence-skipped",
    title: "Skipped required steps",
    meaning:
      "The rows behind the skipped-steps export: one per skipped required step of a run, with run id, repo, PR number, step, status, the stated reason and where it came from. Paged with limit and offset.",
    unit: "rows (one per skipped step)",
    upstream: "metrics",
    route: "/metrics/quality/adherence/skipped",
    filters: [...DATE_RANGE, "repo", "command", "agent", "limit", "offset"],
    buckets: [],
    graphed: false,
    dependencies: [...QUALITY_TAB, "admin service"],
  },
  {
    id: "adherence-runs",
    title: "Adherence runs on one item",
    meaning:
      "Every dev-task, review and patch run on one task or PR, oldest first, each with its required steps as ran, skipped or unmeasured and the stored reason for a skip. Needs itemId; the range is optional.",
    unit: "runs and steps",
    upstream: "metrics",
    route: "/metrics/quality/adherence/runs",
    filters: ["itemId", "accountId", "preset", "from", "to", "command"],
    buckets: [],
    graphed: false,
    dependencies: [...QUALITY_TAB, "admin service"],
  },
  {
    id: "back-to-the-plan",
    title: "Back to the plan",
    meaning:
      "Task outcomes grouped by planned complexity and planned model, with pass-out-of-known for the three verdict parts and overall, plus plans of ten or more tasks.",
    unit: "tasks; pass out of known (ratio 0-1)",
    upstream: "metrics",
    route: "/metrics/quality/plan",
    filters: REPO_RANGE,
    buckets: ["planned complexity", "planned model"],
    graphed: false,
    dependencies: QUALITY_TAB,
  },

  // ─── Task store records ──────────────────────────────────────────────────
  {
    id: "block-episodes",
    title: "Block episodes",
    meaning:
      "How long work sat blocked, summarised by reason code, by category and by who resolved it (human, automation, unknown).",
    unit: "episodes and milliseconds blocked",
    upstream: "task-store",
    route: "/block-episodes/summary",
    filters: WINDOW,
    buckets: ["reason code", "resolver", "category"],
    graphed: true,
    dependencies: TASK_STORE,
  },
  {
    id: "ci-results",
    title: "CI results",
    meaning:
      "CI flake summary by workflow name and phase: runs, failures and how often a rerun turned a failure green.",
    unit: "workflow runs",
    upstream: "task-store",
    route: "/ci-results/summary",
    filters: ["repo", "workflowName", "phase", "since", "until", "accountId"],
    buckets: ["workflow name", "phase"],
    graphed: false,
    dependencies: TASK_STORE,
  },
  {
    id: "verification-checks",
    title: "Verification checks",
    meaning:
      "Count of verification checks by check name and status over a range, showing which checks fail most often.",
    unit: "check outcomes",
    upstream: "task-store",
    route: "/verification-checks/summary",
    filters: ["from", "to", "accountId"],
    buckets: ["check name", "status"],
    graphed: false,
    dependencies: TASK_STORE,
  },
  {
    id: "gate-events",
    title: "Gate events",
    meaning:
      "PR gate events, oldest first: each change of a pull request's gate state with its new value and time. A list, not an aggregate, paged by cursor.",
    unit: "events",
    upstream: "task-store",
    route: "/gate-events",
    filters: ["repo", "since", "accountId", "limit", "cursor"],
    buckets: [],
    graphed: false,
    dependencies: TASK_STORE,
  },
  {
    id: "review-pass-summary",
    title: "Review-pass summary",
    meaning:
      "Review passes by reviewer type: passes, findings returned, survived verification, posted, and caught only by that reviewer.",
    unit: "passes and findings",
    upstream: "task-store",
    route: "/review-passes/summary",
    filters: SINCE_UNTIL,
    buckets: ["reviewer type"],
    graphed: false,
    dependencies: TASK_STORE,
  },
  {
    id: "review-findings",
    title: "Review findings",
    meaning:
      "Counts of review findings grouped by severity, category, reviewer, verification and repo, optionally bucketed by day or ISO week.",
    unit: "findings",
    upstream: "task-store",
    route: "/review-findings/summary",
    filters: ["groupBy", "bucket", "repo", "from", "to", "accountId"],
    buckets: [
      "groupBy: severity | category | reviewer | verification | repo (required)",
      "bucket: day | week",
    ],
    graphed: false,
    dependencies: TASK_STORE,
  },
  {
    id: "cron-runs",
    title: "Cron runs",
    meaning:
      "Per-repo cron run history, newest first: which cron ran on which repo, its outcome and when. A list, not an aggregate, paged by cursor.",
    unit: "runs",
    upstream: "task-store",
    route: "/cron-runs",
    filters: [
      "cronId",
      "repo",
      "includeDetail",
      "limit",
      "accountId",
      "cursor",
    ],
    buckets: [],
    graphed: false,
    dependencies: TASK_STORE,
  },
  {
    id: "run-cost-tokens-duration",
    title: "Run cost, tokens and duration",
    meaning:
      "Cron runs started in the range with cost, tokens (input, output, cache read, cache creation) and duration of completed runs, by command, agent and UTC day. Cron runs carry no repo, so a repo filter is a 400.",
    unit: "runs; US dollars; tokens; milliseconds",
    upstream: "metrics",
    route: "/metrics/runs/summary",
    filters: DATE_RANGE,
    buckets: ["byCommand", "byAgent", "byDay"],
    graphed: false,
    dependencies: ADMIN,
  },
];
