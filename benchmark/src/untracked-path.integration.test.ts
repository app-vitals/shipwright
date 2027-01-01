/** The refusal of a write into a repository, with real git and real folders. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trackedContentProblem, trackedPathProblem } from "./untracked-path.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "benchmark-path-")));
const repo = join(scratch, "repo");
const outside = join(scratch, "outside");

beforeAll(() => {
  mkdirSync(repo);
  mkdirSync(outside);
  const init = Bun.spawnSync(["git", "init", "--quiet", "--template=", repo]);
  expect(init.exitCode).toBe(0);
  writeFileSync(
    join(repo, ".gitignore"),
    "ignored/\nstar/*\nonly-json/*.json\n",
  );
  mkdirSync(join(repo, "src"));
  symlinkSync(join(repo, "src"), join(outside, "into-repo"));
  symlinkSync(join(repo, "not-yet"), join(outside, "dangling"));
  symlinkSync(outside, join(repo, "ignored-link"));
  mkdirSync(join(repo, "ignored"));
  symlinkSync(join(repo, "src"), join(repo, "ignored", "back"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("trackedPathProblem", () => {
  for (const [name, path] of [
    ["a folder outside any repository", () => join(outside, "a/b")],
    [
      "an ignored folder that does not exist yet",
      () => join(repo, "ignored/x"),
    ],
    ["a folder below a star pattern", () => join(repo, "star/x")],
    [
      "a link in the repository that leads out",
      () => join(repo, "ignored-link"),
    ],
  ] as const)
    test(`allows ${name}`, async () => {
      expect(await trackedPathProblem(path())).toBeNull();
    });

  for (const [name, path] of [
    ["the repository itself", () => repo],
    ["a folder git does not ignore", () => join(repo, "src")],
    ["a folder that does not exist yet", () => join(repo, "a/b/c")],
    [
      "a folder where only some files are ignored",
      () => join(repo, "only-json"),
    ],
    ["a link that leads into the repository", () => join(outside, "into-repo")],
    ["a new folder below such a link", () => join(outside, "into-repo/new")],
    ["a link to a folder not yet there", () => join(outside, "dangling/x")],
    ["a link inside an ignored folder", () => join(repo, "ignored/back")],
    ["the repository's own git folder", () => join(repo, ".git/results")],
  ] as const)
    test(`refuses ${name}`, async () => {
      expect(await trackedPathProblem(path())).toContain("git does not ignore");
    });

  test("refuses when git cannot say", async () => {
    const problem = await trackedPathProblem(
      join(repo, "ignored/x"),
      async () => ({ exitCode: 128, stdout: new Uint8Array(), stderr: "no" }),
    );
    expect(problem).toContain("could not ask git");
  });
});

describe("trackedContentProblem", () => {
  test("allows an ignored folder that holds no tracked file", async () => {
    expect(await trackedContentProblem(join(repo, "ignored/x"))).toBeNull();
  });

  test("refuses when git cannot say", async () => {
    const problem = await trackedContentProblem(
      join(repo, "ignored/x"),
      async () => ({ exitCode: 128, stdout: new Uint8Array(), stderr: "no" }),
    );
    expect(problem).toContain("could not ask git");
  });
});
