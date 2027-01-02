import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pinnedCommitLookup } from "./pinned-actions.ts";

const sha = (seed: string) => createHash("sha1").update(seed).digest("hex");
const workflow = (oid: string) =>
  `jobs:\n  x:\n    steps:\n      - uses: acme/setup@${oid}\n`;
const action = (oid: string) =>
  `runs:\n  using: composite\n  steps:\n    - uses: acme/setup@${oid}\n`;

let dir: string;
let repo: string;

function put(path: string, text: string) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "leak-pins-"));
  repo = join(dir, "repo");
  mkdirSync(repo);
  spawnSync("git", ["-C", repo, "init", "-q"]);
  put(".github/workflows/ci.yml", workflow(sha("yml")));
  put(".github/workflows/cd.yaml", workflow(sha("yaml")));
  put(".github/workflows/broken.yml", "jobs: [");
  put("action.yml", action(sha("root")));
  put("tools/setup/action.yaml", action(sha("nested")));
  put("docs/example.yml", workflow(sha("docs")));
  put(".gitignore", "vendor/\n");
  put("vendor/dep/action.yml", action(sha("ignored")));
  writeFileSync(join(dir, "outside.yml"), workflow(sha("linked")));
  symlinkSync(
    join(dir, "outside.yml"),
    join(repo, ".github/workflows/link.yml"),
  );
  mkdirSync(join(repo, ".github/workflows/folder.yml"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("pinnedCommitLookup", () => {
  it("finds pins of workflow and composite action files, in either case", () => {
    const has = pinnedCommitLookup([join(dir, "missing"), repo]);
    for (const seed of ["yml", "yaml", "root", "nested"])
      expect(has(sha(seed))).toBe(true);
    expect(has(sha("yml").toUpperCase())).toBe(true);
  });

  it("reads no other, ignored or linked file", () => {
    const has = pinnedCommitLookup([repo]);
    for (const seed of ["docs", "ignored", "linked", "none"])
      expect(has(sha(seed))).toBe(false);
  });

  it("is false without a repo or without git", () => {
    expect(pinnedCommitLookup([])(sha("yml"))).toBe(false);
    const path = process.env.PATH;
    process.env.PATH = join(dir, "missing");
    try {
      expect(pinnedCommitLookup([repo])(sha("yml"))).toBe(false);
    } finally {
      process.env.PATH = path;
    }
  });
});
