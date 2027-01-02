/**
 * plugins/shipwright/scripts/environments-preview-verdict.ts
 *
 * Shapes the planned preview-environment task from what /environments-fix
 * judged after reading the repo's CI workflows. The agent supplies the verdict
 * and its evidence; this script decides what the task looks like:
 *
 *   gap     today's task, saying what is missing
 *   met     a dev task that adds a `met` entry to the suppressions file, blocked
 *           for a person: the patrol task standard never auto-files a false alarm
 *   unsure  today's task, blocked with a question and a recommendation
 *
 * The id never changes, so dedup, the open-task cap and patrol-close work as
 * they do for every environments task. A `met` verdict is refused unless its
 * proof would be accepted by the scan (environments-decisions.ts). Nothing here
 * writes the suppressions file or the task store, and the readiness score never
 * runs it.
 *
 * CLI:
 *   --repo org/repo --root DIR --tasks FILE --verdict FILE
 * Rewrites the preview task inside FILE (a JSON array of planned tasks). Exit 1
 * when the verdict is refused and 2 on a usage error; neither writes anything.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import * as yaml from "js-yaml";
import { ghSettingsClient } from "./agent-readiness-scorer.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { decideMet, SUPPRESSIONS_PATH } from "./environments-decisions.ts";
import { ENV_GUIDANCE } from "./environments-guidance.ts";
import { dirIO, type PlannedTask, readerOf } from "./environments-scan.ts";
import type { GitHubActionsClient } from "./readiness-api-detectors.ts";
import type { ReadinessReader } from "./readiness-detectors.ts";
import { type MetProof, parseSuppressions } from "./suppressions.ts";

const CHECK = "preview-environment";

export type PreviewVerdict =
  | { verdict: "gap"; missing: string }
  | {
      verdict: "met";
      /** How the goal is met: becomes the entry's reason. */
      reason: string;
      proof: MetProof;
      /** What the job starts. */
      starts: string;
      /** What the job tests. */
      tests: string;
    }
  | {
      verdict: "unsure";
      question: string;
      recommendation: string;
      why: string;
    };

export interface VerdictContext {
  repo: string;
  reader: ReadinessReader;
  github: GitHubActionsClient;
  clock: Clock;
}

const FIELDS = {
  gap: ["missing"],
  met: ["reason", "starts", "tests"],
  unsure: ["question", "recommendation", "why"],
} as const;

const MAX_TEXT = 500;
const noStop = (s: string) => s.replace(/\.+$/, "");

/** Validates a verdict; every text is cut to one bounded line. */
export function parseVerdict(raw: unknown): PreviewVerdict {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error("the verdict must be a JSON object");
  const r = raw as Record<string, unknown>;
  const kind = r.verdict as keyof typeof FIELDS;
  if (!Object.hasOwn(FIELDS, kind))
    throw new Error("verdict must be gap, met or unsure");
  const out: Record<string, unknown> = { verdict: kind };
  for (const field of FIELDS[kind]) {
    const value = r[field];
    if (typeof value !== "string" || value.trim() === "")
      throw new Error(`a ${kind} verdict needs "${field}"`);
    out[field] = value.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
  }
  if (kind === "met") {
    if (typeof r.proof !== "object" || r.proof === null)
      throw new Error('a met verdict needs "proof": {workflow, job}');
    out.proof = r.proof;
  }
  return out as PreviewVerdict;
}

