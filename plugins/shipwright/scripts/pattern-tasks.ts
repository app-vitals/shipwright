#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/pattern-tasks.ts
 *
 * Build the task-store tasks /entropy-fix queues for pattern findings, one per
 * pattern, routed by the pattern's fix route per docs/task-store.md ("Finding
 * routing"): auto → pending dev task, review (the default) → blocked
 * `needs-review:` dev task, hitl → plan (`kind: prd`, `hitl: true`). Every task's
 * acceptance criteria require the fixed baseline entries to be removed.
 *
 *   bun pattern-tasks.ts <findings.json> --repo org/repo
 *                        [--week YYYY-Www] [--active ids.json]
 *
 *   <findings.json>  the scan handoff ({findings: [...]}) or a bare finding array;
 *                    findings other than `pattern:*` are ignored
 *   --week           ISO week for task ids (default: the current week)
 *   --active         JSON array of active task ids; a pattern with an active task
 *                    from any week is skipped
 *
 * Prints the task array as JSON, in input order. Exit 2 on a usage error.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { SystemClock } from "./clock.ts";
import {
  hasActiveWeeklyTask,
  isoWeek,
  type PlannedTask,
} from "./entropy-baseline.ts";
import type { PatternFinding } from "./pattern-findings.ts";

/** The handoff fields the planner reads; `baseline` and `locations` may be absent. */
export type PatternTaskFinding = Pick<
  PatternFinding,
  "ruleId" | "severity" | "category" | "file" | "description" | "route"
> &
  Partial<Pick<PatternFinding, "line" | "baseline" | "locations">>;

export type PatternTask = Omit<PlannedTask, "kind" | "branch" | "hitl"> & {
  kind: "dev" | "prd";
  branch?: string;
  hitl: boolean;
  priority: "low";
  acceptanceCriteria: string[];
};

const RULE_PREFIX = "pattern:";
const MAX_LOCATIONS = 20;

function acceptanceCriteria(
  id: string,
  baseline: string,
  plan: boolean,
): string[] {
  const check =
    "<plugin-root>/scripts/pattern-check.ts --repo . --defaults <plugin-root>/references/patterns";
  const criteria = [
    `The violations of pattern \`${id}\` listed in the description are fixed.`,
    `The fixed entries are removed from the baseline file \`${baseline}\` in the same PR ` +
      "(`pattern-check.ts --update-baseline` removes stale entries and never adds; never add entries).",
    `\`${check}\` (<plugin-root> is the shipwright plugin directory) reports zero new and zero stale ` +
      `violations for pattern \`${id}\`; a stale entry left behind fails the gate.`,
  ];
  return plan
    ? criteria.map(
        (c) => `Every follow-on fix task planned from this requires: ${c}`,
      )
    : criteria;
}

function description(f: PatternTaskFinding, id: string, route: string): string {
  const locations = f.locations ?? [
    { file: f.file, line: f.line, state: undefined },
  ];
  const lines = locations
    .slice(0, MAX_LOCATIONS)
    .map(
      (l) =>
        `- ${l.file}${l.line ? `:${l.line}` : ""}${l.state ? ` — ${l.state}` : ""}`,
    );
  const more = locations.length - lines.length;
  if (more > 0) lines.push(`(+${more} more — re-run /entropy-fix to see all)`);
  return [
    `Entropy patrol finding: ${f.ruleId} — ${f.description} (${f.severity})`,
    "",
    `Findings (${locations.length} total):`,
    ...lines,
    "",
    `Fix guidance: fix new and known violations the way pattern \`${id}\` describes ` +
      "(.shipwright/patterns/ or the plugin's references/patterns/); a stale entry has " +
      "no violation left and only needs removing from the baseline.",
    "",
    `Rule: ${f.ruleId} | Severity: ${f.severity} | Domain: ${f.category} | Route: ${route}`,
  ].join("\n");
}

/** One task per pattern finding, skipping patterns that already have an active task. */
export function planPatternTasks(
  findings: PatternTaskFinding[],
  repo: string,
  week: string,
  activeTaskIds: string[],
): PatternTask[] {
  const slug = (repo.split("/").pop() ?? repo).toLowerCase();
  const tasks: PatternTask[] = [];
  for (const f of findings) {
    if (!f.ruleId.startsWith(RULE_PREFIX)) continue;
    const patternId = f.ruleId.slice(RULE_PREFIX.length);
    // no ":" (git branch) and no "/" (the /tasks/:id/claim route)
    const prefix = `entropy-pattern-${patternId.replaceAll("/", "-")}-${slug}-`;
    if (hasActiveWeeklyTask(prefix, activeTaskIds)) continue;

    const id = `${prefix}${week}`;
    const route =
      f.route === "auto" ? "auto" : f.route === "hitl" ? "plan" : "review";
    const plan = route === "plan";
    const base = {
      id,
      title: `Entropy ${plan ? "plan" : "fix"}: ${f.description}`,
      source: "entropy-fix" as const,
      originKind: "cron" as const,
      originRef: "entropy-patrol" as const,
      repo,
      layer: "Shared" as const,
      priority: "low" as const,
      acceptanceCriteria: acceptanceCriteria(
        patternId,
        f.baseline ?? `.shipwright/patterns/baselines/${patternId}.json`,
        plan,
      ),
      description: description(f, patternId, route),
    };
    if (plan) {
      tasks.push({ ...base, kind: "prd", status: "pending", hitl: true });
      continue;
    }
    const dev = {
      ...base,
      kind: "dev" as const,
      branch: `fix/${id.toLowerCase()}`,
      hitl: false,
    };
    tasks.push(
      route === "auto"
        ? { ...dev, status: "pending" }
        : {
            ...dev,
            status: "blocked",
            blockedReason: `needs-review: ${f.description}. Fix the listed violations now, or defer?`,
          },
    );
  }
  return tasks;
}

const USAGE =
  "usage: pattern-tasks.ts <findings.json> --repo org/repo [--week YYYY-Www] [--active ids.json]";

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf-8"));

function main(argv: string[]): PatternTask[] {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      week: { type: "string" },
      active: { type: "string" },
    },
  });
  const [file, ...extra] = positionals;
  if (!file || extra.length) throw new Error("expected one findings file");
  if (!/^[\w.-]+\/[\w.-]+$/.test(values.repo ?? ""))
    throw new Error("--repo org/repo is required");
  const week = values.week ?? isoWeek(SystemClock().now());
  if (!/^\d{4}-W\d{2}$/.test(week)) throw new Error("--week must be YYYY-Www");

  const input = readJson(file);
  const findings = Array.isArray(input) ? input : input?.findings;
  if (!Array.isArray(findings))
    throw new Error(`${file}: expected a finding array or {findings: [...]}`);
  const active = values.active ? readJson(values.active) : [];
  if (!Array.isArray(active))
    throw new Error(`${values.active}: expected an array of task ids`);

  return planPatternTasks(findings, values.repo as string, week, active);
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
  } catch (e) {
    console.error(`error: ${(e as Error).message}\n${USAGE}`);
    process.exit(2);
  }
}
