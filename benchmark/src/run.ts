/**
 * `task benchmark:run -- {set-id} [options]`: run every unit of a matrix, one
 * record each. A run has its own folder, and naming it with --resume runs only
 * the units it lacks. Nothing is posted anywhere.
 */
import { randomBytes } from "node:crypto";
import { delimiter, isAbsolute, join } from "node:path";
import { readClientVersion, spawnClient } from "./client-command.ts";
import { readCredential } from "./credential.ts";
import { checkResume, createRun, type Manifest } from "./manifest.ts";
import { buildUnits, type Unit, unitLimitProblem } from "./matrix.ts";
import {
  type CommandDeps,
  type LoadedMatrix,
  loadMatrix,
  MATRIX_USAGE,
  type MatrixOptions,
  parseMatrixOptions,
} from "./matrix-options.ts";
import type { Case } from "./format.ts";
import { promptVersion } from "./prompt-version.ts";
import { RecordExistsError, type UnitRecord } from "./record.ts";
import type { Reviewer } from "./reviewers.ts";
import { runUnit } from "./run-unit.ts";
import { trackedPathProblem } from "./untracked-path.ts";

/** Of each attempt. */
const TIMEOUT_MS = 10 * 60_000;

/** Sorts by start time, and no two runs share one. */
const newRunId = () =>
  `${new Date().toISOString().replace(/\.\d+|[-:]/g, "")}-${randomBytes(4).toString("hex")}`;

const tokens = (usage: NonNullable<UnitRecord["usage"]>) =>
  `in ${Math.round(usage.inputTokens)}, out ${Math.round(usage.outputTokens)}, ` +
  `cache write ${Math.round(usage.cacheCreationInputTokens)}, ` +
  `cache read ${Math.round(usage.cacheReadInputTokens)}`;

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

const measured = (record: UnitRecord) => {
  const spent = record.usage
    ? `${tokens(record.usage)}, $${record.costUsd?.toFixed(4)}`
    : "no tokens or cost reported";
  const bound = record.spendComplete ? "" : " (at least)";
  return `${spent}${bound}, ${seconds(record.wallTimeMs)}`;
};

const mean = (values: number[]) =>
  values.reduce((a, b) => a + b, 0) / values.length;

/** What a pilot is for: the price of a unit, and of the whole matrix. */
function summarizePilot(
  records: UnitRecord[],
  fullUnits: number,
  out: (line: string) => void,
) {
  const spent = records.flatMap((r) =>
    r.usage && r.costUsd !== null
      ? [{ usage: r.usage, costUsd: r.costUsd, wallTimeMs: r.wallTimeMs }]
      : [],
  );
  if (spent.length === 0) {
    out("no unit reported its spend, so there is nothing to price from");
    return;
  }
  const cost = mean(spent.map((s) => s.costUsd));
  const time = mean(spent.map((s) => s.wallTimeMs));
  const usage = {
    inputTokens: mean(spent.map((s) => s.usage.inputTokens)),
    outputTokens: mean(spent.map((s) => s.usage.outputTokens)),
    cacheCreationInputTokens: mean(
      spent.map((s) => s.usage.cacheCreationInputTokens),
    ),
    cacheReadInputTokens: mean(spent.map((s) => s.usage.cacheReadInputTokens)),
  };
  out(
    `mean of ${spent.length} unit(s): ${tokens(usage)}, $${cost.toFixed(4)}, ${seconds(time)}`,
  );
  out(
    `full matrix of ${fullUnits} units: about $${(cost * fullUnits).toFixed(2)} and ${seconds(time * fullUnits)} of model time (client estimates)`,
  );
}

