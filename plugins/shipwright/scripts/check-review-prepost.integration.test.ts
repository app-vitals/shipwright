import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Runs the check-review-prepost.ts CLI the way /review Step 10.6 does: reads
 * reviewer responses from <workspaceRoot>/state/reviews/ for `type@model`
 * entries, prints {valid, error?} and exits 1 when invalid.
 */

const SCRIPT = join(import.meta.dir, "check-review-prepost.ts");
const RESPONSE_FILE = "pr_12_reviewer_shipwright_code-reviewer.json";

let root: string;
let reviews: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "prepost-cli-"));
  reviews = join(root, "state", "reviews");
  mkdirSync(reviews, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(input: object): {
  exitCode: number;
  result: { valid: boolean; error?: string };
} {
  const r = Bun.spawnSync(["bun", "run", SCRIPT, JSON.stringify(input)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: r.exitCode,
    result: JSON.parse(r.stdout.toString().trim()),
  };
}

describe("check-review-prepost CLI", () => {
  const input = () => ({
    reviewers: ["shipwright:code-reviewer@opus"],
    workspaceRoot: root,
    pr: 12,
    body: "Verdict: APPROVE",
  });

  it("passes when the saved response exists for a type@model reviewer, fails once it is removed", () => {
    const file = join(reviews, RESPONSE_FILE);
    writeFileSync(file, JSON.stringify({ findings: [] }));

    const ok = run(input());
    expect(ok.result).toEqual({ valid: true });
    expect(ok.exitCode).toBe(0);

    rmSync(file);

    const missing = run(input());
    expect(missing.result.valid).toBe(false);
    expect(missing.result.error).toContain("shipwright:code-reviewer");
    expect(missing.result.error).not.toContain("@opus");
    expect(missing.exitCode).toBe(1);
  });

  it("rejects input missing workspaceRoot with exit 1", () => {
    const { workspaceRoot: _omit, ...rest } = input();
    const bad = run(rest);
    expect(bad.result.valid).toBe(false);
    expect(bad.result.error).toContain("workspaceRoot");
    expect(bad.exitCode).toBe(1);
  });
});
