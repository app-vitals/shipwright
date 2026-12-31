/**
 * `task benchmark:import -- --source java|python`: write a set from a public
 * research bug set. Every case passes the harness's own checkout first, and
 * every bug or project left out is listed with the reason.
 */
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import setSchema from "../schemas/set.schema.json" with { type: "json" };
import {
  gitIn,
  PatchDoesNotApplyError,
  type PreparedCheckout,
  prepareCheckout,
  SameTreeError,
  UnsafeSymlinkError,
} from "./checkout.ts";
import type { Case } from "./format.ts";
import { type GitRunner, spawnGit } from "./git-command.ts";
import {
  buildCase,
  describeFix,
  type LabelRange,
  labelRanges,
  type SourceBug,
} from "./import-cases.ts";
import { type Counts, pickKind, selectionOrder } from "./import-selection.ts";
import { JAVA_SOURCE_COMMIT, openJavaSource } from "./java-source.ts";
import { openPythonSource, PYTHON_SOURCE_COMMIT } from "./python-source.ts";
import { LOCAL_SETS_DIR, loadSet } from "./set-loader.ts";
import { writeSet } from "./set-writer.ts";
import type { Skip, Source } from "./source.ts";
import { trackedPathProblem } from "./untracked-path.ts";

/** Each research set by its --source name, and the commit it is read at. */
const SOURCES = {
  java: { open: openJavaSource, commit: JAVA_SOURCE_COMMIT },
  python: { open: openPythonSource, commit: PYTHON_SOURCE_COMMIT },
};

const USAGE = `usage: task benchmark:import -- --source java|python [options]
  --defect N            defect cases to write (20)
  --clean N             clean cases to write (20)
  --seed TEXT           seed of the selection rule (1)
  --id SET              id of the new set (poc-java or poc-python)
  --sets-dir DIR        where sets are read and written (benchmark/local/sets)
  --exclude-set SET     leave out every bug this set uses; may be repeated
  --source-commit SHA   commit of the research set to read`;

const SET_ID = new RegExp(setSchema.properties.id.pattern);

interface Options {
  source: keyof typeof SOURCES;
  want: Counts;
  seed: string;
  id: string;
  setsDir: string;
  excludeSets: string[];
  commit: string;
}

function parseOptions(args: string[], setsDir: string): Options | undefined {
  let values: Record<string, string | string[] | boolean | undefined>;
  try {
    const option = { type: "string" } as const;
    ({ values } = parseArgs({
      args,
      options: {
        source: option,
        defect: option,
        clean: option,
        seed: option,
        id: option,
        "sets-dir": option,
        "source-commit": option,
        "exclude-set": { type: "string", multiple: true },
      },
    }));
  } catch {
    return undefined;
  }
  const name = values.source;
  if (name !== "java" && name !== "python") return undefined;
  const {
    defect = "20",
    clean = "20",
    seed = "1",
    id = `poc-${name}`,
    "sets-dir": dir = setsDir,
    "source-commit": commit = SOURCES[name].commit,
    "exclude-set": excludeSets = [],
  } = values as Record<string, string> & { "exclude-set"?: string[] };
  const count = /^\d{1,4}$/;
  const valid =
    count.test(defect) &&
    count.test(clean) &&
    Number(defect) + Number(clean) > 0 &&
    /^[\w.-]{1,50}$/.test(seed) &&
    SET_ID.test(id) &&
    /^[0-9a-f]{40}$/.test(commit);
  if (!valid) return undefined;
  const want = { defect: Number(defect), clean: Number(clean) };
  return {
    source: name,
    want,
    seed,
    id,
    setsDir: dir,
    excludeSets,
    commit,
  };
}

/** The bugs the named sets use, each with the set that uses it. */
function usedBugs(origin: string, setIds: string[], setsDir: string) {
  const used = new Map<string, string>();
  for (const id of setIds) {
    const set = loadSet(id, setsDir);
    if (!set.ok)
      throw new Error(
        set.violations
          .map((v) => `${v.file}: ${v.field}: ${v.message}`)
          .join("\n"),
      );
    for (const c of set.cases)
      if (c.origin.set === origin) used.set(c.origin.bugId, id);
  }
  return used;
}

/** Why a case cannot be checked out; anything unforeseen is thrown on. */
function checkoutProblem(error: unknown): string {
  if (error instanceof PatchDoesNotApplyError)
    return "the published patch does not apply cleanly";
  if (error instanceof UnsafeSymlinkError)
    return "a symlink leaves the checkout";
  if (error instanceof SameTreeError) return "the patch changes nothing";
  throw error;
}

/**
 * Build a bug's case and put it through the harness's checkout. The checkout is
 * always the defect direction: a clean case holds the same two trees, swapped,
 * and both kinds are so drawn from the same bugs.
 */
