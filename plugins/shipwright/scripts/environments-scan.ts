#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/environments-scan.ts
 *
 * Detection, doc rendering and task planning for the environments patrol
 * (RDY-3.2). Covers the readiness `environments` owner checks: lockfile,
 * pinned tool versions, preview environment, structured logging, error
 * tracking, tracing/metrics and staged/canary deploy.
 *
 * The repo's waivers and `met` entries (environments-decisions.ts) are applied
 * to the findings; GitHub is read only to check the CI job of a `met` entry.
 *
 * Pure over an injected RepoIO (a file listing + reader), Clock and GitHub
 * client, so integration tests run against fixture repos in temp dirs. The
 * skills do the git, PR, task-store and run-recording work; this script decides.
 *
 * CLI:
 *   scan  --repo org/repo --root DIR [--doc docs/patrols/environments.md]
 *         [--active-tasks FILE] [--out FILE]
 *         prints {findings, waivers, met, unknown, doc, materiallyChanged,
 *         violations, tasks, metrics}
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ghSettingsClient } from "./agent-readiness-scorer.ts";
import { type Model, modelFor } from "./check-helpers.ts";
import {
  isMaterialChange,
  renderPatrolDoc,
  type Violation,
  validatePatrolDoc,
} from "./check-patrol-docs.ts";
import { type Clock, SystemClock } from "./clock.ts";
import type { EnvCheckId } from "./environments-checks.ts";
import {
  decideEnvironmentChecks,
  type EnvDecision,
} from "./environments-decisions.ts";
import {
  ENV_GUIDANCE,
  guidanceDetails,
  renderGuidance,
} from "./environments-guidance.ts";
import type { GitHubActionsClient } from "./readiness-api-detectors.ts";
import {
  detectDependenciesPinned,
  detectErrorTrackingConfigured,
  detectPreviewEnvironment,
  detectStagedCanaryDeploy,
  detectStructuredLogging,
  detectToolVersionsPinned,
  detectTracingMetricsInstrumented,
  type ReadinessReader,
} from "./readiness-detectors.ts";

export type Route = "auto" | "review" | "plan";
export interface EnvFinding {
  id: EnvCheckId;
  title: string;
  why: string;
  route: Route;
  /** Lower = higher priority. */
  priority: number;
  paths: string[];
  /** Options a human picks from (review route). */
  choices?: string[];
  /** A recorded `met` entry's CI job no longer holds; `why` names it. */
  metFailed?: boolean;
}

export interface RepoIO {
  /** Repo-relative file paths (no node_modules / .git). */
  listFiles(): string[];
  readFile(path: string): string | null;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "vendor", "dist", "build"]);

export function dirIO(root: string): RepoIO {
  const files: string[] = [];
  const walk = (rel: string) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(rel ? `${rel}/${e.name}` : e.name);
      } else files.push(rel ? `${rel}/${e.name}` : e.name);
    }
  };
  walk("");
  return {
    listFiles: () => files,
    readFile: (p) => {
      const abs = join(root, p);
      return existsSync(abs) ? readFileSync(abs, "utf8") : null;
    },
  };
}

// ─── Detection ────────────────────────────────────────────────────────────────

const MANIFEST_RE =
  /(^|\/)(package\.json|go\.mod|Cargo\.toml|Gemfile|pyproject\.toml|requirements[^/]*\.txt|pom\.xml|build\.gradle(\.kts)?)$/;
// Used only to cite the bring-up file in the preview finding; the scorer decides pass/fail.
const BRINGUP_FILE_RE =
  /(^|\/)(docker-compose[^/]*\.ya?ml|compose\.ya?ml|Tiltfile|skaffold\.ya?ml)$/;
const RUNNER_FILE_RE =
  /(^|\/)(Taskfile\.ya?ml|Makefile|justfile|Justfile|package\.json)$/;
