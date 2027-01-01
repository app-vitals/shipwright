/**
 * `task benchmark:runs`: the runs on this machine, oldest first, with each
 * reviewer's prompt version. It is the operator's own list: every reviewer is
 * in it. It calls no model and writes no file.
 */
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Manifest, readManifest } from "./manifest.ts";
import { type CommandDeps, REPOSITORY_ROOT } from "./matrix-options.ts";
import { DEFAULT_RESULTS_DIR } from "./results-dir.ts";
import { runDate } from "./scoring.ts";

const USAGE = `[options]
  --results-dir DIR     where the runs are (${DEFAULT_RESULTS_DIR})`;

/** The folder the caller named, else the default one in the repository. */
export const resultsDirOf = (given: string | undefined) =>
  given ? resolve(given) : resolve(REPOSITORY_ROOT, DEFAULT_RESULTS_DIR);

/** Every folder that holds a run's manifest; a run id starts with its time. */
function listRuns(resultsDir: string): Manifest[] {
  let names: string[];
  try {
    names = readdirSync(resultsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names.sort().flatMap((name) => {
    const manifest = readManifest(join(resultsDir, name));
    return manifest ? [manifest] : [];
  });
}

const runLines = ({ runId, set, models, reviewers }: Manifest) => [
  `${runId}  ${runDate(runId) ?? "date unknown"}  set ${set.id}  models ${models.join(", ")}`,
  ...reviewers.map((r) => `  ${r.id}  ${r.promptVersion}`),
];

export async function runsCommand(
  args: string[],
  { out = console.log, err = console.error }: CommandDeps = {},
): Promise<number> {
  let given: string | undefined;
  try {
    given = parseArgs({ args, options: { "results-dir": { type: "string" } } })
      .values["results-dir"];
  } catch {
    given = "";
  }
  if (given === "") {
    err(`usage: task benchmark:runs -- ${USAGE}`);
    return 2;
  }
  const resultsDir = resultsDirOf(given);
  try {
    const runs = listRuns(resultsDir);
    if (runs.length === 0) out(`no runs in ${resultsDir}`);
    for (const line of runs.flatMap(runLines)) out(line);
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

if (import.meta.main) process.exit(await runsCommand(process.argv.slice(2)));