async function makeCase(
  source: Source,
  project: string,
  bugId: string,
  kind: Case["kind"],
  bug: SourceBug,
  { run, work }: { run: GitRunner; work: string },
): Promise<{ case: Case } | { skip: string }> {
  if (describeFix(bug.message) === "")
    return { skip: "the fix commit has no message to describe the defect" };

  const build = (
    as: Case["kind"],
    labels: LabelRange[],
    changedFiles: string[],
  ) =>
    buildCase({
      source,
      toolVersion: pkg.version,
      project,
      bugId,
      bug,
      kind: as,
      labels,
      changedFiles,
    });

  let checkout: PreparedCheckout;
  try {
    checkout = await prepareCheckout(build("defect", [], bug.patchPaths), {
      run,
      parentDir: work,
      overrides: JSON.stringify(source.locations),
    });
  } catch (error) {
    return { skip: checkoutProblem(error) };
  }
  checkout.remove();

  const { diff, changedFiles } = checkout.inputs;
  if (changedFiles.some((file) => !bug.patchPaths.includes(file)))
    return { skip: "the diff changes a file the patch does not name" };
  const labels = labelRanges(diff);
  if (labels.length === 0)
    return { skip: "no changed line in the head to label" };
  const made = build(kind, labels, changedFiles);
  // The title is all paths, and a path may read as a hint.
  if (/defect|clean/i.test(made.title))
    return { skip: "its title would contain the name of a case kind" };
  return { case: made };
}

async function selectCases(
  source: Source,
  { want, seed, setsDir, excludeSets }: Options,
  io: { run: GitRunner; work: string },
) {
  const used = usedBugs(source.origin, excludeSets, setsDir);
  const skipped: Skip[] = [...source.skipped];
  const projects = source.projects.map(({ name, bugIds }) => ({
    name,
    bugIds: bugIds.filter((bugId) => {
      const set = used.get(`${name}-${bugId}`);
      if (set === undefined) return true;
      skipped.push({
        id: `${name}-${bugId}`,
        reason: `already used by set ${set}`,
      });
      return false;
    }),
  }));

  const cases: Case[] = [];
  const total: Counts = { defect: 0, clean: 0 };
  const byProject = new Map<string, Counts>();
  for (const { project, bugId } of selectionOrder(seed, projects)) {
    const counts = byProject.get(project) ?? { defect: 0, clean: 0 };
    const kind = pickKind(counts, total, want);
    if (kind === undefined) break;
    const loaded = await source.load(project, bugId);
    const made =
      "skip" in loaded
        ? loaded
        : await makeCase(source, project, bugId, kind, loaded.bug, io);
    if ("skip" in made) {
      skipped.push({ id: `${project}-${bugId}`, reason: made.skip });
      continue;
    }
    cases.push(made.case);
    total[kind]++;
    counts[kind]++;
    byProject.set(project, counts);
  }
  return { cases, total, skipped };
}

export async function importCommand(
  args: string[],
  {
    run = spawnGit,
    overrides,
    setsDir = LOCAL_SETS_DIR,
    out = console.log,
    err = console.error,
  }: {
    run?: GitRunner;
    /** As in repoLocation; the environment's when absent. */
    overrides?: string;
    setsDir?: string;
    out?: (line: string) => void;
    err?: (line: string) => void;
  } = {},
): Promise<number> {
  const options = parseOptions(args, setsDir);
  if (!options) {
    err(USAGE);
    return 2;
  }
  const dir = join(options.setsDir, options.id);
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    err(`${options.id}: the set directory already exists`);
    return 1;
  }
  // Imported sets are private: never written where they could be committed.
  const tracked = await trackedPathProblem(dir, run);
  if (tracked) {
    err(tracked);
    return 1;
  }

  const work = realpathSync(mkdtempSync(join(tmpdir(), "benchmark-import-")));
  try {
    mkdirSync(join(work, "home"));
    const source = await SOURCES[options.source].open({
      git: gitIn(work, run),
      work,
      commit: options.commit,
      overrides,
    });
    const { cases, total, skipped } = await selectCases(source, options, {
      run,
      work,
    });
    out(`skipped ${skipped.length}:`);
    for (const { id, reason } of skipped) out(`  ${id}: ${reason}`);
    if (cases.length === 0) throw new Error("no bug could become a case");

    const { want } = options;
    if (total.defect < want.defect || total.clean < want.clean)
      out(
        `the source ran out: only ${total.defect} of ${want.defect} defect and ${total.clean} of ${want.clean} clean case(s)`,
      );
    writeSet(
      dir,
      {
        id: options.id,
        version: "1",
        description: `Proof of concept from ${source.info.name} at ${options.commit}, seed ${options.seed}: ${total.defect} defect and ${total.clean} clean cases.`,
        purpose: "proof-of-concept",
        titles: "generated",
        sources: [source.info],
      },
      cases,
    );
    out(
      `wrote ${options.id}: ${total.defect} defect and ${total.clean} clean case(s) in ${dir}`,
    );
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await importCommand(process.argv.slice(2)));
