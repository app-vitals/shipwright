/**
 * `task benchmark:smoke`: one fixture case with the built-in reviewer against a
 * real model, and its record printed. The fixture's repository is built here, so
 * only the model call goes out. Manual: it spends money and CI never runs it.
 */
import { parseArgs } from "node:util";
import { runFixtureUnit } from "./fixture-unit.ts";
import { type CommandDeps, parseMatrixOptions } from "./matrix-options.ts";

const USAGE =
  "usage: task benchmark:smoke -- [--models A] [--max-budget-usd X] [--results-dir DIR]";

export async function smokeCommand(
  args: string[],
  deps: CommandDeps = {},
): Promise<number> {
  const { out = console.log, err = console.error } = deps;
  const option = { type: "string" } as const;
  try {
    parseArgs({
      args,
      options: {
        models: option,
        "max-budget-usd": option,
        "results-dir": option,
      },
    });
  } catch {
    err(USAGE);
    return 2;
  }
  const options = parseMatrixOptions([
    "fixture",
    ...["--reviewers", "code-reviewer", "--reps", "1"],
    ...args,
  ]);
  if (options?.models.length !== 1) {
    err(USAGE);
    return 2;
  }

  try {
    const record = await runFixtureUnit(options, deps);
    if (!record) return 1;
    out(JSON.stringify(record, null, 2));
    return record.status === "ok" ? 0 : 1;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

if (import.meta.main) process.exit(await smokeCommand(process.argv.slice(2)));
