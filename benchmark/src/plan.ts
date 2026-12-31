/**
 * `task benchmark:plan -- {set-id} [options]`: print the run matrix. No model is
 * called and nothing is written.
 */
import { buildUnits, unitLimitProblem } from "./matrix.ts";
import {
  type CommandDeps,
  loadMatrix,
  MATRIX_USAGE,
  parseMatrixOptions,
} from "./matrix-options.ts";

export async function planCommand(
  args: string[],
  { reviewerFiles, out = console.log, err = console.error }: CommandDeps = {},
): Promise<number> {
  const options = parseMatrixOptions(args);
  if (!options) {
    err(`usage: task benchmark:plan -- ${MATRIX_USAGE}`);
    return 2;
  }
  try {
    const { set, matrix } = loadMatrix(options, reviewerFiles);
    const units = buildUnits(matrix).length;
    const list = (name: string, items: string[]) =>
      out(`${name}: ${items.length}: ${items.join(", ")}`);
    out(`set: ${set.id} (${set.contentHash})`);
    list("cases", matrix.caseIds);
    list("reviewers", matrix.reviewerIds);
    list("models", matrix.models);
    out(`repetitions: ${matrix.repetitions}`);
    out(`units per case: ${units / matrix.caseIds.length}`);
    out(`units: ${units}`);
    const over = unitLimitProblem(units, options.maxUnits);
    if (over) out(over);
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

if (import.meta.main) process.exit(await planCommand(process.argv.slice(2)));
