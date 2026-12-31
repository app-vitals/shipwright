/**
 * plugins/shipwright/scripts/ci-proof.ts
 *
 * Whether the CI job a `met` entry names still proves it. Shared by the
 * environment checks (environments-decisions.ts) and the missing dependency
 * scan (dependency-scan-proof.ts).
 */

import * as yaml from "js-yaml";
import type {
  GitHubActionsClient,
  WorkflowJob,
  WorkflowRun,
} from "./readiness-api-detectors.ts";
import type { ReadinessReader } from "./readiness-detectors.ts";
import { isMapping, type MetProof } from "./suppressions.ts";

/** How many runs, and then merged pull requests, to search for a job result. */
const LOOKBACK = 10;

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

const runsOnSchedule = (on: unknown): boolean =>
  isMapping(on) && Object.hasOwn(on, "schedule");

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
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the job name from the workflow file is escaped piece by piece; only fixed wildcards join the pieces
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

export interface ProofContext {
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

/**
 * The trigger a proving workflow must have. `pull_request`: the job may instead
 * prove itself on a merged pull request. `schedule`: only default-branch runs
 * count.
 */
export type ProofTrigger = "pull_request" | "schedule";

/** What is wrong with the proof, or undefined when it holds. Throws when CI status cannot be read. */
export async function proofProblem(
  { workflow, job }: MetProof,
  ctx: ProofContext,
  trigger: ProofTrigger,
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
  if (trigger === "pull_request" && !runsOnPullRequests(doc.on))
    return "proves nothing: the workflow does not run on pull requests";
  if (trigger === "schedule" && !runsOnSchedule(doc.on))
    return "proves nothing: the workflow has no schedule trigger";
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
  if (trigger === "schedule")
    return `has no completed run on ${branch} that ran it`;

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
