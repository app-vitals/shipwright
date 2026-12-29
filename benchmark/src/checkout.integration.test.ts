/**
 * prepareCheckout with real git against throwaway repositories: what the
 * checkout holds, what the reviewer inputs hold, and what is refused.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PatchDoesNotApplyError,
  prepareCheckout,
  UnsafeSymlinkError,
} from "./checkout.ts";
import { buildFixture, FIXTURE_REPO_URL } from "./fixture.ts";
import type { Case, Revision } from "./format.ts";
import { type GitRunner, spawnGit } from "./git-command.ts";
import { loadSet } from "./set-loader.ts";

const scratch = mkdtempSync(join(tmpdir(), "benchmark-checkout-"));
const fixtureRepo = join(scratch, "fixture-repo");
const madeRepo = join(scratch, "made-repo");
const patchRepo = join(scratch, "patch-repo");
const MADE_URL = "https://example.com/org/made.git";
const PATCH_URL = "https://example.com/org/patches.git";
const overrides = JSON.stringify({
  [FIXTURE_REPO_URL]: fixtureRepo,
  [MADE_URL]: madeRepo,
  [PATCH_URL]: `file://${patchRepo}`,
});

function git(
  dir: string,
  args: string[],
  input: string | Uint8Array = "",
): string {
  const result = Bun.spawnSync(["git", "-C", dir, ...args], {
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Source Author",
      GIT_AUTHOR_EMAIL: "source@example.com",
      GIT_COMMITTER_NAME: "Source Author",
      GIT_COMMITTER_EMAIL: "source@example.com",
    },
    stdin: typeof input === "string" ? new TextEncoder().encode(input) : input,
  });
  if (result.exitCode !== 0)
    throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

type Files = Record<string, string | { link: string }>;

/** A commit holding exactly `files`, on top of the repository's main. */
function commit(dir: string, files: Files): string {
  git(dir, ["read-tree", "--empty"]);
  for (const [path, value] of Object.entries(files)) {
    const link = typeof value !== "string";
    const blob = git(
      dir,
      ["hash-object", "-w", "--stdin", "--no-filters"],
      link ? value.link : value,
    ).trim();
    const mode = link ? "120000" : "100644";
    git(dir, ["update-index", "--add", "--cacheinfo", mode, blob, path]);
  }
  return commitTree(dir, git(dir, ["write-tree"]).trim());
}

/** A commit of `tree`, on top of the repository's main. */
function commitTree(dir: string, tree: string): string {
  const parent = git(dir, ["for-each-ref", "--format=%(objectname)"]).trim();
  const sha = git(
    dir,
    ["commit-tree", tree, ...(parent ? ["-p", parent] : [])],
    "Secret source message\n",
  ).trim();
  git(dir, ["update-ref", "refs/heads/main", sha]);
  return sha;
}