const BRINGUP_TARGET_RE =
  /["']?(preview|stack|up|dev:up|dev-up|start:all|bootstrap)[\w:-]*["']?\s*:/i;

export function readerOf(io: RepoIO): ReadinessReader {
  const files = io.listFiles();
  return {
    listFiles: () => files,
    read: (p) => io.readFile(p) ?? undefined,
  };
}

/** What the detectors find, before the repo's own entries are applied. */
export function scanRepo(io: RepoIO): EnvFinding[] {
  const reader = readerOf(io);
  const files = reader.listFiles();
  const manifests = files.filter((f) => MANIFEST_RE.test(f));
  const out: EnvFinding[] = [];

  if (detectDependenciesPinned(reader) === "fail") {
    out.push({
      id: "lockfile",
      title: "Dependencies not pinned",
      why: "no lockfile committed, so installs are not reproducible",
      route: "auto",
      priority: 2,
      paths: manifests.slice(0, 5),
    });
  }

  if (detectToolVersionsPinned(reader) === "fail" && manifests.length > 0) {
    out.push({
      id: "tool-versions",
      title: "Tool versions not pinned",
      why: "no tool-version file, container or devcontainer fixes the runtime",
      route: "auto",
      priority: 2,
      paths: manifests.slice(0, 5),
    });
  }

  const workflows = files.filter((f) =>
    /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f),
  );

  // Shared checks: the scorer decides; anything but "pass" (fail or n/a) files.
  if (detectPreviewEnvironment(reader) !== "pass") {
    const entryPoints = files.filter(
      (f) =>
        BRINGUP_FILE_RE.test(f) ||
        (RUNNER_FILE_RE.test(f) &&
          BRINGUP_TARGET_RE.test(io.readFile(f) ?? "")),
    );
    out.push({
      id: "preview-environment",
      title: "No preview environment",
      why:
        entryPoints.length === 0
          ? "no bring-up entry point (compose file, task or make target) starts the stack from a PR's source"
          : "a bring-up entry point exists but no CI job runs tests against it",
      route: "plan",
      priority: 3,
      paths: entryPoints.length > 0 ? entryPoints : workflows.slice(0, 3),
    });
  }

  if (detectStructuredLogging(reader) !== "pass") {
    out.push({
      id: "structured-logging",
      title: "No structured logging",
      why: "no structured logging library found in the dependencies or source",
      route: "review",
      priority: 4,
      paths: manifests.slice(0, 3),
      choices: ["pino / structlog / slog for the repo's language"],
    });
  }

  if (detectErrorTrackingConfigured(reader) !== "pass") {
    out.push({
      id: "error-tracking",
      title: "No error tracking",
      why: "no error-tracking SDK is a dependency; pick a provider before wiring it",
      route: "review",
      priority: 3,
      paths: manifests.slice(0, 3),
      choices: ["Sentry", "Rollbar", "Bugsnag"],
    });
  }

  if (detectTracingMetricsInstrumented(reader) !== "pass") {
    out.push({
      id: "tracing-metrics",
      title: "No tracing or metrics",
      why: "no OpenTelemetry, Prometheus or StatsD client is a dependency, and no Sentry metric is sent",
      route: "plan",
      priority: 5,
      paths: manifests.slice(0, 3),
    });
  }

  if (detectStagedCanaryDeploy(reader) !== "pass") {
    out.push({
      id: "staged-canary",
      title: "No staged or canary deploy",
      why: "no workflow or manifest stages a rollout or runs a canary",
      route: "plan",
      priority: 6,
      paths: workflows.slice(0, 3),
    });
  }
  return out;
}

// ─── Doc ──────────────────────────────────────────────────────────────────────

/** Checks the repo's entries decided, listed apart from the findings. */
export interface DecidedChecks {
  /** Waived by an active entry. */
  waivers: CheckNote[];
  /** Goal met another way, with the CI job that proves it. */
  met: CheckNote[];
  /** CI status unreadable: neither passed nor reported as a finding. */
  unknown: CheckNote[];
}

export interface CheckNote {
  check: EnvCheckId;
  reason: string;
}

