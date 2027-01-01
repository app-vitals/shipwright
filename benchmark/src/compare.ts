/**
 * `task benchmark:compare -- {run-a} {run-b}`: what changed from one scored run
 * to another. It calls no model and writes no file: the comparison is printed.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  assertSupportedSchema,
  type Schema,
  validate,
} from "../../plugins/shipwright/scripts/config-schemas.ts";
import schema from "../schemas/scores.schema.json" with { type: "json" };
import { compareScores, formatComparison } from "./comparison.ts";
import { type CommandDeps, REPOSITORY_ROOT } from "./matrix-options.ts";
import { NAME } from "./record.ts";
import { DEFAULT_RESULTS_DIR } from "./results-dir.ts";
import type { Scores } from "./scoring.ts";

assertSupportedSchema(schema, "scores.schema.json");

const USAGE = `{run-id} {run-id} [options]
  --results-dir DIR     where the runs are (${DEFAULT_RESULTS_DIR})
  --private             every reviewer, not only the publishable ones`;

/** Undefined when the arguments are not a valid use. */
function parseOptions(args: string[]) {
  const parse = () =>
    parseArgs({
      args,
      allowPositionals: true,
      options: {
        "results-dir": { type: "string" },
        private: { type: "boolean" },
      },
    });
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse();
  } catch {
    return undefined;
  }
  const { values, positionals } = parsed;
  const [before, after, ...extra] = positionals;
  const resultsDir = values["results-dir"];
  if (
    before === undefined ||
    after === undefined ||
    extra.length > 0 ||
    !positionals.every((id) => NAME.test(id)) ||
    resultsDir === ""
  )
    return undefined;
  return {
    before,
    after,
    resultsDir: resultsDir
      ? resolve(resultsDir)
      : resolve(REPOSITORY_ROOT, DEFAULT_RESULTS_DIR),
    private: values.private ?? false,
  };
}

function readScores(resultsDir: string, runId: string): Scores {
  const path = join(resultsDir, runId, "scores.json");
  const again = `task benchmark:score -- ${runId}`;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error(`there are no scores at ${path}; score the run: ${again}`);
  }
  let scores: unknown;
  try {
    scores = JSON.parse(text);
  } catch {
    scores = undefined;
  }
  // The parser's and validator's words could quote what the file holds.
  if (scores === undefined || validate(scores, schema as Schema).length > 0)
    throw new Error(`${path}: cannot be read; score it again: ${again}`);
  return scores as Scores;
}

export async function compareCommand(
  args: string[],
  { out = console.log, err = console.error }: CommandDeps = {},
): Promise<number> {
  const options = parseOptions(args);
  if (!options) {
    err(`usage: task benchmark:compare -- ${USAGE}`);
    return 2;
  }
  try {
    const { before, after, resultsDir } = options;
    out(
      formatComparison(
        compareScores(
          readScores(resultsDir, before),
          readScores(resultsDir, after),
          options,
        ),
      ),
    );
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

if (import.meta.main) process.exit(await compareCommand(process.argv.slice(2)));
