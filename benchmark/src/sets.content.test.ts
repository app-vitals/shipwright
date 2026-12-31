/**
 * Only the made-up fixture set is committed. Imported research sets are private,
 * so the importer's default output directory must stay out of git.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { FIXTURE_REPO_URL } from "./fixture.ts";
import { LOCAL_SETS_DIR, SETS_DIR } from "./set-loader.ts";

const root = join(import.meta.dir, "../..");

function git(...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", root, ...args]);
  return { code: result.exitCode, out: result.stdout.toString() };
}

const tracked = git("ls-files", "-z", "--", "benchmark/sets")
  .out.split("\0")
  .filter(Boolean);
const read = (file: string) =>
  JSON.parse(readFileSync(join(root, file), "utf8"));

describe("committed sets", () => {
  test("are the fixture set only", () => {
    expect(tracked.length).toBeGreaterThan(0);
    expect(
      tracked.filter((file) => !file.startsWith("benchmark/sets/fixture/")),
    ).toEqual([]);
  });

  test("hold only made-up content", () => {
    const setFile = "benchmark/sets/fixture/set.json";
    expect(tracked).toContain(setFile);
    expect(read(setFile).sources).toEqual([
      { name: "parcel-shop", license: "MIT" },
    ]);

    const cases = tracked.filter((file) => file !== setFile);
    expect(cases.length).toBeGreaterThan(0);
    for (const file of cases) {
      const made = read(file);
      expect(made.repo).toBe(FIXTURE_REPO_URL);
      expect(made.origin.set).toBe("parcel-shop");
    }
  });
});

describe("the importer's default output directory", () => {
  test("is ignored by the root .gitignore", () => {
    const inside = join(LOCAL_SETS_DIR, "some-set/set.json");
    const { code, out } = git("check-ignore", "-v", "--no-index", inside);
    expect(code).toBe(0);
    expect(out).toStartWith(".gitignore:");
  });

  test("is outside the committed sets", () => {
    expect(relative(SETS_DIR, LOCAL_SETS_DIR)).toStartWith("..");
  });
});
