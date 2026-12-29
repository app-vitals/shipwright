/**
 * Exit codes of the two Semgrep CI scripts against real files and a real git
 * repository: CI fails or passes the `secret-scan` job on these.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as checkIgnores } from "./check-nosemgrep.ts";
import { main as gate } from "./semgrep-gate.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "semgrep-cli-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, content: string) => {
  writeFileSync(join(dir, name), content);
  return join(dir, name);
};
const git = (...args: string[]) =>
  Bun.spawnSync(["git", ...args], { cwd: dir });

describe("check-nosemgrep main", () => {
  beforeEach(() => {
    git("init", "--quiet");
  });

  it("passes a named ignore with a reason", () => {
    write("a.py", "x = 1  # nosemgrep: rule-a -- constant input\n");
    git("add", "-A");
    expect(checkIgnores(dir)).toBe(0);
  });

  it("fails a bare ignore in a tracked file", () => {
    write("a.py", "x = 1  # nosemgrep\n");
    git("add", "-A");
    expect(checkIgnores(dir)).toBe(1);
  });

  it("errors outside a git repository", () => {
    rmSync(join(dir, ".git"), { recursive: true });
    expect(checkIgnores(dir)).toBe(2);
  });
});

describe("semgrep-gate main", () => {
  const report = (severity: string) =>
    write(
      "report.json",
      JSON.stringify({
        results: [
          {
            check_id: "r",
            path: "a.py",
            start: { line: 1 },
            extra: { severity },
          },
        ],
      }),
    );

  it("exits 1 on a high-severity finding and 0 otherwise", () => {
    expect(gate(report("ERROR"))).toBe(1);
    expect(gate(report("WARNING"))).toBe(0);
  });

  it("exits 2 when the report was never written", () => {
    expect(gate(join(dir, "missing.json"))).toBe(2);
    expect(gate(undefined)).toBe(2);
  });
});
