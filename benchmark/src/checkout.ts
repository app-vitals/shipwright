/**
 * Prepare one case for review: a checkout holding the head and its base as two
 * new commits and nothing else, and the inputs live review would build from it.
 *
 * Source objects are fetched and assembled in a staging repository; only what
 * the two new commits reach is packed into the checkout. Of the case, only the
 * repository, head, base, title and description are read, so nothing else can
 * show up in what a reviewer sees. Nothing from the repository is executed.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  buildReviewInputs,
  type ReviewInputs,
} from "../../plugins/shipwright/scripts/build-review-inputs.ts";
import type { Case, Revision } from "./format.ts";
import { type GitRunner, gitCommand, spawnGit } from "./git-command.ts";
import { repoLocation } from "./repo-location.ts";
import { unsafeSymlink } from "./symlinks.ts";

const COMMIT_MESSAGE = "Benchmark change\n";
const BASE_BRANCH = "main";
const HEAD_BRANCH = "change";

export class PatchDoesNotApplyError extends Error {
  override name = "PatchDoesNotApplyError";
}

export class SameTreeError extends Error {
  override name = "SameTreeError";
}

export class UnsafeSymlinkError extends Error {
  override name = "UnsafeSymlinkError";
}

export interface PreparedCheckout {
  /** The working tree at the head; `main` is the base. */
  dir: string;
  inputs: ReviewInputs;
  /** All of the case a reviewer is told. */
  metadata: { title: string; description: string };
  /** Deletes the checkout and the folder made for it. */
  remove: () => void;
}

export interface CheckoutOptions {
  run?: GitRunner;
  /** Where the case's own folder is made. */
  parentDir?: string;
  /** As in repoLocation; the environment's when absent. */
  overrides?: string;
}

const encode = (text: string) => new TextEncoder().encode(text);
/** Keeps a leading byte order mark, which is part of a name or a target. */
const decode = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
const records = (bytes: Uint8Array) =>
  decode(bytes).split("\0").filter(Boolean);

export function assertObjectId(value: string): string {
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(value))
    throw new Error("a commit of the case is not an object id");
  return value;
}

const formatOf = (commit: string) => (commit.length === 64 ? "sha256" : "sha1");

/** An https or file URL, or an absolute path: never an option or a helper. */
export function fetchLocation(url: string, overrides?: string): string {
  const location = repoLocation(url, overrides);
  if (!/^(https:\/\/|file:\/\/|\/)/.test(location))
    throw new Error(
      "the repository location must be an https or file URL, or an absolute path",
    );
  return location;
}

/** git in one case's scratch folder. */
export function gitIn(root: string, run: GitRunner) {
  const call = (
    cwd: string,
    args: string[],
    io: { stdin?: Uint8Array; indexFile?: string } = {},
  ) =>
    run(
      gitCommand(args, {
        cwd,
        home: join(root, "home"),
        path: process.env.PATH ?? "",
        ...io,
      }),
    );
  return {
    try: call,
    async run(...[cwd, args, io]: Parameters<typeof call>) {
      const { exitCode, stdout, stderr } = await call(cwd, args, io);
      if (exitCode !== 0)
        throw new Error(
          `git ${args[0]} failed: ${stderr.replaceAll(root, "")}`.trim(),
        );
      return stdout;
    },
    async init(dir: string, format: string, ...args: string[]) {
      mkdirSync(dir, { recursive: true });
      await this.run(dir, [
        "init",
        "--quiet",
        "--template=",
        `--object-format=${format}`,
        ...args,
      ]);
      return dir;
    },
  };
}

type Git = ReturnType<typeof gitIn>;

/** Fetch single commits, without their history, into a staging repository. */
export async function fetchCommits(
  git: Git,
  dir: string,
  location: string,
  commits: string[],
) {
  await git.init(dir, formatOf(commits[0] as string), "--bare");
  await git.run(dir, [
    "fetch",
    "--quiet",
    "--depth=1",
    "--no-tags",
    "--no-recurse-submodules",
    "--no-write-fetch-head",
    "--",
    location,
    ...new Set(commits),
  ]);
}

/** The id of the tree a head or base describes. */
async function buildTree(
  git: Git,
  staging: string,
  rev: Revision,
  patch: Uint8Array | undefined,
): Promise<string> {
  // A plain commit keeps its own tree, byte for byte.
  if (!rev.pathsFrom && !patch)
    return decode(
      await git.run(staging, ["rev-parse", `${rev.commit}^{tree}`]),
    ).trim();

  const io = { indexFile: join(staging, "benchmark-index") };
  await git.run(staging, ["read-tree", rev.commit], io);
  if (rev.pathsFrom) {
    const { commit, paths } = rev.pathsFrom;
    // One character per byte, so a name goes back to git exactly as it came.
    const list = async (args: string[]) =>
      Buffer.from(await git.run(staging, [...args, "--", ...paths], io))
        .toString("latin1")
        .split("\0")
        .filter(Boolean);
    const present = await list(["ls-files", "-z"]);
    const wanted = await list(["ls-tree", "-r", "-z", "--full-tree", commit]);
    // Mode 0 removes: a path the other commit lacks is deleted.
    const none = "0".repeat(commit.length);
    const entries = [...present.map((p) => `0 ${none}\t${p}`), ...wanted];
    await git.run(staging, ["update-index", "-z", "--index-info"], {
      ...io,
      stdin: Buffer.from(entries.map((e) => `${e}\0`).join(""), "latin1"),
    });
  }
  if (rev.patch && patch) {
    const reverse = rev.patch.direction === "reverse" ? ["--reverse"] : [];
    const applied = await git.try(
      staging,
      ["apply", "--cached", "--whitespace=nowarn", ...reverse, "-"],
      { ...io, stdin: patch },
    );
    if (applied.exitCode !== 0)
      throw new PatchDoesNotApplyError(
        `the published patch does not apply cleanly: ${applied.stderr.trim()}`,
      );
  }
  return decode(await git.run(staging, ["write-tree"], io)).trim();
}

