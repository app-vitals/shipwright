/**
 * plugins/shipwright/scripts/dependency-scan-proof.ts
 *
 * A repo may scan its dependencies its own way and say so with a `met` entry in
 * `.shipwright/suppressions.yml` on security-scan's `posture-cve-scan-missing`
 * finding. The entry counts only while its job passes in a workflow with a
 * `schedule` trigger (ci-proof.ts). The job's results are never read.
 *
 * CLI:
 *   --repo org/repo --root DIR
 *     Prints {status, reason, error?}:
 *       none     no `met` entry: file the finding as usual
 *       waived   a proof holds: no finding
 *       report   every proof fails: file the finding, saying why
 *       unknown  CI status could not be read: neither file nor resolve it
 *   --repo org/repo --root DIR --workflow PATH --job ID --reason TEXT
 *     Checks a candidate job and prints the suppressions entry to propose.
 * Exit 1 on an invalid suppressions file or a refused candidate, 2 on a usage
 * error, 3 when a candidate's CI status could not be read. Nothing here writes
 * a file.
 */

import { parseArgs } from "node:util";
import * as yaml from "js-yaml";
import { ghSettingsClient } from "./agent-readiness-scorer.ts";
import { type ProofContext, proofProblem } from "./ci-proof.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { SUPPRESSIONS_PATH } from "./environments-decisions.ts";
import { dirIO, readerOf } from "./environments-scan.ts";
import type { GitHubActionsClient } from "./readiness-api-detectors.ts";
import {
  DEPENDENCY_SCAN_WORKFLOW,
  type MetProof,
  parseSuppressions,
  type Suppression,
} from "./suppressions.ts";

export interface DependencyScanDecision {
  status: "none" | "waived" | "report" | "unknown";
  /** One line, the same on every run while nothing changes. */
  reason: string;
  /** Set on `unknown`: why the CI status could not be read. */
  error?: string;
}

/** A candidate's CI status could not be read, so it is neither proven nor refused. */
export class ProofUnreadableError extends Error {}

type Context = ProofContext & { clock: Clock };

const jobOf = ({ workflow, job }: MetProof) => `job ${job} in ${workflow}`;

async function decideProof(
  proof: MetProof,
  ctx: ProofContext,
): Promise<DependencyScanDecision> {
  try {
    const problem = await proofProblem(proof, ctx, "schedule");
    return problem
      ? {
          status: "report",
          reason: `recorded as scanned another way, but ${jobOf(proof)} ${problem}`,
        }
      : {
          status: "waived",
          reason: `Dependency scanning is covered by ${jobOf(proof)}; the patrol does not read its results.`,
        };
  } catch (e) {
    return {
      status: "unknown",
      reason: `recorded as scanned another way, but the CI status of ${jobOf(proof)} could not be read`,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Throws when the suppressions file is invalid. */
export async function decideDependencyScan(
  ctx: Context,
): Promise<DependencyScanDecision> {
  let entries: Suppression[];
  try {
    entries = parseSuppressions(ctx.reader.read(SUPPRESSIONS_PATH) ?? "");
  } catch (e) {
    throw new Error(`${SUPPRESSIONS_PATH}: ${(e as Error).message}`);
  }
  // The parser allows `met` on a posture entry only for this finding.
  const proofs = entries.flatMap((e) =>
    e.rule === "posture" && e.proof ? [e.proof] : [],
  );
  const decisions: DependencyScanDecision[] = [];
  for (const proof of proofs) {
    const decision = await decideProof(proof, ctx);
    if (decision.status === "waived") return decision;
    decisions.push(decision);
  }
  return (
    decisions.find((d) => d.status === "unknown") ??
    decisions[0] ?? { status: "none", reason: "no met entry" }
  );
}

/** The entry to propose for a candidate job, as YAML. Throws unless its proof holds: ProofUnreadableError when CI status cannot be read. */
export async function proposeDependencyScanEntry(
  { reason, proof }: { reason: string; proof: MetProof },
  ctx: Context,
): Promise<string> {
  const text = yaml.dump(
    {
      suppressions: [
        {
          rule: "posture",
          match: { path: DEPENDENCY_SCAN_WORKFLOW },
          status: "met",
          reason,
          proof,
          addedBy: "security-fix",
          date: ctx.clock.now().toISOString().slice(0, 10),
        },
      ],
    },
    { lineWidth: -1 },
  );
  // The same parser and proof check the scan applies to the merged entry.
  const [entry] = parseSuppressions(text);
  const decision = await decideProof(entry.proof as MetProof, ctx);
  if (decision.status === "unknown")
    throw new ProofUnreadableError(`${decision.reason}: ${decision.error}`);
  if (decision.status !== "waived") throw new Error(decision.reason);
  return text;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

const USAGE =
  "usage: dependency-scan-proof.ts --repo org/repo --root DIR [--workflow PATH --job ID --reason TEXT]";

interface CliDeps {
  github: GitHubActionsClient;
  clock: Clock;
  log: (line: string) => void;
  error: (line: string) => void;
}

export async function main(argv: string[], deps: CliDeps): Promise<number> {
  let values: Record<string, string | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        repo: { type: "string" },
        root: { type: "string" },
        workflow: { type: "string" },
        job: { type: "string" },
        reason: { type: "string" },
      },
    }));
  } catch {
    values = {};
  }
  const { repo, root, workflow, job, reason } = values;
  const candidate = [workflow, job, reason].filter((v) => v !== undefined);
  if (!repo || !root || (candidate.length !== 0 && candidate.length !== 3)) {
    deps.error(USAGE);
    return 2;
  }
  try {
    const ctx = {
      repo,
      reader: readerOf(dirIO(root)),
      github: deps.github,
      clock: deps.clock,
    };
    deps.log(
      workflow && job && reason
        ? await proposeDependencyScanEntry(
            { reason, proof: { workflow, job } },
            ctx,
          )
        : JSON.stringify(await decideDependencyScan(ctx)),
    );
    return 0;
  } catch (e) {
    deps.error(`dependency-scan-proof: ${(e as Error).message}`);
    return e instanceof ProofUnreadableError ? 3 : 1;
  }
}

if (import.meta.main)
  process.exit(
    await main(process.argv.slice(2), {
      github: ghSettingsClient(),
      clock: SystemClock(),
      log: (l) => console.log(l),
      error: (l) => console.error(l),
    }),
  );
