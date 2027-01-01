#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/pattern-tasks.ts
 *
 * Build the task-store tasks /entropy-fix queues for pattern findings, one per
 * pattern, routed by the pattern's fix route per docs/task-store.md ("Finding
 * routing"): auto → pending dev task, review (the default) → blocked
 * `needs-review:` dev task, hitl → plan (`kind: prd`, `hitl: true`). Every task's
 * acceptance criteria require the fixed baseline entries to be removed. Each
 * task follows references/patrol-task-standard.md (see entropy-task.ts).
 *
 *   bun pattern-tasks.ts <findings.json> --repo org/repo
 *                        [--week YYYY-Www] [--active ids.json]
 *
 *   <findings.json>  the scan handoff ({findings: [...]}) or a bare finding array;
 *                    findings other than `pattern:*` are ignored; a finding's
 *                    optional `judged` object is merged (entropy-task.ts)
 *   --week           ISO week for task ids (default: the current week)
 *   --active         JSON array of active task ids; a pattern with an active task
 *                    from any week is skipped
 *
 * Prints the task array as JSON, in input order. Exit 2 on a usage error.
 */

import { hasActiveWeeklyTask, readPlanArgs } from "./entropy-baseline.ts";
import {
  buildEntropyTask,
  type Judged,
  type PlannedTask,
} from "./entropy-task.ts";
import type { PatternFinding } from "./pattern-findings.ts";

/** The handoff fields the planner reads; `baseline` and `locations` may be absent. */
export type PatternTaskFinding = Pick<
  PatternFinding,
  "ruleId" | "severity" | "category" | "file" | "description" | "route"
> &
  Partial<Pick<PatternFinding, "line" | "baseline" | "locations">> & {
    judged?: Judged;
  };

const RULE_PREFIX = "pattern:";
const MAX_LOCATIONS = 20;

function acceptanceCriteria(id: string, baseline: string): string[] {
  const check =
    "<plugin-root>/scripts/pattern-check.ts --repo . --defaults <plugin-root>/references/patterns";
  return [
    `The violations of pattern \`${id}\` listed in the description are fixed.`,
    `The fixed entries are removed from the baseline file \`${baseline}\` in the same PR ` +
      "(`pattern-check.ts --update-baseline` removes stale entries and never adds; never add entries).",
    `\`${check}\` (<plugin-root> is the shipwright plugin directory) reports zero new and zero stale ` +
      `violations for pattern \`${id}\`; a stale entry left behind fails the gate.`,
    "Test decision: the pattern check is the test for this rule; the existing tests pass, a fix that " +
      "changes behavior adds a test for it, and no test is retired.",
  ];
}

/** Table score by how many files the fix touches. */
const complexityFor = (files: number) => (files <= 2 ? 2 : files <= 5 ? 3 : 4);

/** One task per pattern finding, skipping patterns that already have an active task. */
export function planPatternTasks(
  findings: PatternTaskFinding[],
  repo: string,
  week: string,
  activeTaskIds: string[],
): PlannedTask[] {
  const slug = (repo.split("/").pop() ?? repo).toLowerCase();
  const tasks: PlannedTask[] = [];
  for (const f of findings) {
    if (!f.ruleId.startsWith(RULE_PREFIX)) continue;
    const patternId = f.ruleId.slice(RULE_PREFIX.length);
    // no ":" (git branch) and no "/" (the /tasks/:id/claim route)
    const prefix = `entropy-pattern-${patternId.replaceAll("/", "-")}-${slug}-`;
    if (hasActiveWeeklyTask(prefix, activeTaskIds)) continue;

    const locations = f.locations ?? [
      { file: f.file, line: f.line, state: undefined },
    ];
    const at = (l: (typeof locations)[number]) =>
      `${l.file}${l.line ? `:${l.line}` : ""}${l.state ? ` — ${l.state}` : ""}`;
    const lines = locations.slice(0, MAX_LOCATIONS).map((l) => `- ${at(l)}`);
    const more = locations.length - lines.length;
    if (more > 0)
      lines.push(`(+${more} more — re-run /entropy-fix to see all)`);

    const ruleRoute =
      f.route === "auto" ? "auto" : f.route === "hitl" ? "plan" : "review";
    tasks.push(
      buildEntropyTask({
        id: `${prefix}${week}`,
        repo,
        subject: f.description,
        ruleRoute,
        judged: f.judged,
        body: [
          `Entropy patrol finding: ${f.ruleId} — ${f.description} (${f.severity})`,
          "",
          `Findings (${locations.length} total):`,
          ...lines,
          "",
          `Fix guidance: fix new and known violations the way pattern \`${patternId}\` describes ` +
            "(.shipwright/patterns/ or the plugin's references/patterns/); a stale entry has " +
            "no violation left and only needs removing from the baseline.",
        ].join("\n"),
        ruleLine: `Rule: ${f.ruleId} | Severity: ${f.severity} | Domain: ${f.category}`,
        evidence:
          `deterministic pattern check (pattern-check.ts) reported ${locations.length} location(s) ` +
          `for ${f.ruleId}, first ${at(locations[0])}. Nothing beyond the check was read or confirmed.`,
        risk: "a fix can change behavior at the listed lines; left alone, the violations stay in the repo.",
        question: `${f.description}. Fix the listed violations now, or defer?`,
        recommendation:
          ruleRoute === "plan"
            ? `plan the fix before any code changes because pattern \`${patternId}\` declares \`route: hitl\``
            : `fix the listed violations because pattern \`${patternId}\` applies to this repo and its baseline may only shrink`,
        criteria: acceptanceCriteria(
          patternId,
          f.baseline ?? `.shipwright/patterns/baselines/${patternId}.json`,
        ),
        complexity: complexityFor(new Set(locations.map((l) => l.file)).size),
      }),
    );
  }
  return tasks;
}

const USAGE =
  "usage: pattern-tasks.ts <findings.json> --repo org/repo [--week YYYY-Www] [--active ids.json]";

if (import.meta.main) {
  try {
    const { findings, repo, week, active } = readPlanArgs(
      process.argv.slice(2),
    );
    const tasks = planPatternTasks(
      findings as PatternTaskFinding[],
      repo,
      week,
      active,
    );
    console.log(JSON.stringify(tasks, null, 2));
  } catch (e) {
    console.error(`error: ${(e as Error).message}\n${USAGE}`);
    process.exit(2);
  }
}