/** Throws when a `met` verdict's proof would not be accepted. */
export async function applyPreviewVerdict(
  task: PlannedTask,
  verdict: PreviewVerdict,
  ctx: VerdictContext,
): Promise<PlannedTask> {
  // The planned description is the finding, then the guidance from **Goal:** on.
  const at = task.description.indexOf("**Goal:**");
  if (at === -1) throw new Error(`${task.id} has no guidance section`);
  const finding = task.description.slice(0, at);
  if (verdict.verdict === "gap") {
    const guidance = task.description
      .slice(at)
      .replace(
        /^Evidence: .*$/m,
        (line) =>
          `${line} /environments-fix read the CI workflows: ${verdict.missing}`,
      );
    return {
      ...task,
      description: `${finding}**What is missing:** ${verdict.missing}\n\n${guidance}`,
    };
  }
  if (verdict.verdict === "unsure") {
    const recommendation = `${noStop(verdict.recommendation)} because ${noStop(verdict.why)}.`;
    // The blocked task's recommendation replaces the planned one.
    const planned = task.description.replace(/^Recommendation: .*\n/m, "");
    return {
      ...task,
      status: "blocked",
      blockedReason: `needs-review: ${verdict.question} Recommendation: ${recommendation}`,
      reasonCode: "needs_review",
      description: `${planned}\n\n**Question:** ${verdict.question}\n\n**Recommendation:** ${recommendation}`,
    };
  }

  const text = yaml.dump(
    {
      suppressions: [
        {
          rule: "environment",
          match: { check: CHECK },
          status: "met",
          reason: verdict.reason,
          proof: verdict.proof,
          addedBy: "environments-fix",
          date: ctx.clock.now().toISOString().slice(0, 10),
        },
      ],
    },
    { lineWidth: -1 },
  );
  // The same parser and proof check the scan applies to the merged entry.
  const [entry] = parseSuppressions(text);
  const proof = entry.proof as MetProof;
  const decision = await decideMet(
    { check: CHECK, reason: entry.reason, proof },
    ctx,
  );
  if (decision.result !== "pass")
    throw new Error(
      decision.error
        ? `${decision.reason}: ${decision.error}`
        : decision.reason,
    );

  return {
    ...task,
    title: "Environments fix: record how CI meets the preview goal",
    kind: "dev",
    status: "blocked",
    hitl: false,
    blockedReason: `needs-review: Does job ${proof.job} in ${proof.workflow} meet the preview goal? If so, unblock to propose it as a met entry. Recommendation: unblock because it runs on pull requests, its latest run passed, and the patrol read that it starts ${noStop(verdict.starts)} and tests ${noStop(verdict.tests)}.`,
    reasonCode: "needs_review",
    acceptanceCriteria: [
      `${SUPPRESSIONS_PATH} gains exactly the entry in the description and nothing else changes`,
      "The file passes the shipwright plugin's suppressions.ts check",
      "Test decision: no test changes, only a config entry; no test is retired",
    ],
    complexity: 1,
    model: "haiku",
    branch: `fix/${task.id.toLowerCase()}`,
    description: [
      `${finding}CI already meets this goal in a way the check does not recognise. Record that; do not build a preview environment.`,
      `**Goal:** ${ENV_GUIDANCE[CHECK].goal}`,
      `**Evidence:** job \`${proof.job}\` in \`${proof.workflow}\` runs on pull requests and its latest run passed.\n- Starts: ${verdict.starts}\n- Tests: ${verdict.tests}`,
      `**To do:** add this entry under \`suppressions:\` in ${SUPPRESSIONS_PATH} (create the file if absent; replace any \`met\` entry already there for this check) and change nothing else:\n\n\`\`\`yaml\n${text}\`\`\``,
      "First read the job and confirm it starts and tests what the evidence says. If it does not, block this task and say why. The entry takes effect only after its PR is reviewed and merged.",
      [
        "Verdict: false alarm",
        `Evidence: job ${proof.job} in ${proof.workflow} was read, and its latest run passed.`,
        "Risk: if the job does not really start and test the app, recording it hides a real gap; if left, the patrol asks for a second preview setup.",
      ].join("\n"),
      `Check: ${CHECK} | Route: review`,
    ].join("\n\n"),
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

const USAGE =
  "usage: environments-preview-verdict.ts --repo org/repo --root DIR --tasks FILE --verdict FILE";

async function main(argv: string[]): Promise<number> {
  let values: Record<string, string | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        repo: { type: "string" },
        root: { type: "string" },
        tasks: { type: "string" },
        verdict: { type: "string" },
      },
    }));
  } catch {
    values = {};
  }
  const { repo, root, tasks: tasksPath, verdict: verdictPath } = values;
  if (!repo || !root || !tasksPath || !verdictPath) {
    console.error(USAGE);
    return 2;
  }
  try {
    const verdict = parseVerdict(JSON.parse(readFileSync(verdictPath, "utf8")));
    const tasks: PlannedTask[] = JSON.parse(readFileSync(tasksPath, "utf8"));
    const i = tasks.findIndex((t) => t.id.startsWith(`environments-${CHECK}-`));
    if (i === -1) throw new Error(`no ${CHECK} task in --tasks`);
    tasks[i] = await applyPreviewVerdict(tasks[i], verdict, {
      repo,
      reader: readerOf(dirIO(root)),
      github: ghSettingsClient(),
      clock: SystemClock(),
    });
    writeFileSync(tasksPath, `${JSON.stringify(tasks, null, 2)}\n`);
    console.log(`${tasks[i].id}: ${verdict.verdict}`);
    return 0;
  } catch (e) {
    console.error(`environments-preview-verdict: ${(e as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
