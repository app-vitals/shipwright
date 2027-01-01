/**
 * `task benchmark:score -- {run-id}`: score a finished run from its records. No
 * reviewer is called. The judge is asked only what its cache does not hold, so a
 * run can be scored again after a label fix.
 *
 * The scores, the check file and the judge cache are private, so each is written
 * only where git does not track it; all are checked before anything is done.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  assertSupportedSchema,
  type Schema,
  validate,
} from "../../plugins/shipwright/scripts/config-schemas.ts";
import schema from "../schemas/scores.schema.json" with { type: "json" };
import { readCheckFile, writeCheckFile } from "./check-file.ts";
import { prepareCheckout } from "./checkout.ts";
import { readCredential } from "./credential.ts";
import { createJudge, type Judge, judgeIdentity } from "./judge.ts";
import { fileCache } from "./judge-cache.ts";
import { type Manifest, readManifest } from "./manifest.ts";
import { buildUnits } from "./matrix.ts";
import { type CommandDeps, REPOSITORY_ROOT } from "./matrix-options.ts";
import { NAME, recordPath, type UnitRecord } from "./record.ts";
import { DEFAULT_RESULTS_DIR } from "./results-dir.ts";
import { loadReviewers, type ReviewerFiles } from "./reviewers.ts";
import {
  type Group,
  type ScoredReviewer,
  type Scores,
  scoreRun,
} from "./scoring.ts";
import { loadSet, SETS_DIR } from "./set-loader.ts";
import { trackedFileProblem, trackedPathProblem } from "./untracked-path.ts";

assertSupportedSchema(schema, "scores.schema.json");

const SCORES_FILE = "scores.json";
const CHECK_FILE = "judge-check.json";
/** Beside the runs, so that runs of one set share their decisions. */
const CACHE_DIR = "judge-cache";

const USAGE = `{run-id} [options]
  --results-dir DIR     where the run is (${DEFAULT_RESULTS_DIR})
  --sets-dir DIR        where its set is read (benchmark/sets)
  --group NAME=A,B      add a combined row for these reviewers; may be repeated`;

interface Options {
  runId: string;
  resultsDir: string;
  setsDir: string;
  groups: Group[];
}

