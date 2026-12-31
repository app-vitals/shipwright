/**
 * One unit on the made-up fixture set's first case, for the commands that try a
 * reviewer on a real model. The fixture's repository is built here, so only the
 * model call goes out.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFixture, FIXTURE_REPO_URL } from "./fixture.ts";
import {
  type CommandDeps,
  loadMatrix,
  type MatrixOptions,
} from "./matrix-options.ts";
import type { UnitRecord } from "./record.ts";
import { runMatrix } from "./run.ts";

/**
 * The unit's record, or undefined when it was not run, which `err` has said.
 * With `discardResults`, nothing is written outside the temporary folder.
 * Throws when the set, the reviewer or the run cannot be prepared.
 */
export async function runFixtureUnit(
  options: MatrixOptions,
  deps: CommandDeps,
  { discardResults = false } = {},
): Promise<UnitRecord | undefined> {
  const { env = process.env, reviewerFiles } = deps;
  const work = mkdtempSync(join(tmpdir(), "benchmark-fixture-"));
  try {
    const loaded = loadMatrix(options, reviewerFiles);
    loaded.matrix.caseIds = loaded.matrix.caseIds.slice(0, 1);
    const repo = join(work, "repo");
    // git gets no credential.
    buildFixture(repo, undefined, { PATH: env.PATH, HOME: work });
    const resultsDir = discardResults
      ? join(work, "results")
      : options.resultsDir;
    const { written } = await runMatrix(
      loaded,
      { ...options, resultsDir },
      { ...deps, overrides: JSON.stringify({ [FIXTURE_REPO_URL]: repo }) },
    );
    return written[0]?.record;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
