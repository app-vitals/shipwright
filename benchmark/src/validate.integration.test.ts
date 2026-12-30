/** The set loader and `benchmark:validate` on real directories. */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSet, SETS_DIR } from "./set-loader.ts";
import { validateCommand } from "./validate.ts";

const scratch = mkdtempSync(join(tmpdir(), "benchmark-validate-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function run(args: string[], setsDir?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = validateCommand(args, {
    setsDir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function copyFixture(name: string) {
  const setsDir = join(scratch, name);
  cpSync(join(SETS_DIR, "fixture"), join(setsDir, "fixture"), {
    recursive: true,
  });
  return setsDir;
}

describe("benchmark validate", () => {
  test("passes the shipped fixture set and prints its counts", () => {
    const { code, out, err } = run(["fixture"]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toContain("by kind: defect 2, clean 2");
    expect(out).toContain("by split: open 4, holdout 0");
  });

  test("refuses a set after one byte of a case file changes", () => {
    const setsDir = copyFixture("changed");
    appendFileSync(join(setsDir, "fixture", "case-001.json"), " ");
    expect(loadSet("fixture", setsDir).ok).toBe(false);
    const { code, err } = run(["fixture"], setsDir);
    expect(code).toBe(1);
    expect(err).toContain("fixture/set.json: contentHash: ");
  });

  test("does not follow a symlinked case file", () => {
    const setsDir = copyFixture("linked");
    symlinkSync(
      join(setsDir, "fixture", "case-001.json"),
      join(setsDir, "fixture", "case-009.json"),
    );
    expect(run(["fixture"], setsDir).err).toContain(
      "fixture/case-009.json: (root): unexpected entry in the set directory",
    );
  });

  test.each(["../sets/fixture", "..", "/etc", "a/b", ""])(
    "rejects the set id %p",
    (id) => {
      const { code, err } = run([id]);
      expect(code).toBe(1);
      expect(err).toContain("set id");
    },
  );

  test("reads another directory named by --sets-dir", () => {
    const setsDir = copyFixture("flagged");
    appendFileSync(join(setsDir, "fixture", "case-001.json"), " ");
    const flag = ["--sets-dir", setsDir];
    for (const args of [
      ["fixture", ...flag],
      [...flag, "fixture"],
    ]) {
      const { code, err } = run(args);
      expect(code).toBe(1);
      expect(err).toContain("fixture/set.json: contentHash: ");
    }
  });

  test("refuses --sets-dir without a directory, and unknown options", () => {
    expect(run(["fixture", "--sets-dir"]).code).toBe(2);
    expect(run(["fixture", "--sets-dir="]).code).toBe(2);
    expect(run(["fixture", "--nope"]).code).toBe(2);
  });

  test("reports an unknown set and a missing argument", () => {
    expect(run(["nope"]).err).toContain("no such set");
    expect(run([]).code).toBe(2);
    expect(run(["fixture", "extra"]).code).toBe(2);
  });
});