/** Undefined when the arguments are not a valid use. */
function parseOptions(args: string[]): Options | undefined {
  const option = { type: "string" } as const;
  const parse = () =>
    parseArgs({
      args,
      allowPositionals: true,
      options: {
        "results-dir": option,
        "sets-dir": option,
        group: { type: "string", multiple: true },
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
  const resultsDir = values["results-dir"];
  const setsDir = values["sets-dir"] ?? SETS_DIR;
  const groups = (values.group ?? []).map((text) => {
    const [name = "", members = "", ...rest] = text.split("=");
    return { name, members: members.split(","), rest };
  });
  const valid = groups.every(
    ({ name, members, rest }) =>
      rest.length === 0 &&
      [name, ...members].every((n) => NAME.test(n)) &&
      new Set(members).size === members.length,
  );
  if (
    runId === undefined ||
    !NAME.test(runId) ||
    extra.length > 0 ||
    resultsDir === "" ||
    setsDir === "" ||
    !valid
  )
    return undefined;
  return {
    runId,
    resultsDir: resultsDir
      ? resolve(resultsDir)
      : resolve(REPOSITORY_ROOT, DEFAULT_RESULTS_DIR),
    setsDir,
    groups: groups.map(({ name, members }) => ({ name, members })),
  };
}

/** One record for every unit of the run: a gap would read as a miss. */
function readRecords(resultsDir: string, manifest: Manifest): UnitRecord[] {
  const paths = buildUnits({
    caseIds: manifest.cases,
    reviewerIds: manifest.reviewers.map((r) => r.id),
    models: manifest.models,
    repetitions: manifest.repetitions,
  }).map((unit) => recordPath(resultsDir, { runId: manifest.runId, ...unit }));
  const missing = paths.filter((path) => !existsSync(path)).length;
  if (missing > 0)
    throw new Error(
      `run ${manifest.runId} lacks ${missing} unit(s); finish it with task benchmark:run -- ${manifest.set.id} --resume ${manifest.runId}`,
    );
  return paths.map((path) => JSON.parse(readFileSync(path, "utf8")));
}

/**
 * Areas and publishability are the registry's as it is now. A reviewer it does
 * not hold, or holds as another type, claims nothing and is not publishable.
 */
function scoredReviewers(
  manifest: Manifest,
  files: ReviewerFiles | undefined,
): ScoredReviewer[] {
  const registry = loadReviewers(files);
  if (!registry.ok)
    throw new Error(
      registry.violations
        .map((v) => `${v.file}: ${v.field}: ${v.message}`)
        .join("\n"),
    );
  return manifest.reviewers.map((run) => {
    const found = registry.reviewers.find(
      (r) => r.id === run.id && r.type === run.type,
    );
    return {
      ...run,
      areas: found?.areas ?? [],
      publishable: found?.publishable ?? false,
    };
  });
}

function checkGroups(groups: Group[], reviewerIds: string[]) {
  const names = new Set(reviewerIds);
  for (const { name, members } of groups) {
    if (names.has(name))
      throw new Error(`group ${name}: the name is already taken`);
    names.add(name);
    const unknown = members.find((id) => !reviewerIds.includes(id));
    if (unknown)
      throw new Error(`group ${name}: the run has no reviewer ${unknown}`);
  }
}

/**
 * The judge, made when a first question needs it: scoring from the cache needs
 * neither a credential nor the model client.
 */
function lazyJudge(
  { env = process.env, claudePath, runClient, parentDir }: CommandDeps,
  onCall: () => void,
): Judge {
  let judge: Judge | undefined;
  const make = () => {
    const searchPath = (env.PATH ?? "")
      .split(delimiter)
      .filter((entry) => isAbsolute(entry))
      .join(delimiter);
    const client = claudePath ?? Bun.which("claude", { PATH: searchPath });
    if (!client)
      throw new Error("the model client, claude, was not found on PATH");
    return createJudge({
      credential: readCredential(env),
      claudePath: client,
      searchPath,
      runClient,
      parentDir,
    });
  };
  return {
    identity: judgeIdentity(),
    ask(prompt) {
      judge ??= make();
      onCall();
      return judge.ask(prompt);
    },
  };
}

/** Refuses a file that does not meet the schema; whole or not at all. */
function writeScores(path: string, scores: Scores): void {
  const text = `${JSON.stringify(scores, null, 2)}\n`;
  const errors = validate(JSON.parse(text), schema as Schema);
  if (errors.length > 0)
    throw new Error(
      `the scores do not meet their schema: ${errors
        .map((e) => `${e.field}: ${e.message}`)
        .join("; ")}`,
    );
  const draft = `${path}.${randomUUID()}.tmp`;
  writeFileSync(draft, text, { flag: "wx" });
  renameSync(draft, path);
}

async function score(options: Options, deps: CommandDeps) {
  const { overrides, parentDir, reviewerFiles, out = console.log } = deps;
  const { runId, resultsDir, setsDir, groups } = options;
  const runDir = join(resultsDir, runId);
  const scoresPath = join(runDir, SCORES_FILE);
  const checkPath = join(runDir, CHECK_FILE);
  const cacheDir = join(resultsDir, CACHE_DIR);
  for (const problem of [
    await trackedPathProblem(runDir),
    await trackedFileProblem(scoresPath),
    await trackedFileProblem(checkPath),
    await trackedPathProblem(cacheDir),
  ])
    if (problem) throw new Error(problem);

  const manifest = readManifest(runDir);
  if (!manifest) throw new Error(`there is no run ${runId} at ${runDir}`);
  checkGroups(
    groups,
    manifest.reviewers.map((r) => r.id),
  );
  const records = readRecords(resultsDir, manifest);
  const loaded = loadSet(manifest.set.id, setsDir);
  if (!loaded.ok)
    throw new Error(
      loaded.violations
        .map((v) => `${v.file}: ${v.field}: ${v.message}`)
        .join("\n"),
    );
  const cases = manifest.cases.map((id) => {
    const found = loaded.cases.find((c) => c.id === id);
    if (!found) throw new Error(`the set no longer holds the run's case ${id}`);
    return found;
  });
  const { set } = loaded;
  if (set.contentHash !== manifest.set.hash)
    out("the set changed since the run: scoring against it as it is now");

  let calls = 0;
  const { scores, decisions } = await scoreRun({
    runId,
    set: {
      id: set.id,
      version: set.version,
      purpose: set.purpose,
      hash: set.contentHash,
      runHash: manifest.set.hash,
    },
    cases,
    reviewers: scoredReviewers(manifest, reviewerFiles),
    models: manifest.models,
    repetitions: manifest.repetitions,
    records,
    groups,
    judge: lazyJudge(deps, () => calls++),
    cache: await fileCache(cacheDir),
    diffOf: async (testCase) => {
      const prepared = await prepareCheckout(testCase, {
        parentDir,
        overrides,
      });
      prepared.remove();
      return prepared.inputs.diff;
    },
    checkFile: readCheckFile(checkPath),
  });

  writeScores(scoresPath, scores);
  out(`scores: ${scoresPath}`);
  out(
    `judge calls: ${calls}, failed units: ${scores.views[0]?.failedUnits.length}`,
  );
  // A file that is there is kept, with the marks a person put in it.
  if (
    decisions.length > 0 &&
    (await writeCheckFile(checkPath, scores.judge, decisions))
  )
    out(`judge decisions to check: ${checkPath}`);
}

export async function scoreCommand(
  args: string[],
  deps: CommandDeps = {},
): Promise<number> {
  const { err = console.error } = deps;
  const options = parseOptions(args);
  if (!options) {
    err(`usage: task benchmark:score -- ${USAGE}`);
    return 2;
  }
  try {
    await score(options, deps);
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

if (import.meta.main) process.exit(await scoreCommand(process.argv.slice(2)));
