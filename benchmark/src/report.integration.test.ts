/**
 * benchmark:report end to end: real git and files, over scores of the fixture
 * set.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { reportCommand } from "./report.ts";
import type { Scores } from "./scoring.ts";
import { tempDir, writeFiles } from "./test-plugin.ts";
import { HIDDEN, RUN_ID, scoresOf } from "./test-scores.ts";

const scratch = realpathSync(tempDir());
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const scores = await scoresOf();
let count = 0;
let resultsDir: string;
beforeEach(() => {
  resultsDir = join(scratch, `results-${count++}`);
});

function writeScores(dir: string, value: Scores | string = scores) {
  mkdirSync(join(dir, RUN_ID), { recursive: true });
  writeFileSync(
    join(dir, RUN_ID, "scores.json"),
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

async function report(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await reportCommand(args, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const run = (...extra: string[]) =>
  report(RUN_ID, "--results-dir", resultsDir, ...extra);

/** Every file below `dir`, with its content. */
const tree = (dir: string) =>
  (readdirSync(dir, { recursive: true, withFileTypes: true }) ?? [])
    .filter((e) => !`${e.parentPath}/`.includes("/.git/") && !e.isDirectory())
    .map((e) => {
      const path = join(e.parentPath, e.name);
      return `${path} ${e.isFile() ? readFileSync(path, "utf8") : "link"}`;
    })
    .sort();

const read = (dir: string, name: string) =>
  readFileSync(join(dir, name), "utf8");

describe("benchmark:report", () => {
  test("writes the public report in the run's folder by default", async () => {
    writeScores(resultsDir);
    const result = await run();
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const dir = join(resultsDir, RUN_ID);
    expect(readdirSync(dir).sort()).toEqual([
      "report.json",
      "report.md",
      "scores.json",
    ]);
    expect(JSON.parse(read(dir, "report.json")).form).toBe("public");
    expect(read(dir, "report.md")).not.toContain("zulu");
    expect(result.out).toContain(join(dir, "report.md"));
  });

  test("writes the private report, under its own names, when asked", async () => {
    writeScores(resultsDir);
    const out = join(scratch, `out-${count++}`, "deeper");
    const result = await run("--private", "--out-dir", out);
    expect(result.code).toBe(0);
    expect(readdirSync(out).sort()).toEqual([
      "report-private.json",
      "report-private.md",
    ]);
    expect(read(out, "report-private.md")).toStartWith(
      "private, not for publication\n",
    );
    // Writing again replaces it.
    expect((await run("--private", "--out-dir", out)).code).toBe(0);
    expect(readdirSync(out).length).toBe(2);
  });

  test("names the private option when no reviewer is publishable", async () => {
    writeScores(resultsDir, await scoresOf({ reviewers: [HIDDEN] }));
    const before = tree(resultsDir);
    const result = await run();
    expect(result.code).toBe(1);
    expect(result.err).toContain("--private");
    expect(tree(resultsDir)).toEqual(before);
  });

  for (const [name, value] of [
    ["no scores", undefined],
    ["scores that are not JSON", "{"],
    ["scores that do not meet the schema", "{}"],
  ] as const)
    test(`refuses ${name}, and says to score the run`, async () => {
      if (value !== undefined) writeScores(resultsDir, value);
      const result = await run("--private");
      expect(result.code).toBe(1);
      expect(result.err).toContain("task benchmark:score");
      expect(existsSync(join(resultsDir, RUN_ID, "report-private.md"))).toBe(
        false,
      );
    });

  test("exits 2 on wrong arguments", async () => {
    for (const args of [
      [],
      ["a", "b"],
      ["../x"],
      ["a", "--no-such"],
      ["a", "--out-dir", ""],
      ["a", "--results-dir", ""],
    ])
      expect((await report(...args)).code).toBe(2);
  });
});

describe("a path git would track", () => {
  const repository = (gitignore: string) => {
    const dir = join(scratch, `repository-${count++}`);
    mkdirSync(dir);
    const git = (...a: string[]) =>
      expect(
        Bun.spawnSync(["git", "-C", dir, ...a], {
          // Only what git needs: no credential of the caller's reaches it.
          env: {
            PATH: process.env.PATH ?? "",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
          },
        }).exitCode,
      ).toBe(0);
    git("init", "--quiet", "--template=");
    writeFiles(dir, { ".gitignore": gitignore });
    return { dir, git };
  };

  const refuses = async (repo: string, outDir: string) => {
    writeScores(resultsDir);
    const before = [tree(repo), tree(resultsDir)];
    for (const extra of [[], ["--private"]]) {
      const result = await run("--out-dir", outDir, ...extra);
      expect(result.code).toBe(1);
      expect(result.err).not.toBe("");
    }
    expect([tree(repo), tree(resultsDir)]).toEqual(before);
  };

  test("is refused for a folder git does not ignore", async () => {
    const { dir } = repository("");
    await refuses(dir, join(dir, "reports"));
    expect(existsSync(join(dir, "reports"))).toBeFalse();
  });

  test("is accepted for a folder git ignores", async () => {
    const { dir } = repository("reports/\n");
    writeScores(resultsDir);
    expect((await run("--out-dir", join(dir, "reports"))).code).toBe(0);
  });

  test("is refused when only one of the two files is ignored", async () => {
    for (const ignored of ["*.md\n", "*.json\n"]) {
      const { dir } = repository(ignored);
      await refuses(dir, join(dir, "reports"));
    }
  });

  for (const ext of ["md", "json"])
    test(`is refused for a tracked .${ext} in an ignored folder`, async () => {
      const { dir, git } = repository("reports/\n");
      for (const name of ["report", "report-private"]) {
        writeFiles(dir, { [`reports/${name}.${ext}`]: "kept\n" });
        git("add", "--force", `reports/${name}.${ext}`);
      }
      await refuses(dir, join(dir, "reports"));
    });

  test("is refused for a folder that leads into the repository", async () => {
    const { dir } = repository("");
    const link = join(scratch, `link-${count++}`);
    symlinkSync(dir, link);
    await refuses(dir, link);
  });

  // A link at a target is replaced, not followed, so its own place counts.
  for (const [name, to] of [
    ["into the repository", "inside"],
    ["out of the repository", "outside"],
  ] as const)
    test(`is refused for a target that is a link ${name}`, async () => {
      const { dir } = repository("");
      const out = join(scratch, `out-${count++}`);
      mkdirSync(out);
      const from = to === "inside" ? out : join(dir, "src");
      const target = to === "inside" ? join(dir, "kept.md") : `${out}.kept`;
      mkdirSync(from, { recursive: true });
      writeFileSync(target, "kept\n");
      for (const name of ["report.md", "report-private.md"])
        symlinkSync(target, join(from, name));
      await refuses(dir, from);
      expect(readFileSync(target, "utf8")).toBe("kept\n");
    });

  test("does not write through a hard link to a tracked file", async () => {
    const { dir } = repository("");
    const out = join(scratch, `out-${count++}`);
    mkdirSync(out);
    writeFileSync(join(dir, "kept.md"), "kept\n");
    linkSync(join(dir, "kept.md"), join(out, "report.md"));
    writeScores(resultsDir);
    expect((await run("--out-dir", out)).code).toBe(0);
    expect(read(dir, "kept.md")).toBe("kept\n");
  });
});
