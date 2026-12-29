import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnGit } from "./git-command.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "benchmark-git-command-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("spawnGit gives the child only the environment it was passed", async () => {
  const env = { PATH: process.env.PATH ?? "", MARKER: "1" };
  // Without more variables in the parent, a leak would go unseen.
  expect(Object.keys(process.env).length).toBeGreaterThan(2);

  const { exitCode, stdout } = await spawnGit({
    argv: ["env", "-0"],
    cwd: dir,
    env,
  });

  expect(exitCode).toBe(0);
  // Names only, so that a failure does not print the host's values.
  const names = new TextDecoder()
    .decode(stdout)
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.split("=")[0]);
  expect(names.sort()).toEqual(["MARKER", "PATH"]);
});