/** Runs the loaded matrix, or what is missing of the resumed run of it. */
export async function runMatrix(
  loaded: LoadedMatrix,
  options: MatrixOptions,
  {
    env = process.env,
    claudePath,
    runClient,
    overrides,
    parentDir,
    out = console.log,
    err = console.error,
  }: CommandDeps,
): Promise<{ code: number; written: { path: string; record: UnitRecord }[] }> {
  const { set, cases, reviewers, matrix, full } = loaded;
  const units = buildUnits(matrix);
  const over = unitLimitProblem(units.length, options.maxUnits);
  if (over) throw new Error(over);

  const runId = options.resume ?? newRunId();
  const runDir = join(options.resultsDir, runId);
  const tracked = await trackedPathProblem(runDir);
  if (tracked) throw new Error(tracked);

  const manifest: Manifest = {
    runId,
    set: { id: set.id, hash: set.contentHash },
    cases: matrix.caseIds,
    reviewers: reviewers.map((r) => ({
      id: r.id,
      type: r.type,
      promptVersion: promptVersion(r.pluginDir, r.agent),
    })),
    models: matrix.models,
    repetitions: matrix.repetitions,
  };
  // Refused before anything else is looked for.
  if (options.resume) checkResume(runDir, manifest);

  const credential = readCredential(env);
  const searchPath = (env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .join(delimiter);
  const client = claudePath ?? Bun.which("claude", { PATH: searchPath });
  if (!client)
    throw new Error("the model client, claude, was not found on PATH");
  const clientVersion = await readClientVersion(
    { claudePath: client, searchPath },
    runClient,
  );

  if (!options.resume) createRun(runDir, manifest);
  out(`run ${runId}: ${units.length} unit(s) in ${runDir}`);

  const written: { path: string; record: UnitRecord }[] = [];
  let skipped = 0;
  let notRun = 0;
  const name = (u: Unit) =>
    [u.caseId, u.reviewerId, u.model, u.repetition].join(" ");
  // Whether a unit reached the model decides what its error means.
  let calls = 0;
  const countingClient: typeof spawnClient = (command) => {
    calls++;
    return (runClient ?? spawnClient)(command);
  };
  for (const [index, unit] of units.entries()) {
    const before = calls;
    try {
      const done = await runUnit({
        runId,
        set,
        testCase: cases.find((c) => c.id === unit.caseId) as Case,
        reviewer: reviewers.find((r) => r.id === unit.reviewerId) as Reviewer,
        model: unit.model,
        repetition: unit.repetition,
        promptLabel: options.promptLabel,
        resultsDir: options.resultsDir,
        credential,
        claudePath: client,
        clientVersion,
        searchPath,
        timeoutMs: TIMEOUT_MS,
        maxBudgetUsd: options.maxBudgetUsd,
        log: out,
        runClient: countingClient,
        overrides,
        parentDir,
      });
      written.push(done);
      if (options.pilot) out(`${name(unit)}: ${measured(done.record)}`);
    } catch (error) {
      if (error instanceof RecordExistsError) skipped++;
      else {
        notRun++;
        // The message only: runUnit keeps the credential out of it.
        err(`${name(unit)}: ${(error as Error).message}`);
        // Paid for and not recorded: the next units would likely be lost too.
        if (calls > before) {
          err("stopping: a unit called the model and could not be recorded");
          notRun += units.length - index - 1;
          break;
        }
      }
    }
  }

  const records = written.map((w) => w.record);
  const failed = records.filter((r) => r.status === "failed").length;
  out(
    `written ${written.length}, skipped ${skipped}, not run ${notRun}, failed ${failed}`,
  );
  if (options.pilot) summarizePilot(records, buildUnits(full).length, out);
  return { code: notRun > 0 ? 1 : 0, written };
}

export async function runCommand(
  args: string[],
  deps: CommandDeps = {},
): Promise<number> {
  const { reviewerFiles, err = console.error } = deps;
  const options = parseMatrixOptions(args);
  if (!options) {
    err(`usage: task benchmark:run -- ${MATRIX_USAGE}`);
    return 2;
  }
  try {
    const loaded = loadMatrix(options, reviewerFiles);
    return (await runMatrix(loaded, options, deps)).code;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

if (import.meta.main) process.exit(await runCommand(process.argv.slice(2)));