export function renderEnvironmentsDoc(
  findings: EnvFinding[],
  decided: Partial<DecidedChecks> = {},
): string {
  const doc = renderPatrolDoc({
    title: "Environments patrol",
    items: findings.map((f) => ({
      priority: f.priority,
      title: f.title,
      why: f.choices ? `${f.why} (options: ${f.choices.join(", ")})` : f.why,
      details: guidanceDetails(f.id),
      paths: f.paths.length > 0 ? f.paths : ["."],
    })),
  });
  const body = findings.length === 0 ? `${doc}\nNo open items.\n` : doc;
  const section = (heading: string, notes: CheckNote[] = []) =>
    notes.length === 0
      ? ""
      : `\n## ${heading}\n\n${notes.map((n) => `- **${n.check}** — ${n.reason}`).join("\n")}\n`;
  return [
    body,
    section("Met another way", decided.met),
    section("Waived checks", decided.waivers),
    section("Not checked", decided.unknown),
  ].join("");
}

// ─── Tasks ────────────────────────────────────────────────────────────────────

export interface ActiveTask {
  id: string;
  status: string;
}

export interface PlannedTask {
  id: string;
  title: string;
  source: "environments-fix";
  originKind: "cron";
  originRef: "environments";
  repo: string;
  kind: "dev" | "prd";
  status: "pending" | "blocked";
  hitl: boolean;
  layer: "Shared";
  branch?: string;
  blockedReason?: string;
  reasonCode?: "needs_review";
  acceptanceCriteria: string[];
  complexity: number;
  model: Model;
  description: string;
}

