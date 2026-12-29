#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/pattern-tasks.ts
 *
 * Build the task-store tasks /entropy-fix queues for pattern findings, one per
 * pattern, routed by the pattern's fix route per docs/task-store.md ("Finding
 * routing"): auto → pending dev task, review (the default) → blocked
 * `needs-review:` dev task, hitl → plan (`kind: prd`, `hitl: true`). An enforced
 * pattern's acceptance criteria require the fixed baseline entries to be removed.
 * A candidate pattern's finding (candidate-judgments.ts) has a judged reason and
 * risk per hit and no baseline, and gives one task per route.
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
import type { CandidateFinding, PatternFinding } from "./pattern-findings.ts";

/** The handoff fields the planner reads; the optional ones may be absent. */
export type PatternTaskFinding = Pick<
  PatternFinding,
  "ruleId" | "severity" | "category" | "file" | "description" | "route"
> &
  Partial<
    Pick<PatternFinding, "line" | "baseline" | "locations" | "patternId">
  > &
  Partial<Pick<CandidateFinding, "candidates">>;

export type PatternTask = PlannedTask & {
  priority: "low";
  acceptanceCriteria: string[];
};

const RULE_PREFIX = "pattern:";
const MAX_LOCATIONS = 20;

const RESOLUTION =
  "How to resolve each hit: fix it; or, if the rule is wrong, improve or retire the rule (its pattern file); " +
  "or, as a last resort, add an exemption (`patternExemptions` in .shipwright/suppressions.yml), " +
  "which a person must approve.";
const PLANNING_ONLY =
  "Unless a person already approved it here, a resolution that changes who can access what, adds a feature, " +
  "or may add a blocking check or block pull requests or other work needs planning first: stop and say so.";

function acceptanceCriteria(
  id: string,
  f: PatternTaskFinding,
  plan: boolean,
): string[] {
  const criteria = f.candidates
    ? [
        `Every candidate of pattern \`${id}\` listed in the description is resolved: fixed, or no longer ` +
          "reported because the rule improved, or covered by an exemption a person approved.",
      ]
    : enforcedCriteria(
        id,
        f.baseline ?? `.shipwright/patterns/baselines/${id}.json`,
      );
  return plan
    ? criteria.map(
        (c) => `Every follow-on fix task planned from this requires: ${c}`,
      )
    : criteria;
}

function enforcedCriteria(id: string, baseline: string): string[] {
  const check =
    "<plugin-root>/scripts/pattern-check.ts --repo . --defaults <plugin-root>/references/patterns";
  return [
    `Every violation of pattern \`${id}\` listed in the description is resolved: fixed, or no longer ` +
      "reported because the rule improved, or covered by an exemption a person approved.",
    `The resolved entries are removed from the baseline file \`${baseline}\` in the same PR ` +
      "(`pattern-check.ts --update-baseline` removes stale entries and never adds; never add entries).",
    `\`${check}\` (<plugin-root> is the shipwright plugin directory) reports zero new and zero stale ` +
      `violations for pattern \`${id}\`; a stale entry left behind fails the gate.`,
  ];
}

/** One line per finding location, before the cap. */
function findingLines(f: PatternTaskFinding): string[] {
  if (f.candidates)
    return f.candidates.map(
      (c) => `- ${c.file}:${c.lines.join(",")} — ${c.reason} Risk: ${c.risk}`,
    );
  const locations = f.locations ?? [
    { file: f.file, line: f.line, state: undefined },
  ];
  return locations.map(
    (l) =>
      `- ${l.file}${l.line ? `:${l.line}` : ""}${l.state ? ` — ${l.state}` : ""}`,
  );
}

function description(f: PatternTaskFinding, id: string, route: string): string {
  const all = findingLines(f);
  const lines = all.slice(0, MAX_LOCATIONS);
  const more = all.length - lines.length;
  if (more > 0) lines.push(`(+${more} more — re-run /entropy-fix to see all)`);
  return [
    `Entropy patrol finding: ${f.ruleId} — ${f.description} (${f.severity})`,
    "",
    `Findings (${all.length} total):`,
    ...lines,
    "",
    `Fix guidance: fix ${f.candidates ? "each candidate" : "new and known violations"} the way pattern \`${id}\` describes ` +
      "(.shipwright/patterns/ or the plugin's references/patterns/)" +
      (f.candidates
        ? "."
        : "; a stale entry has no violation left and only needs removing from the baseline."),
    "",
    route === "plan" ? RESOLUTION : `${RESOLUTION} ${PLANNING_ONLY}`,
    "",
    `Rule: ${f.ruleId} | Severity: ${f.severity} | Domain: ${f.category} | Route: ${route}`,
  ].join("\n");
}

/** One task per pattern finding, skipping rule ids that already have an active task. */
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
    const ruleKey = f.ruleId.slice(RULE_PREFIX.length);
    const patternId = f.patternId ?? ruleKey;
    // no ":" (git branch) and no "/" (the /tasks/:id/claim route)
    const prefix = `entropy-pattern-${ruleKey.replaceAll("/", "-")}-${slug}-`;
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
      acceptanceCriteria: acceptanceCriteria(patternId, f, plan),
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
            blockedReason: `needs-review: ${f.description}. Fix the listed ${f.candidates ? "candidates" : "violations"} now, or defer?`,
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
