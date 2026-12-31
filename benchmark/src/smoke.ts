/**
 * `task benchmark:smoke`: one fixture case with the built-in reviewer against a
 * real model, and its record printed. The fixture's repository is built here, so
 * only the model call goes out. Manual: it spends money and CI never runs it.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildFixture, FIXTURE_REPO_URL } from "./fixture.ts";
import {
  type CommandDeps,
  loadMatrix,
  parseMatrixOptions,
} from "./matrix-options.ts";
import { runMatrix } from "./run.ts";

const USAGE =
  "usage: task benchmark:smoke -- [--models A] [--max-budget-usd X] [--results-dir DIR]";

export async function smokeCommand(
  args: string[],
  deps: CommandDeps = {},
): Promise<number> {
  const { env = process.env, reviewerFiles } = deps;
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

  const work = mkdtempSync(join(tmpdir(), "benchmark-smoke-"));
  try {
    const loaded = loadMatrix(options, reviewerFiles);
    loaded.matrix.caseIds = loaded.matrix.caseIds.slice(0, 1);
    const repo = join(work, "repo");
    // git gets no credential.
    buildFixture(repo, undefined, { PATH: env.PATH, HOME: work });
    const { written } = await runMatrix(loaded, options, {
      ...deps,
      overrides: JSON.stringify({ [FIXTURE_REPO_URL]: repo }),
    });
    const done = written[0];
    if (!done) return 1;
    out(readFileSync(done.path, "utf8").trim());
    return done.record.status === "ok" ? 0 : 1;
  } catch (error) {
    err((error as Error).message);
    return 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await smokeCommand(process.argv.slice(2)));
