import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitObjectLookup } from "./git-objects.ts";

let dir: string;
let repo: string;
let sha256: string;

function git(cwd: string, args: string[], input?: string): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { input, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args[0]} failed`);
  return r.stdout.trim();
}
const blob = (cwd: string) => git(cwd, ["hash-object", "-w", "--stdin"], "x\n");

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "leak-git-"));
  repo = join(dir, "repo");
  sha256 = join(dir, "sha256");
  mkdirSync(repo);
  mkdirSync(sha256);
  git(repo, ["init", "-q"]);
  git(sha256, ["init", "-q", "--object-format=sha256"]);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("gitObjectLookup", () => {
  it("finds an object of any of the repos, in either letter case", () => {
    const oid = blob(repo);
    const has = gitObjectLookup([join(dir, "missing"), repo]);
    expect(has(oid)).toBe(true);
    expect(has(oid.toUpperCase())).toBe(true);
    expect(has("0".repeat(39) + "1")).toBe(false);
  });

  it("does not take a short name of a SHA-256 object for an object", () => {
    const oid = blob(sha256);
    expect(gitObjectLookup([sha256])(oid.slice(0, 40))).toBe(false);
  });

  it("is false without a repo, and for anything but 40 hex characters", () => {
    expect(gitObjectLookup([])(blob(repo))).toBe(false);
    expect(gitObjectLookup([join(dir, "missing")])(blob(repo))).toBe(false);
    expect(gitObjectLookup([repo])("HEAD")).toBe(false);
  });

  it("is false when git cannot be run", () => {
    const oid = blob(repo);
    const path = process.env.PATH;
    process.env.PATH = join(dir, "missing");
    try {
      expect(gitObjectLookup([repo])(oid)).toBe(false);
    } finally {
      process.env.PATH = path;
    }
  });
});
