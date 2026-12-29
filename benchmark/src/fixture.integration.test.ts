/**
 * The fixture script rebuilds the committed fixture set byte for byte, and
 * everything the set points at exists in the repository it builds.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFixture, FIXTURE_REPO_URL } from "./fixture.ts";
import { type Case, generatedTitle, type Revision } from "./format.ts";
import { repoLocation } from "./repo-location.ts";
import { loadSet, SETS_DIR } from "./set-loader.ts";

const scratch = mkdtempSync(join(tmpdir(), "benchmark-fixture-"));
const repo = join(scratch, "repo");
const setDir = join(scratch, "set");
const committed = join(SETS_DIR, "fixture");

beforeAll(() => buildFixture(repo, setDir));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const read = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((f) => [f, readFileSync(join(dir, f), "utf8")]),
  );

const location = () =>
  repoLocation(FIXTURE_REPO_URL, JSON.stringify({ [FIXTURE_REPO_URL]: repo }));

function git(args: string[], index?: string, input?: string): string {
  const result = Bun.spawnSync(["git", "-C", location(), ...args], {
    env: { ...process.env, ...(index ? { GIT_INDEX_FILE: index } : {}) },
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
  });
  if (result.exitCode !== 0)
    throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

/** The tree a head or base describes, built in a throwaway index. */
function derive(rev: Revision, index: string): string {
  git(["read-tree", rev.commit], index);
  if (rev.pathsFrom) {
    for (const path of rev.pathsFrom.paths) {
      const entry = git(["ls-tree", rev.pathsFrom.commit, "--", path]);
      expect(entry).not.toBe("");
      git(["update-index", "--index-info"], index, entry);
    }
  }
  if (rev.patch) {
    expect(rev.patch.repo).toBe(FIXTURE_REPO_URL);
    const patch = git(["show", `${rev.patch.commit}:${rev.patch.path}`]);
    const reverse = rev.patch.direction === "reverse" ? ["--reverse"] : [];
    git(["apply", "--cached", ...reverse, "-"], index, patch);
  }
  return git(["write-tree"], index).trim();
}

function cases(): Case[] {
  const set = loadSet("fixture");
  if (!set.ok) throw new Error("the fixture set is invalid");
  return set.cases;
}

describe("fixture", () => {
  test("rebuilds the committed set byte for byte", () => {
    expect(read(setDir)).toEqual(read(committed));
  });

  test("ignores the caller's git settings and identity", () => {
    const config = join(scratch, "hostile.gitconfig");
    writeFileSync(
      config,
      "[core]\n autocrlf = true\n[init]\n defaultObjectFormat = sha256\n defaultBranch = trunk\n",
    );
    const other = join(scratch, "other");
    buildFixture(join(other, "repo"), join(other, "set"), {
      ...process.env,
      GIT_CONFIG_GLOBAL: config,
      GIT_AUTHOR_NAME: "Someone Else",
      GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z",
      GIT_DIR: "/nonexistent",
    });
    expect(read(join(other, "set"))).toEqual(read(committed));
  });

  test("refuses to build over an existing directory", () => {
    expect(() => buildFixture(repo, join(scratch, "again"))).toThrow(
      "not empty",
    );
  });

  test("covers every form of head and base", () => {
    const revisions = cases().flatMap((c) => [c.head, c.base]);
    expect(revisions.some((r) => r.pathsFrom)).toBe(true);
    const directions = revisions.map((r) => r.patch?.direction);
    expect(directions).toContain("forward");
    expect(directions).toContain("reverse");
  });

  test("points only at things that exist in the built repository", () => {
    for (const c of cases()) {
      expect(c.repo).toBe(FIXTURE_REPO_URL);
      const base = derive(c.base, join(scratch, `${c.id}-base`));
      const head = derive(c.head, join(scratch, `${c.id}-head`));
      const changed = git(["diff-tree", "-r", "--name-only", base, head])
        .split("\n")
        .filter(Boolean);
      expect(changed.length).toBeGreaterThan(0);
      expect(c.title).toBe(generatedTitle(changed));
      expect(c.headDate).toBe(
        git(["show", "-s", "--format=%cI", c.head.commit])
          .trim()
          .replace("+00:00", "Z"),
      );
      for (const label of c.labels ?? []) {
        expect(changed).toContain(label.file);
        const text = git(["show", `${head}:${label.file}`]);
        expect(label.lines.end).toBeLessThanOrEqual(
          text.trimEnd().split("\n").length,
        );
        git(["cat-file", "-e", `${label.evidence.fixCommit}^{commit}`]);
      }
    }
  });
});
