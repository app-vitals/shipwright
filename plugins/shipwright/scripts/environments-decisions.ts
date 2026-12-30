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

import * as yaml from "js-yaml";
import type { Clock } from "./clock.ts";
import {
  ENV_CHECK_IDS,
  ENV_CHECKS,
  type EnvCheckId,
  isEnvCheckId,
} from "./environments-checks.ts";
import type {
  GitHubActionsClient,
  WorkflowJob,
  WorkflowRun,
} from "./readiness-api-detectors.ts";
import { DETECTORS, type ReadinessReader } from "./readiness-detectors.ts";
import {
  evaluateExpiry,
  type MetProof,
  parseSuppressions,
  type Suppression,
} from "./suppressions.ts";

export const SUPPRESSIONS_PATH = ".shipwright/suppressions.yml";

/** How many runs, and then merged pull requests, to search for a job result. */
const LOOKBACK = 10;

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

const isMapping = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** True when the workflow's `on` runs it while a pull request is open. */
function runsOnPullRequests(on: unknown): boolean {
  if (typeof on === "string") return on === "pull_request";
  if (Array.isArray(on)) return on.includes("pull_request");
  if (!isMapping(on) || !Object.hasOwn(on, "pull_request")) return false;
  const trigger = on.pull_request;
  const types = isMapping(trigger) ? trigger.types : undefined;
  return (
    types === undefined ||
    [types]
      .flat()
      .some((t) => ["opened", "synchronize", "reopened"].includes(String(t)))
  );
}

/**
 * Matches the names GitHub shows for a job: its `name` (or id), then `(…)` for
 * a matrix leg and `/ …` for a reusable workflow's job. Null when the name is
 * only an expression, which would match every job.
 */
function jobNamePattern(id: string, job: unknown): RegExp | null {
  const name = isMapping(job) && job.name != null ? String(job.name) : id;
  const parts = name.split(/\$\{\{.*?\}\}/s);
  if (parts.join("").trim() === "") return null;
  const literal = parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${literal.join(".*")}( \\(.*\\))?( / .*)?$`, "s");
}

/** The job's result in one run; undefined when it was skipped or cancelled. */
function verdict(jobs: WorkflowJob[]): "pass" | "fail" | undefined {
  const all = jobs.map((j) => j.conclusion);
  if (all.some((c) => c === "failure" || c === "timed_out")) return "fail";
  const ran = all.filter((c) => c !== "skipped");
  return ran.length > 0 && ran.every((c) => c === "success")
    ? "pass"
    : undefined;
}

interface ProofContext {
  repo: string;
  reader: ReadinessReader;
  github: GitHubActionsClient;
}

/** The job's newest result among `runs` (newest first), if it has one. */
async function newestResult(
  runs: WorkflowRun[],
  name: RegExp,
  { repo, github }: ProofContext,
): Promise<"pass" | "fail" | undefined> {
  for (const run of runs.slice(0, LOOKBACK)) {
    // GitHub could not start the workflow, so no job in it proves anything.
    if (run.conclusion === "startup_failure") return "fail";
    const jobs = await github.listRunJobs(repo, run.id);
    const result = verdict(jobs.filter((j) => name.test(j.name)));
    if (result) return result;
  }
  return undefined;
}

/** What is wrong with the proof, or undefined when it holds. Throws when CI status cannot be read. */
async function proofProblem(
  { workflow, job }: MetProof,
  ctx: ProofContext,
): Promise<string | undefined> {
  const text = ctx.reader.read(workflow);
  if (!text?.trim()) return "is missing: there is no such workflow file";
  let doc: unknown;
  try {
    doc = yaml.load(text);
  } catch {
    return "cannot be checked: the workflow is not valid YAML";
  }
  const jobs = isMapping(doc) && isMapping(doc.jobs) ? doc.jobs : {};
  if (!isMapping(doc) || !Object.hasOwn(jobs, job))
    return "is missing: the workflow has no such job";
  if (!runsOnPullRequests(doc.on))
    return "proves nothing: the workflow does not run on pull requests";
  const name = jobNamePattern(job, jobs[job]);
  if (!name)
    return "cannot be found in CI runs: its name is only an expression";

  const { repo, github } = ctx;
  const branch = await github.getDefaultBranch(repo);
  // A fork's pull request can come from a branch with the same name.
  const onBranch = (
    await github.listCompletedRuns(repo, workflow, { branch })
  ).filter((r) => !r.event.startsWith("pull_request"));
  const result = await newestResult(onBranch, name, ctx);
  if (result)
    return result === "fail"
      ? `failed in its latest completed run on ${branch}`
      : undefined;

  for (const headSha of (await github.listMergedPulls(repo, branch)).slice(
    0,
    LOOKBACK,
  )) {
    const runs = await github.listCompletedRuns(repo, workflow, { headSha });
    const onPull = await newestResult(runs, name, ctx);
    if (onPull)
      return onPull === "fail"
        ? "failed in its latest completed run, on the latest merged pull request it ran for"
        : undefined;
  }
  return `has no completed run on ${branch} or on a recently merged pull request`;
}

/** Whether a `met` entry's proof holds. */
export async function decideMet(
  { reason, proof }: MetEntry,
  ctx: ProofContext,
): Promise<EnvDecision> {
  const job = `job ${proof.job} in ${proof.workflow}`;
  try {
    const problem = await proofProblem(proof, ctx);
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