async function checkSymlinks(git: Git, staging: string, tree: string) {
  const links: [string, string][] = [];
  const entries = records(
    await git.run(staging, ["ls-tree", "-r", "-z", "--full-tree", tree]),
  );
  for (const entry of entries) {
    if (!entry.startsWith("120000 ")) continue;
    const tab = entry.indexOf("\t");
    const id = entry.slice(0, tab).split(" ")[2] as string;
    const target = decode(await git.run(staging, ["cat-file", "blob", id]));
    const path = entry.slice(tab + 1);
    // A name that is not UTF-8 cannot be checked faithfully.
    if (`${path}${target}`.includes("\ufffd"))
      throw new UnsafeSymlinkError("a symlink is not valid UTF-8");
    // git writes a target only up to its first NUL, not the one checked here.
    if (target.includes("\0"))
      throw new UnsafeSymlinkError("a symlink target holds a NUL");
    links.push([path, target]);
  }
  const bad = unsafeSymlink(links);
  if (bad !== undefined)
    throw new UnsafeSymlinkError(`symlink leaves the checkout: ${bad}`);
}

/** Reads a checkout file, never one that resolves to outside the checkout. */
function readWithin(dir: string, path: string): string | null {
  let real: string;
  try {
    real = realpathSync(join(dir, path));
  } catch {
    return null;
  }
  if (!real.startsWith(`${dir}${sep}`))
    throw new UnsafeSymlinkError(`symlink leaves the checkout: ${path}`);
  try {
    return readFileSync(real, "utf8");
  } catch {
    return null;
  }
}

async function build(
  testCase: Case,
  root: string,
  git: Git,
  overrides: string | undefined,
): Promise<{ dir: string; inputs: ReviewInputs }> {
  const { head, base } = testCase;
  for (const rev of [head, base])
    for (const id of [rev.commit, rev.pathsFrom?.commit, rev.patch?.commit])
      if (id !== undefined) assertObjectId(id);
  const source = fetchLocation(testCase.repo, overrides);
  const patchSources = [head, base].map(
    (rev) => rev.patch && fetchLocation(rev.patch.repo, overrides),
  );

  mkdirSync(join(root, "home"));
  const staging = join(root, "staging", "source");
  await fetchCommits(
    git,
    staging,
    source,
    [head, base].flatMap((rev) => [
      rev.commit,
      ...(rev.pathsFrom ? [rev.pathsFrom.commit] : []),
    ]),
  );

  const trees: string[] = [];
  for (const [i, rev] of [head, base].entries()) {
    let patch: Uint8Array | undefined;
    if (rev.patch) {
      const dir = join(root, "staging", `patch-${i}`);
      await fetchCommits(git, dir, patchSources[i] as string, [
        rev.patch.commit,
      ]);
      patch = await git.run(dir, [
        "cat-file",
        "blob",
        `${rev.patch.commit}:${rev.patch.path}`,
      ]);
    }
    const tree = await buildTree(git, staging, rev, patch);
    await checkSymlinks(git, staging, tree);
    trees.push(tree);
  }
  const [headTree, baseTree] = trees as [string, string];
  if (headTree === baseTree)
    throw new SameTreeError("the head and the base have the same tree");

  const commit = async (tree: string, ...parents: string[]) =>
    decode(
      await git.run(staging, ["commit-tree", tree, ...parents], {
        stdin: encode(COMMIT_MESSAGE),
      }),
    ).trim();
  const baseCommit = await commit(baseTree);
  const headCommit = await commit(headTree, "-p", baseCommit);

  const dir = await git.init(
    join(root, "checkout"),
    formatOf(head.commit),
    `--initial-branch=${HEAD_BRANCH}`,
  );
  mkdirSync(join(dir, ".git/objects/pack"), { recursive: true });
  await git.run(
    staging,
    ["pack-objects", "--quiet", "--revs", join(dir, ".git/objects/pack/pack")],
    { stdin: encode(`${headCommit}\n`) },
  );
  for (const [branch, id] of [
    [BASE_BRANCH, baseCommit],
    [HEAD_BRANCH, headCommit],
  ])
    await git.run(dir, ["update-ref", `refs/heads/${branch}`, id as string]);
  await git.run(dir, ["read-tree", "--reset", "-u", "HEAD"]);

  const diff = ["diff", "--no-ext-diff", "--no-textconv"];
  const range = `${BASE_BRANCH}...HEAD`;
  const inputs = buildReviewInputs({
    diff: decode(await git.run(dir, [...diff, range])),
    changedFiles: records(
      await git.run(dir, [...diff, "--name-only", "-z", range]),
    ),
    readFile: (path) => readWithin(dir, path),
  });
  return { dir, inputs };
}

export async function prepareCheckout(
  testCase: Case,
  { run = spawnGit, parentDir = tmpdir(), overrides }: CheckoutOptions = {},
): Promise<PreparedCheckout> {
  // The folder's name says nothing about the case.
  const root = realpathSync(mkdtempSync(join(parentDir, "review-")));
  const remove = () => rmSync(root, { recursive: true, force: true });
  try {
    const built = await build(testCase, root, gitIn(root, run), overrides);
    for (const name of ["staging", "home"])
      rmSync(join(root, name), { recursive: true, force: true });
    const { title, description } = testCase;
    return { ...built, metadata: { title, description }, remove };
  } catch (error) {
    remove();
    throw error;
  }
}
