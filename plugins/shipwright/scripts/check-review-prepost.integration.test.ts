import { describe, expect, it } from "bun:test";
import { join } from "node:path";

/**
 * Runs the check-review-prepost.ts CLI the way /review Step 10.6 does: takes
 * `reviewers` and `body` as a JSON arg, prints {valid, error?} and exits 1
 * when invalid. It reads no files.
 */

const SCRIPT = join(import.meta.dir, "check-review-prepost.ts");
const A = "shipwright:code-reviewer";
const B = "security:reviewer";
const ROSTER = `Reviewers:\n- ${A} (sonnet, no findings)\n- ${B} (opus, 1 finding)`;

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
  const input = (body: string) => ({
    reviewers: [`${A}@opus`, B],
    body,
  });

  it("passes on a full roster, fails with exit 1 once a line is missing", () => {
    const ok = run(input(`Verdict: COMMENT\n\n${ROSTER}`));
    expect(ok.result).toEqual({ valid: true });
    expect(ok.exitCode).toBe(0);

    const missing = run(
      input(`Verdict: COMMENT\n\nReviewers:\n- ${B} (opus, 1 finding)`),
    );
    expect(missing.result.valid).toBe(false);
    expect(missing.result.error).toContain(A);
    expect(missing.result.error).not.toContain("@opus");
    expect(missing.exitCode).toBe(1);
  });

  it("ignores the extra workspaceRoot and pr keys an older skill text sends", () => {
    const ok = run({
      ...input(`Verdict: COMMENT\n\n${ROSTER}`),
      workspaceRoot: "/nonexistent-workspace",
      pr: 12,
    });
    expect(ok.result).toEqual({ valid: true });
    expect(ok.exitCode).toBe(0);
  });

  it("rejects input missing reviewers with exit 1", () => {
    const bad = run({ body: "Verdict: APPROVE" });
    expect(bad.result.valid).toBe(false);
    expect(bad.result.error).toContain("reviewers");
    expect(bad.exitCode).toBe(1);
  });
});
