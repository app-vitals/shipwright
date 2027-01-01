/**
 * The one check that keeps what the benchmark writes out of version control:
 * imported sets and run results are private, so a folder inside a repository is
 * accepted only when git ignores it. When git cannot say, the folder is refused.
 */
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { type GitRunner, gitCommand, spawnGit } from "./git-command.ts";

const MAX_HOPS = 40;

/** Where a write to `path` would really land, whether or not it exists yet. */
function landsAt(path: string, hops = 0): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    let link: string | undefined;
    try {
      if (lstatSync(path).isSymbolicLink()) link = readlinkSync(path);
    } catch {
      // Not there yet.
    }
    if (link === undefined) return join(landsAt(parent, hops), basename(path));
    if (hops >= MAX_HOPS) throw new Error(`too many symlinks at ${path}`);
    return landsAt(resolve(landsAt(parent, hops), link), hops + 1);
  }
}

/** The nearest folder at or above `path` that is the top of a work tree. */
function repositoryOf(path: string): string | null {
  if (existsSync(join(path, ".git"))) return path;
  const parent = dirname(path);
  return parent === path ? null : repositoryOf(parent);
}

/** Whether git would track any of `probes`, names below where `path` lands. */
async function problemAt(
  path: string,
  probes: string[],
  run: GitRunner,
): Promise<string | null> {
  const target = landsAt(resolve(path));
  const refused = `${path}: inside a git repository that git does not ignore`;
  if (target.split(sep).includes(".git")) return refused;
  const root = repositoryOf(target);
  if (root === null) return null;

  for (const probe of probes) {
    const command = gitCommand(
      [
        "check-ignore",
        "--quiet",
        "--",
        `./${join(relative(root, target), probe)}`,
      ],
      { cwd: root, home: tmpdir(), path: process.env.PATH ?? "" },
    );
    // check-ignore refuses this option; the path above cannot be a pattern.
    const argv = command.argv.filter((a) => a !== "--literal-pathspecs");
    const { exitCode } = await run({ ...command, argv });
    if (exitCode === 1) return refused;
    if (exitCode !== 0)
      return `${path}: could not ask git whether it ignores this path, so it is refused`;
  }
  return null;
}

/**
 * Null when files may be written under `dir`: it is outside any git repository,
 * or git ignores what would be written there. Otherwise, why not.
 */
export function trackedPathProblem(
  dir: string,
  run: GitRunner = spawnGit,
): Promise<string | null> {
  // Files that could be written are asked about, not the folder itself: a
  // pattern such as `results/` does not match a folder that is not there yet.
  return problemAt(dir, ["probe", "probe.json"], run);
}

/**
 * The same for one named file, which may already be tracked in a folder git
 * ignores.
 */
export function trackedFileProblem(
  file: string,
  run: GitRunner = spawnGit,
): Promise<string | null> {
  // The empty probe asks about the file itself.
  return problemAt(file, [""], run);
}

/**
 * Null when git tracks no file under `dir`: an ignored folder may still hold
 * force-added files, which a write by any name there could replace.
 */
export async function trackedContentProblem(
  dir: string,
  run: GitRunner = spawnGit,
): Promise<string | null> {
  const target = landsAt(resolve(dir));
  const root = repositoryOf(target);
  if (root === null) return null;
  const command = gitCommand(
    ["ls-files", "-z", "--", `./${relative(root, target)}`],
    { cwd: root, home: tmpdir(), path: process.env.PATH ?? "" },
  );
  const { exitCode, stdout } = await run(command);
  if (exitCode !== 0)
    return `${dir}: could not ask git what it tracks here, so it is refused`;
  return stdout.length > 0 ? `${dir}: holds files that git tracks` : null;
}
