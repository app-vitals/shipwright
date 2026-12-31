/**
 * What every research bug set's reader shares: the shape the importer drives,
 * and the git reads of the set itself and of a project's public repository.
 */
import { join } from "node:path";
import { fetchCommits, fetchLocation, type gitIn } from "./checkout.ts";
import type { SetInfo } from "./format.ts";
import type { SourceBug } from "./import-cases.ts";
import type { Project } from "./import-selection.ts";

export interface Skip {
  id: string;
  reason: string;
}

export type Loaded = { bug: SourceBug } | { skip: string };

type Git = ReturnType<typeof gitIn>;

export interface OpenOptions {
  git: Git;
  /** An empty folder for the fetched repositories. */
  work: string;
  commit: string;
  overrides: string | undefined;
}

export interface Source {
  id: string;
  origin: string;
  derivation: string;
  info: SetInfo["sources"][number];
  projects: Project[];
  skipped: Skip[];
  /** Local copies of what the harness will fetch, by the URL a case names. */
  locations: Record<string, string>;
  isTestFile: (path: string) => boolean;
  load: (project: string, bugId: string) => Promise<Loaded>;
}

/** A name from a source is its own text: print only a plain one. */
export const printable = (name: string) => name.replace(/[^\w-]/g, "?");

async function text(git: Git, dir: string, args: string[]) {
  return new TextDecoder().decode(await git.run(dir, args));
}

/** The research set itself, fetched and read at one pinned commit. */
export async function openMetadata(
  url: string,
  { git, work, commit, overrides }: OpenOptions,
) {
  const dir = join(work, "metadata");
  await fetchCommits(git, dir, fetchLocation(url, overrides), [commit]);
  return {
    dir,
    /** Undefined when there is no such file. */
    async read(path: string): Promise<string | undefined> {
      const result = await git.try(dir, [
        "cat-file",
        "blob",
        `${commit}:${path}`,
      ]);
      return result.exitCode === 0
        ? new TextDecoder().decode(result.stdout)
        : undefined;
    },
    /** The names in a folder, which must exist. */
    async list(path: string): Promise<string[]> {
      const names = await text(git, dir, [
        "ls-tree",
        "-z",
        "--name-only",
        `${commit}:${path}`,
      ]);
      return names.split("\0").filter(Boolean);
    },
  };
}

/** What git says when a repository does not have the commit asked for. */
const NO_SUCH_COMMIT =
  /not our ref|couldn't find remote ref|unadvertised object/i;

/** False when the repository does not have the commit. */
export async function fetchPublic(
  git: Git,
  dir: string,
  location: string,
  commit: string,
): Promise<boolean> {
  try {
    await fetchCommits(git, dir, location, [commit]);
    return true;
  } catch (error) {
    // Any other failure ends the import: skipping would change the set.
    if (!NO_SUCH_COMMIT.test((error as Error).message)) throw error;
    return false;
  }
}

export async function commitDateAndMessage(
  git: Git,
  dir: string,
  commit: string,
) {
  const shown = await text(git, dir, [
    "show",
    "--no-patch",
    "--no-show-signature",
    "--format=%cI%x00%B",
    commit,
  ]);
  const [date = "", message = ""] = shown.split("\0");
  return { date, message };
}

/**
 * The parents a commit records, read from the object itself, so that they are
 * known even when its history was not fetched.
 */
export async function commitParents(git: Git, dir: string, commit: string) {
  const object = await text(git, dir, ["cat-file", "commit", commit]);
  const [header = ""] = object.split("\n\n");
  return header
    .split("\n")
    .filter((line) => line.startsWith("parent "))
    .map((line) => line.slice("parent ".length));
}
