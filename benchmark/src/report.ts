/**
 * `task benchmark:report -- {run-id}`: write the report of a scored run as
 * Markdown and JSON. The public form unless --private. No model call.
 *
 * Nothing is published for now, so either form is written only where git does
 * not track it. Both files are checked before either is written.
 */
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type Schema,
  validate,
} from "../../plugins/shipwright/scripts/config-schemas.ts";
import schema from "../schemas/scores.schema.json" with { type: "json" };
import { type CommandDeps, REPOSITORY_ROOT } from "./matrix-options.ts";
import { NAME } from "./record.ts";
import { buildReport, type Form, renderMarkdown } from "./render-report.ts";
import { DEFAULT_RESULTS_DIR } from "./results-dir.ts";
import { SCORES_FILE } from "./score.ts";
import type { Scores } from "./scoring.ts";
import { trackedFileProblem } from "./untracked-path.ts";

const USAGE = `{run-id} [options]
  --private             every reviewer that ran, not for publication
  --results-dir DIR     where the run is (${DEFAULT_RESULTS_DIR})
  --out-dir DIR         where the report is written (the run's folder)`;

/** The two forms never overwrite each other. */
const FILE_NAMES: Record<Form, string> = {
  public: "report",
  private: "report-private",
};

interface Options {
  runId: string;
  resultsDir: string;
  outDir: string;
  form: Form;
}

/** Undefined when the arguments are not a valid use. */
function parseOptions(args: string[]): Options | undefined {
  const option = { type: "string" } as const;
  const parse = () =>
    parseArgs({
      args,
      allowPositionals: true,
      options: {
        private: { type: "boolean" },
        "results-dir": option,
        "out-dir": option,
      },
    });
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse();
  } catch {
    return undefined;
  }
  const { values, positionals } = parsed;
  const [runId, ...extra] = positionals;
  const { "results-dir": results, "out-dir": out } = values;
  if (
    runId === undefined ||
    !NAME.test(runId) ||
    extra.length > 0 ||
    results === "" ||
    out === ""
  )
    return undefined;
  const resultsDir = results
    ? resolve(results)
    : resolve(REPOSITORY_ROOT, DEFAULT_RESULTS_DIR);
  return {
    runId,
    resultsDir,
    outDir: out ? resolve(out) : join(resultsDir, runId),
    form: values.private ? "private" : "public",
  };
}

function readScores(path: string, runId: string): Scores {
  const again = `score the run with task benchmark:score -- ${runId}`;
  let scores: unknown;
  try {
    scores = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`there are no readable scores at ${path}: ${again}`);
  }
  if (validate(scores, schema as Schema).length > 0)
    throw new Error(`${path}: does not meet the scores schema: ${again}`);
  return scores as Scores;
}

/** Why a report file may not be written at `path`, or null. */
async function targetProblem(path: string): Promise<string | null> {
  const tracked = await trackedFileProblem(path);
  if (tracked) return tracked;
  // The write replaces what is at the path and does not follow a link, so a
  // link would not be written where it was just checked.
  const found = lstatSync(path, { throwIfNoEntry: false });
  return found && !found.isFile()
    ? `${path}: is a link or not a file, so it is not replaced`
    : null;
}

/** Each file whole, and none before all of them could be written out. */
function writeAll(files: { path: string; text: string }[]): void {
  const drafts = files.map((file) => ({
    ...file,
    draft: `${file.path}.${randomUUID()}.tmp`,
  }));
  try {
    for (const { draft, text } of drafts)
      writeFileSync(draft, text, { flag: "wx" });
    for (const { draft, path } of drafts) renameSync(draft, path);
  } finally {
    for (const { draft } of drafts) rmSync(draft, { force: true });
  }
}

async function report(
  { runId, resultsDir, outDir, form }: Options,
  out: (line: string) => void,
) {
  const built = buildReport(
    readScores(join(resultsDir, runId, SCORES_FILE), runId),
    form,
  );
  if (!built)
    throw new Error(
      "no reviewer is publishable, so there is no public report: write the private one with --private",
    );
  const base = join(outDir, FILE_NAMES[form]);
  const files = [
    { path: `${base}.md`, text: renderMarkdown(built) },
    { path: `${base}.json`, text: `${JSON.stringify(built, null, 2)}\n` },
  ];
  for (const { path } of files) {
    const problem = await targetProblem(path);
    if (problem) throw new Error(problem);
  }
  mkdirSync(outDir, { recursive: true });
  writeAll(files);
  for (const { path } of files) out(`report: ${path}`);
}

export async function reportCommand(
  args: string[],
  { out = console.log, err = console.error }: CommandDeps = {},
): Promise<number> {
  const options = parseOptions(args);
  if (!options) {
    err(`usage: task benchmark:report -- ${USAGE}`);
    return 2;
  }
  try {
    await report(options, out);
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

if (import.meta.main) process.exit(await reportCommand(process.argv.slice(2)));