export function isoWeekSuffix(d: Date): string {
  const t = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  );
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((t.getTime() - yearStart) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

const ACTIVE = new Set([
  "pending",
  "in_progress",
  "blocked",
  "pr_open",
  "approved",
]);

/** Replaces a check's guidance when its `met` entry no longer holds. */
const MET_REPAIR = {
  recommendation:
    "repair that job or its `met` entry before changing the setup because the repo already records that it meets the goal that way",
  risk: "if changed, a job or entry edited only to pass can hide a real gap; if left, nothing proves the goal is still met",
  acceptance:
    "The job named in the `met` entry runs on pull requests and passes again, or the entry names a job that does and that proves the same goal",
  testDecision:
    "the tests that job runs are repaired, not skipped or weakened; no new tests unless the repair adds logic; none retired",
  complexity: 3,
} as const;

/** The fields references/patrol-task-standard.md asks of a planned task. */
function standardFields(f: EnvFinding) {
  const g = f.metFailed ? MET_REPAIR : ENV_GUIDANCE[f.id];
  return {
    recommendation: `Recommendation: ${g.recommendation}.`,
    judgment: [
      "Verdict: real debt",
      `Evidence: environments-scan read ${f.paths.join(", ") || "the repo's file list"}: ${f.why}.`,
      `Risk: ${g.risk}.`,
    ].join("\n"),
    acceptanceCriteria: [
      `environments-scan no longer reports ${f.id}`,
      g.acceptance,
      `Test decision: ${g.testDecision}`,
    ],
    complexity: g.complexity,
    model: modelFor(g.complexity),
  };
}

/** One task per finding; skips findings that already have an active task. */
export function planTasks(
  findings: EnvFinding[],
  repo: string,
  active: ActiveTask[],
  clock: Clock,
): PlannedTask[] {
  const slug = (repo.split("/").pop() ?? repo).toLowerCase();
  const week = isoWeekSuffix(clock.now());
  const tasks: PlannedTask[] = [];
  for (const f of findings) {
    const prefix = `environments-${f.id}-${slug}-`;
    if (active.some((a) => a.id.startsWith(prefix) && ACTIVE.has(a.status)))
      continue;
    const { recommendation, judgment, ...fields } = standardFields(f);
    // Repairing a `met` entry's job is not a choice between new setups.
    const choices = f.metFailed ? undefined : f.choices;
    // A blocked task carries its recommendation in blockedReason instead.
    const lines =
      f.route === "plan" ? `${judgment}\n${recommendation}` : judgment;
    const base = {
      ...fields,
      id: `${prefix}${week}`,
      source: "environments-fix" as const,
      originKind: "cron" as const,
      originRef: "environments" as const,
      repo,
      layer: "Shared" as const,
      description: `Environments patrol finding: ${f.title}\n\n${f.why}\n\nPaths: ${f.paths.join(", ")}${choices ? `\nOptions: ${choices.join(", ")}` : ""}\n\n${renderGuidance(f.id)}\n\n${lines}\n\nCheck: ${f.id} | Route: ${f.route}`,
    };
    if (f.route === "plan") {
      tasks.push({
        ...base,
        title: `Environments plan: ${f.title}`,
        kind: "prd",
        status: "pending",
        hitl: true,
      });
    } else {
      const branch = `fix/${base.id.toLowerCase()}`;
      tasks.push(
        f.route === "review"
          ? {
              ...base,
              title: `Environments fix: ${f.title}`,
              kind: "dev",
              branch,
              status: "blocked",
              hitl: false,
              blockedReason: `needs-review: ${choices ? `choose one of ${choices.join(", ")}` : f.why}. ${recommendation}`,
              reasonCode: "needs_review",
            }
          : {
              ...base,
              title: `Environments fix: ${f.title}`,
              kind: "dev",
              branch,
              status: "pending",
              hitl: false,
            },
      );
    }
  }
  return tasks;
}

// ─── Run ──────────────────────────────────────────────────────────────────────

export interface RunResult extends DecidedChecks {
  findings: EnvFinding[];
  doc: string;
  violations: Violation[];
  materiallyChanged: boolean;
  tasks: PlannedTask[];
  metrics: {
    outcome: "ok" | "no_op";
    findings: number;
    auto: number;
    review: number;
    plan: number;
  };
}

/** Throws when the suppressions file is invalid. */
export async function runEnvironmentsScan(opts: {
  repo: string;
  io: RepoIO;
  clock: Clock;
  github: GitHubActionsClient;
  currentDoc: string | null;
  activeTasks: ActiveTask[];
}): Promise<RunResult> {
  const decisions = await decideEnvironmentChecks({
    ...opts,
    reader: readerOf(opts.io),
  });
  const having = (result: EnvDecision["result"]): CheckNote[] =>
    [...decisions].flatMap(([check, d]) =>
      d.result === result ? [{ check, reason: d.reason }] : [],
    );
  const decided: DecidedChecks = {
    waivers: having("n/a"),
    met: having("pass"),
    unknown: having("unknown"),
  };
  const findings = scanRepo(opts.io).flatMap((f) => {
    const d = decisions.get(f.id);
    if (!d) return [f];
    return d.result === "fail"
      ? [{ ...f, why: d.reason, metFailed: true }]
      : [];
  });
  const doc = renderEnvironmentsDoc(findings, decided);
  const materiallyChanged = isMaterialChange(opts.currentDoc, doc);
  const tasks = planTasks(findings, opts.repo, opts.activeTasks, opts.clock);
  const count = (r: Route) =>
    tasks.filter((t) =>
      r === "plan"
        ? t.kind === "prd"
        : r === "review"
          ? t.status === "blocked"
          : t.kind === "dev" && t.status === "pending",
    ).length;
  return {
    findings,
    ...decided,
    doc,
    violations: validatePatrolDoc(doc),
    materiallyChanged,
    tasks,
    metrics: {
      outcome: tasks.length > 0 || materiallyChanged ? "ok" : "no_op",
      findings: findings.length,
      auto: count("auto"),
      review: count("review"),
      plan: count("plan"),
    },
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (n: string) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const repo = flag("repo");
  const root = flag("root");
  if (args[0] !== "scan" || !repo || !root) {
    console.error(
      "usage: environments-scan.ts scan --repo org/repo --root DIR [--doc PATH] [--active-tasks FILE] [--out FILE]",
    );
    process.exit(2);
  }
  const docPath = join(root, flag("doc") ?? "docs/patrols/environments.md");
  const activePath = flag("active-tasks");
  let result: RunResult;
  try {
    result = await runEnvironmentsScan({
      repo,
      io: dirIO(root),
      clock: SystemClock(),
      github: ghSettingsClient(),
      currentDoc: existsSync(docPath) ? readFileSync(docPath, "utf8") : null,
      activeTasks: activePath
        ? JSON.parse(readFileSync(activePath, "utf8"))
        : [],
    });
  } catch (e) {
    console.error(`environments-scan: ${(e as Error).message}`);
    process.exit(1);
  }
  const json = JSON.stringify(result, null, 2);
  const out = flag("out");
  if (out) writeFileSync(out, json);
  else console.log(json);
  process.exit(result.violations.length > 0 ? 1 : 0);
}
