/**
 * `task benchmark:mirror -- {set-id} [options]`: keep a local copy of the
 * commits a set names, so that a run fetches each case from disk instead of
 * from the network once per unit. No model is called.
 *
 * A mirror is a bare repository holding those commits without their history,
 * each under a ref of its own so that it can be fetched by id. The command
 * writes the map of repository URL to mirror that
 * SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES takes.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  assertObjectId,
  fetchCommits,
  fetchLocation,
  gitIn,
} from "./checkout.ts";
import type { Case } from "./format.ts";
import { type GitRunner, spawnGit } from "./git-command.ts";
import { loadSet, SETS_DIR } from "./set-loader.ts";
import { trackedPathProblem } from "./untracked-path.ts";

/** Where mirrors are written. They hold other projects' code: git-ignored. */
export const LOCAL_MIRRORS_DIR = join(import.meta.dir, "../local/mirrors");
/** The map, in the mirrors folder of a set. */
export const OVERRIDES_FILE = "overrides.json";
/** Repositories fetched at once. */
const CONCURRENCY = 4;

const USAGE = `usage: task benchmark:mirror -- {set-id} [options]
  --sets-dir DIR        where the set is read (benchmark/sets)
  --mirrors-dir DIR     where mirrors are written (benchmark/local/mirrors/{set-id})`;

/** Every commit the cases read, by the repository it is fetched from. */
export function mirrorPlan(cases: Case[]): Map<string, string[]> {
  const byRepo = new Map<string, Set<string>>();
  const add = (repo: string, commit: string) => {
    assertObjectId(commit);
    byRepo.set(repo, (byRepo.get(repo) ?? new Set()).add(commit));
  };
  for (const testCase of cases)
    for (const rev of [testCase.head, testCase.base]) {
      add(testCase.repo, rev.commit);
      if (rev.pathsFrom) add(testCase.repo, rev.pathsFrom.commit);
      if (rev.patch) add(rev.patch.repo, rev.patch.commit);
    }
  return new Map(
    [...byRepo].sort().map(([repo, commits]) => [repo, [...commits].sort()]),
  );
}

/** A folder name that is readable, and that no two URLs share. */
export function mirrorName(url: string): string {
  const words = url
    .replace(/^[a-z]+:\/\//, "")
    .replace(/\.git$/, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-60);
  const hash = createHash("sha256").update(url).digest("hex").slice(0, 8);
  return `${words}-${hash}.git`;
}

export interface MirrorOptions {
  run?: GitRunner;
  /** As in repoLocation: where the mirrors themselves are fetched from. */
  overrides?: string;
  onMirror?: (repo: string, commits: number) => void;
}

/**
 * Builds or refreshes one mirror per repository under `mirrorsDir` and returns
 * the map of URL to mirror. Commits of one repository must share one object
 * format.
 */
export async function buildMirrors(
  cases: Case[],
  mirrorsDir: string,
  { run = spawnGit, overrides, onMirror }: MirrorOptions = {},
): Promise<Record<string, string>> {
  const root = resolve(mirrorsDir);
  // An empty home for git, as in a checkout.
  mkdirSync(join(root, "home"), { recursive: true });
  const git = gitIn(root, run);
  const plan = [...mirrorPlan(cases)];
  const sources = plan.map(([repo]) => {
    const location = fetchLocation(repo, overrides);
    // The written map is still set on a rerun: a mirror cannot refresh itself,
    // so it is fetched from the repository URL.
    return resolve(location) === join(root, mirrorName(repo))
      ? fetchLocation(repo, "")
      : location;
  });
  const map: Record<string, string> = {};

  let next = 0;
  const worker = async () => {
    while (next < plan.length) {
      const index = next++;
      const [repo, commits] = plan[index] as [string, string[]];
      const dir = join(root, mirrorName(repo));
      await fetchCommits(git, dir, sources[index] as string, commits);
      // A commit is served by id only when a ref points at it.
      for (const commit of commits)
        await git.run(dir, ["update-ref", `refs/mirror/${commit}`, commit]);
      map[repo] = dir;
      onMirror?.(repo, commits.length);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return Object.fromEntries(Object.entries(map).sort());
}

export interface MirrorCommandDeps extends MirrorOptions {
  out?: (line: string) => void;
  err?: (line: string) => void;
}

export async function mirrorCommand(
  args: string[],
  {
    out = console.log,
    err = console.error,
    overrides = process.env.SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES,
    run,
  }: MirrorCommandDeps = {},
): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch {
    parsed = null;
  }
  if (!parsed) {
    err(USAGE);
    return 2;
  }
  const { setId, setsDir } = parsed;
  try {
    const loaded = loadSet(setId, setsDir);
    if (!loaded.ok) {
      for (const v of loaded.violations)
        err(`${v.file}: ${v.field}: ${v.message}`);
      return 1;
    }
    const mirrorsDir = resolve(
      parsed.mirrorsDir ?? join(LOCAL_MIRRORS_DIR, setId),
    );
    const tracked = await trackedPathProblem(mirrorsDir, run);
    if (tracked) throw new Error(tracked);

    const map = await buildMirrors(loaded.cases, mirrorsDir, {
      run,
      overrides,
      onMirror: (repo, commits) => out(`${repo}: ${commits} commit(s)`),
    });
    const file = join(mirrorsDir, OVERRIDES_FILE);
    writeFileSync(file, `${JSON.stringify(map, null, 2)}\n`);
    out(`mirrored ${Object.keys(map).length} repositories in ${mirrorsDir}`);
    out(`export SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES="$(cat '${file}')"`);
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}

function parse(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "sets-dir": { type: "string" },
      "mirrors-dir": { type: "string" },
    },
  });
  const [setId, ...rest] = positionals;
  if (!setId || rest.length > 0) return null;
  return {
    setId,
    setsDir: values["sets-dir"] ? resolve(values["sets-dir"]) : SETS_DIR,
    mirrorsDir: values["mirrors-dir"],
  };
}

if (import.meta.main) process.exit(await mirrorCommand(process.argv.slice(2)));
