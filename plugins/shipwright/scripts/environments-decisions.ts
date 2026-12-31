/**
 * plugins/shipwright/scripts/environments-decisions.ts
 *
 * What the `rule: environment` entries of `.shipwright/suppressions.yml` say
 * about each environment check. The environments scan and the readiness score
 * both call decideEnvironmentChecks, so they cannot disagree:
 *
 *   n/a      an active waiver
 *   pass     a `met` entry whose CI job proves the goal
 *   fail     a `met` entry whose proof no longer holds; the reason names the job
 *   unknown  a `met` entry whose CI status could not be read
 *
 * A check with no decision keeps the detector's result. That includes an
 * expired waiver, and a `met` entry for a check the repo passes as written.
 */

import { type ProofContext, proofProblem } from "./ci-proof.ts";
import type { Clock } from "./clock.ts";
import {
  ENV_CHECK_IDS,
  ENV_CHECKS,
  type EnvCheckId,
  isEnvCheckId,
} from "./environments-checks.ts";
import { DETECTORS, type ReadinessReader } from "./readiness-detectors.ts";
import {
  evaluateExpiry,
  type MetProof,
  parseSuppressions,
  type Suppression,
} from "./suppressions.ts";

export const SUPPRESSIONS_PATH = ".shipwright/suppressions.yml";

export interface EnvDecision {
  result: "pass" | "fail" | "n/a" | "unknown";
  /** One line, the same on every run while nothing changes. */
  reason: string;
  /** Set on `unknown`: why the CI status could not be read. */
  error?: string;
}

/** The suppressions file cannot be used. The message names the file. */
export class EnvironmentEntriesError extends Error {}

export interface Waiver {
  check: EnvCheckId;
  reason: string;
}

export type MetEntry = Waiver & { proof: MetProof };

/**
 * The environment entries in force: waivers (false_positive for good,
 * accepted_risk until it expires) and `met` entries. An invalid file or an
 * unknown check id throws an EnvironmentEntriesError.
 */
export function activeEntries(
  text: string | undefined,
  clock: Clock,
): { waivers: Waiver[]; met: MetEntry[] } {
  let entries: Suppression[];
  try {
    entries = parseSuppressions(text ?? "");
  } catch (e) {
    throw new EnvironmentEntriesError(
      `${SUPPRESSIONS_PATH}: ${(e as Error).message}`,
    );
  }
  const waivers: Waiver[] = [];
  const met: MetEntry[] = [];
  entries.forEach((entry, i) => {
    if (entry.rule !== "environment") return;
    const check = entry.match.check as string;
    if (!isEnvCheckId(check)) {
      throw new EnvironmentEntriesError(
        `${SUPPRESSIONS_PATH}: suppressions[${i}]: unknown environment check ${JSON.stringify(check)} (expected one of ${ENV_CHECK_IDS.join(", ")})`,
      );
    }
    if (evaluateExpiry(entry, clock).expired) return;
    // One line, so a multi-line reason cannot break the doc's list.
    const reason = entry.reason.replace(/\s+/g, " ");
    if (entry.proof) met.push({ check, reason, proof: entry.proof });
    else waivers.push({ check, reason });
  });
  return { waivers, met };
}

// ─── Proof ────────────────────────────────────────────────────────────────────

/** Whether a `met` entry's proof holds. */
export async function decideMet(
  { reason, proof }: MetEntry,
  ctx: ProofContext,
): Promise<EnvDecision> {
  const job = `job ${proof.job} in ${proof.workflow}`;
  try {
    const problem = await proofProblem(proof, ctx, "pull_request");
    return problem
      ? {
          result: "fail",
          reason: `recorded as met another way, but ${job} ${problem}`,
        }
      : { result: "pass", reason: `${reason} (proven by ${job})` };
  } catch (e) {
    return {
      result: "unknown",
      reason: `recorded as met another way, but the CI status of ${job} could not be read`,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ─── Decisions ────────────────────────────────────────────────────────────────

/** Throws an EnvironmentEntriesError when the suppressions file is unusable. */
export async function decideEnvironmentChecks(
  ctx: ProofContext & { clock: Clock },
): Promise<Map<EnvCheckId, EnvDecision>> {
  const { waivers, met } = activeEntries(
    ctx.reader.read(SUPPRESSIONS_PATH),
    ctx.clock,
  );
  const decisions = new Map<EnvCheckId, EnvDecision>();
  for (const { check, reason } of waivers)
    if (!decisions.has(check)) decisions.set(check, { result: "n/a", reason });
  for (const entry of met) {
    // A second entry for a check can only help when the first one fails.
    if ((decisions.get(entry.check)?.result ?? "fail") !== "fail") continue;
    const detector = DETECTORS[ENV_CHECKS[entry.check].readinessId];
    if (detector?.(ctx.reader) === "pass") continue;
    decisions.set(entry.check, await decideMet(entry, ctx));
  }
  return decisions;
}
