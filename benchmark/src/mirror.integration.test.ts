/**
 * benchmark:mirror with real git against the fixture repository: the mirrors
 * alone are enough to prepare every case, and what the command refuses.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareCheckout } from "./checkout.ts";
import { buildFixture, FIXTURE_REPO_URL } from "./fixture.ts";
import { mirrorCommand, mirrorName, OVERRIDES_FILE } from "./mirror.ts";
import { loadSet } from "./set-loader.ts";

const scratch = mkdtempSync(join(tmpdir(), "benchmark-mirror-"));
const repo = join(scratch, "repo");
const setsDir = join(scratch, "sets");
const mirrorsDir = join(scratch, "mirrors");
const source = JSON.stringify({ [FIXTURE_REPO_URL]: repo });

async function mirror(args: string[], overrides: string | undefined = source) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await mirrorCommand(args, {
    overrides,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out, err };
}

const base = ["fixture", "--sets-dir", setsDir, "--mirrors-dir", mirrorsDir];
const readMap = () => readFileSync(join(mirrorsDir, OVERRIDES_FILE), "utf8");

beforeAll(() => buildFixture(repo, join(setsDir, "fixture")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("benchmark:mirror", () => {
  test("writes one mirror per repository and the map to it", async () => {
    const { code, out, err } = await mirror(base);
    expect(err).toEqual([]);
    expect(code).toBe(0);
    const dir = join(mirrorsDir, mirrorName(FIXTURE_REPO_URL));
    expect(JSON.parse(readMap())).toEqual({ [FIXTURE_REPO_URL]: dir });
    expect(existsSync(join(dir, "HEAD"))).toBe(true);
    expect(out.at(-1)).toBe(
      `export SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES="$(cat '${join(mirrorsDir, OVERRIDES_FILE)}')"`,
    );
  });

  test("prepares every case from the mirrors once the source is gone", async () => {
    await mirror(base);
    const gone = JSON.stringify({ [FIXTURE_REPO_URL]: join(scratch, "gone") });
    const loaded = loadSet("fixture", setsDir);
    if (!loaded.ok) throw new Error("the fixture set did not load");
    expect(loaded.cases.length).toBe(4);
    for (const testCase of loaded.cases) {
      await expect(
        prepareCheckout(testCase, { parentDir: scratch, overrides: gone }),
      ).rejects.toThrow();
      const prepared = await prepareCheckout(testCase, {
        parentDir: scratch,
        overrides: readMap(),
      });
      const direct = await prepareCheckout(testCase, {
        parentDir: scratch,
        overrides: source,
      });
      expect(prepared.inputs).toEqual(direct.inputs);
      prepared.remove();
      direct.remove();
    }
  });

  test("can be run again over its own mirrors", async () => {
    await mirror(base);
    const before = readMap();
    const { code } = await mirror(base);
    expect(code).toBe(0);
    expect(readMap()).toBe(before);
  });

  test("exits 1 when a repository cannot be fetched", async () => {
    const { code, err } = await mirror(
      [...base.slice(0, 3), "--mirrors-dir", join(scratch, "unreachable")],
      JSON.stringify({ [FIXTURE_REPO_URL]: join(scratch, "gone") }),
    );
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("git fetch failed");
    expect(existsSync(join(scratch, "unreachable", OVERRIDES_FILE))).toBe(
      false,
    );
  });

  test("exits 1 for a set that does not load", async () => {
    const { code, err } = await mirror(["no-such", "--sets-dir", setsDir]);
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("no such set");
  });

  test("refuses a mirrors folder git would track", async () => {
    const tracked = join(import.meta.dir, "mirrors-probe");
    const { code, err } = await mirror([
      "fixture",
      "--sets-dir",
      setsDir,
      "--mirrors-dir",
      tracked,
    ]);
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("git does not ignore");
    expect(existsSync(tracked)).toBe(false);
  });

  test("exits 2 on wrong arguments", async () => {
    for (const args of [[], ["a", "b"], ["fixture", "--nope"]]) {
      const { code, err } = await mirror(args);
      expect(code).toBe(2);
      expect(err.join("\n")).toContain("usage: task benchmark:mirror");
    }
  });
});
