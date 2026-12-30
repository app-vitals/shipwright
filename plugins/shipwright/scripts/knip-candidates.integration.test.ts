/**
 * The real filesystem probes and command runner behind knip-candidates.ts. No
 * network: knip itself is covered with recorded output in the unit tests.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hasSourceFile, runCommand, scanRepo } from "./knip-candidates";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function repo(files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "knip-candidates-"));
  made.push(dir);
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), "{}\n");
  }
  return dir;
}

const run = { cwd: tmpdir(), env: { PATH: process.env.PATH }, timeoutMs: 5000 };

describe("hasSourceFile", () => {
  it.each(["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"])(
    "finds a nested .%s file",
    (ext) => {
      expect(hasSourceFile(repo([`src/deep/a.${ext}`]))).toBe(true);
    },
  );

  it("ignores node_modules and other files", () => {
    const dir = repo(["node_modules/x/index.js", "README.md", "a.json"]);
    expect(hasSourceFile(dir)).toBe(false);
  });
});

describe("scanRepo on a real directory", () => {
  it.each([
    ["no root package.json", ["web/package.json", "web/a.ts"]],
    ["no source file", ["package.json"]],
  ])("is not applicable with %s", (_label, files) => {
    expect(scanRepo(repo(files)).status).toBe("not_applicable");
  });
});

describe("knip-enabled-types.mjs", () => {
  it("prints the enabled types as one JSON line", () => {
    const reporter = join(import.meta.dir, "knip-enabled-types.mjs");
    const script = `(await import(${JSON.stringify(reporter)})).default({ report: { exports: false }, issues: {} })`;
    const r = runCommand([process.execPath, "-e", script], run);
    expect(r.stdout).toBe('{"report":{"exports":false}}\n');
  });
});

describe("runCommand", () => {
  it("returns the exit code and both streams", () => {
    const script = "echo out; echo err >&2; exit 3";
    expect(runCommand(["sh", "-c", script], run)).toEqual({
      exitCode: 3,
      stdout: "out\n",
      stderr: "err\n",
    });
  });

  it("gives the child only the env passed in", () => {
    const r = runCommand(["/usr/bin/env"], { ...run, env: { ONLY: "1" } });
    expect(r.stdout).toBe("ONLY=1\n");
  });

  it("throws on a timeout and on a missing command", () => {
    expect(() =>
      runCommand(["sleep", "5"], { ...run, timeoutMs: 50 }),
    ).toThrow();
    expect(() => runCommand(["no-such-command-here"], run)).toThrow();
  });
});