beforeAll(() => {
  buildFixture(fixtureRepo);
  for (const dir of [madeRepo, patchRepo]) {
    mkdirSync(dir);
    git(dir, ["init", "--quiet", "--bare", "--initial-branch=main"]);
  }
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function fixtureCases(): Case[] {
  const set = loadSet("fixture");
  if (!set.ok) throw new Error("the fixture set is invalid");
  return set.cases;
}

const madeCase = (head: Revision, base: Revision): Case => ({
  ...(fixtureCases()[0] as Case),
  repo: MADE_URL,
  head,
  base,
});

/** A folder of its own, so a test can see what a call left behind. */
const parent = () => mkdtempSync(join(scratch, "parent-"));

const prepare = (c: Case, parentDir = parent(), run?: GitRunner) =>
  prepareCheckout(c, { overrides, parentDir, run });

/** Refused as head and as base, with nothing left behind. */
async function expectRefused(bad: string) {
  const good = commit(madeRepo, { f: "2" });
  for (const [head, base] of [
    [bad, good],
    [good, bad],
  ] as const) {
    const parentDir = parent();
    await expect(
      prepare(madeCase({ commit: head }, { commit: base }), parentDir),
    ).rejects.toBeInstanceOf(UnsafeSymlinkError);
    expect(readdirSync(parentDir)).toEqual([]);
  }
}

/** The tree a head or base describes, derived in the source repository. */
function expectedTree(repo: string, rev: Revision): string {
  git(repo, ["read-tree", rev.commit]);
  if (rev.pathsFrom) {
    const { commit: from, paths } = rev.pathsFrom;
    git(
      repo,
      ["update-index", "--index-info"],
      git(repo, ["ls-tree", "-r", from, "--", ...paths]),
    );
  }
  if (rev.patch) {
    const patch = git(repo, ["show", `${rev.patch.commit}:${rev.patch.path}`]);
    const reverse = rev.patch.direction === "reverse" ? ["--reverse"] : [];
    git(repo, ["apply", "--cached", ...reverse, "-"], patch);
  }
  return git(repo, ["write-tree"]).trim();
}

const lines = (text: string) => text.split("\n").filter(Boolean);
const allObjects = (dir: string) =>
  lines(
    git(dir, [
      "cat-file",
      "--batch-all-objects",
      "--batch-check=%(objectname)",
    ]),
  ).sort();

/** Every file under a folder, with its path, as one string. */
const everything = (dir: string): string =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => {
      const path = join(e.parentPath, e.name);
      return `${path}\n${readFileSync(path, "latin1")}`;
    })
    .join("\n");

describe("prepareCheckout", () => {
  test.each(fixtureCases().map((c) => [c.id, c] as const))(
    "%s holds its head and base and nothing else",
    async (_id, c) => {
      const parentDir = parent();
      const { dir } = await prepare(c, parentDir);
      const [head, base, ...more] = lines(
        git(dir, ["rev-list", "--all", "HEAD"]),
      );
      expect(more).toEqual([]);
      expect(git(dir, ["rev-parse", "HEAD", "HEAD^", "main"])).toBe(
        `${head}\n${base}\n${base}\n`,
      );
      expect(lines(git(dir, ["log", "--format=%B", "HEAD"]))).toEqual([
        "Benchmark change",
        "Benchmark change",
      ]);
      expect(git(dir, ["rev-parse", "HEAD^{tree}"]).trim()).toBe(
        expectedTree(fixtureRepo, c.head),
      );
      expect(git(dir, ["rev-parse", "main^{tree}"]).trim()).toBe(
        expectedTree(fixtureRepo, c.base),
      );
      expect(lines(git(dir, ["for-each-ref", "--format=%(refname)"]))).toEqual([
        "refs/heads/change",
        "refs/heads/main",
      ]);
      expect(git(dir, ["remote"])).toBe("");
      expect(existsSync(join(dir, ".git/FETCH_HEAD"))).toBe(false);
      expect(existsSync(join(dir, ".git/logs"))).toBe(false);
      expect(allObjects(dir)).toEqual(
        lines(
          git(dir, ["rev-list", "--objects", "--no-object-names", "HEAD"]),
        ).sort(),
      );
      expect(allObjects(dir)).not.toContain(c.head.commit);
      expect(allObjects(dir)).not.toContain(c.base.commit);
      expect(git(dir, ["status", "--porcelain"])).toBe("");
      // The staging repository and the throwaway home are gone.
      const [root] = readdirSync(parentDir);
      expect(readdirSync(join(parentDir, root as string))).toEqual([
        "checkout",
      ]);
    },
  );

  test("gives the same commits every time", async () => {
    const c = fixtureCases()[0] as Case;
    const head = async () => git((await prepare(c)).dir, ["rev-parse", "HEAD"]);
    expect(await head()).toBe(await head());
  });

  test("builds the inputs live review builds", async () => {
    const base = commit(madeRepo, {
      "CLAUDE.md": "root rules",
      "src é/CLAUDE.md": { link: "../docs/rules.md" },
      "docs/rules.md": "nested rules",
      "src é/a b.ts": "one\n",
    });
    const head = commit(madeRepo, {
      "CLAUDE.md": "root rules",
      "src é/CLAUDE.md": { link: "../docs/rules.md" },
      "docs/rules.md": "nested rules",
      "src é/a b.ts": "two\n",
    });
    const c = madeCase({ commit: head }, { commit: base });
    const { dir, inputs, metadata } = await prepare(c);
    expect(metadata).toEqual({ title: c.title, description: c.description });
    expect(inputs.diff).toBe(git(dir, ["diff", "main...HEAD"]));
    expect(inputs.diff).toContain("+two");
    expect(inputs.changedFiles).toEqual(["src é/a b.ts"]);
    expect(inputs.claudeMdBundle).toBe(
      "## CLAUDE.md (root)\n\nroot rules\n\n## CLAUDE.md (src é)\n\nnested rules",
    );
    expect(readlinkSync(join(dir, "src é/CLAUDE.md"))).toBe("../docs/rules.md");
  });

  test("takes pathsFrom as that commit has them, deletions included", async () => {
    const before = commit(madeRepo, { "d/a": "1", "d/b": "2", keep: "k" });
    const after = commit(madeRepo, { "d/a": "3", "d/c": "4", keep: "other" });
    const { inputs } = await prepare(
      madeCase(
        { commit: before, pathsFrom: { commit: after, paths: ["d"] } },
        { commit: before },
      ),
    );
    expect(inputs.changedFiles).toEqual(["d/a", "d/b", "d/c"]);
  });

  test("keeps the exact bytes of the names pathsFrom replaces", async () => {
    // One commit per name: a byte order mark first in the listing, and a byte
    // that is not UTF-8, which only a tree built from bytes can hold.
    const treeOf = (name: number[], content: string) => {
      const blob = git(madeRepo, ["hash-object", "-w", "--stdin"], content);
      const entry = new TextEncoder().encode(`100644 blob ${blob.trim()}\t`);
      return git(
        madeRepo,
        ["mktree", "-z"],
        new Uint8Array([...entry, ...name, 0]),
      ).trim();
    };
    for (const name of [
      [0xef, 0xbb, 0xbf, 0x61],
      [0x61, 0xff],
    ]) {
      const before = commitTree(madeRepo, treeOf(name, "1"));
      const after = commitTree(madeRepo, treeOf(name, "2"));
      const { dir } = await prepare(
        madeCase(
          { commit: before, pathsFrom: { commit: after, paths: ["."] } },
          { commit: before },
        ),
      );
      expect(git(dir, ["rev-parse", "HEAD^{tree}"])).toBe(
        git(madeRepo, ["rev-parse", `${after}^{tree}`]),
      );
    }
  });

  test("refuses a head and base with the same tree, leaving nothing", async () => {
    const before = commit(madeRepo, { same: "1", other: "a" });
    const after = commit(madeRepo, { same: "1", other: "b" });
    const parentDir = parent();
    await expect(
      prepare(
        madeCase(
          { commit: before, pathsFrom: { commit: after, paths: ["same"] } },
          { commit: before },
        ),
        parentDir,
      ),
    ).rejects.toThrow("same tree");
    expect(readdirSync(parentDir)).toEqual([]);
  });

  test("applies a patch published in another repository", async () => {
    const base = commit(madeRepo, { f: "old\n" });
    const published = commit(patchRepo, {
      "p/fix.patch":
        "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n",
    });
    const patch = {
      repo: PATCH_URL,
      commit: published,
      path: "p/fix.patch",
      direction: "forward" as const,
    };
    const { dir } = await prepare(
      madeCase({ commit: base, patch }, { commit: base }),
    );
    expect(readFileSync(join(dir, "f"), "utf8")).toBe("new\n");
  });

  test.each(["defect", "clean"] as const)(
    "shows nothing of the answer for a %s case",
    async (kind) => {
      const found = fixtureCases().find((c) => c.kind === kind) as Case;
      const c: Case = {
        ...found,
        id: "zz-id-marker",
        split: "holdout",
        origin: { set: "zz-origin-marker", bugId: "zz-bug-marker" },
        provenance: {
          derivation: "zz-derivation-marker",
          toolVersion: "zz-tool-marker",
        },
        labels: found.labels?.map((l) => ({
          ...l,
          description: "zz-label-marker",
        })),
        cleanReason: found.cleanReason && "zz-reason-marker",
      };
      const commands: unknown[] = [];
      const prepared = await prepare(c, parent(), (command) => {
        commands.push({ ...command, stdin: undefined });
        return spawnGit(command);
      });
      const { dir, inputs, metadata } = prepared;
      expect(Object.keys(metadata)).toEqual(["title", "description"]);
      // Everything with a name or a message: what the reviewer is given, the
      // git calls, every path in the checkout, its refs and both commits.
      const named = [
        JSON.stringify({ dir, inputs, metadata, commands }),
        readdirSync(dir, { recursive: true }).join("\n"),
        git(dir, ["for-each-ref"]),
        git(dir, ["cat-file", "commit", "HEAD"]),
        git(dir, ["cat-file", "commit", "main"]),
      ].join("\n");
      expect(named).not.toMatch(/defect|clean|holdout|secret source/i);
      expect(`${named}\n${everything(dir)}`).not.toContain("zz-");
    },
  );

  test("remove() deletes everything it made", async () => {
    const parentDir = parent();
    const prepared = await prepare(fixtureCases()[0] as Case, parentDir);
    prepared.remove();
    expect(readdirSync(parentDir)).toEqual([]);
  });

  test("fails by name, leaving nothing, when a patch does not apply", async () => {
    const c = fixtureCases()[2] as Case;
    // Forward onto a tree that already has it.
    const patch = { ...c.head.patch, direction: "reverse" } as const;
    const parentDir = parent();
    const failing = prepare(
      { ...c, head: { ...c.head, patch: patch as Revision["patch"] } },
      parentDir,
    );
    await expect(failing).rejects.toBeInstanceOf(PatchDoesNotApplyError);
    expect(readdirSync(parentDir)).toEqual([]);
  });

  test.each<[string, Files]>([
    ["absolute", { "CLAUDE.md": { link: "/etc/hostname" }, f: "1" }],
    ["escaping", { "CLAUDE.md": { link: "../../x" }, f: "1" }],
    ["chained", { "d/up": { link: ".." }, a: { link: "d/up/.." }, f: "1" }],
    ["into .git", { "CLAUDE.md": { link: ".git/config" }, f: "1" }],
    [
      "escaping (behind a byte order mark)",
      {
        "x/d": { link: "sub/deep" },
        "x/\ufeffd": { link: "." },
        "x/L": { link: "\ufeffd/../../.." },
        f: "1",
      },
    ],
    // git writes a target only up to its first NUL.
    ["escaping (cut at a NUL)", { "x/L": { link: "../..\0z" }, f: "1" }],
  ])("refuses an %s symlink in head or base", async (_name, files) => {
    await expectRefused(commit(madeRepo, files));
  });

  test("refuses symlinks that are not valid UTF-8", async () => {
    // Decoded, the first two names are the same, so following x/L by them
    // would end inside the checkout; by its bytes, it leaves.
    const link = (name: string, target: string) => {
      const blob = git(
        madeRepo,
        ["hash-object", "-w", "--stdin"],
        Buffer.from(target, "latin1"),
      ).trim();
      return `120000 blob ${blob}\t${name}\0`;
    };
    const x = git(
      madeRepo,
      ["mktree", "-z"],
      Buffer.from(
        link("\xfe", ".") +
          link("\xff", "sub/deep") +
          link("L", "\xfe/../../.."),
        "latin1",
      ),
    ).trim();
    const tree = git(madeRepo, ["mktree", "-z"], `040000 tree ${x}\tx\0`);
    await expectRefused(commitTree(madeRepo, tree.trim()));
  });

  test.each([
    ["ext::sh -c id"],
    ["--upload-pack=id"],
    ["git@example.com:org/repo.git"],
    ["relative/path"],
  ])("never hands git the location %s", async (location) => {
    const commands: unknown[] = [];
    await expect(
      prepareCheckout(
        madeCase({ commit: "a".repeat(40) }, { commit: "b".repeat(40) }),
        {
          overrides: JSON.stringify({ [MADE_URL]: location }),
          parentDir: parent(),
          run: (command) => {
            commands.push(command);
            return spawnGit(command);
          },
        },
      ),
    ).rejects.toThrow("location");
    expect(commands).toEqual([]);
  });

  test("never hands git a commit that is not an object id", async () => {
    const parentDir = parent();
    await expect(
      prepare(
        madeCase({ commit: "--all" }, { commit: "a".repeat(40) }),
        parentDir,
      ),
    ).rejects.toThrow("object id");
    expect(readdirSync(parentDir)).toEqual([]);
  });
});
