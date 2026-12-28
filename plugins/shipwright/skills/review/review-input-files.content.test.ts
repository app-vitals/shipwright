// Content tests: reviewers receive diff/files/CLAUDE.md as file paths, and the
// agent definitions carry the read-the-diff-file-first rule.

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

describe("review dispatch passes input file paths", () => {
  const spine = read("skills/review/SKILL.md");
  const multi = read("references/review/multi-reviewer.md");
  const contract = read("references/methodology-contracts/review.md");

  it("review.md dispatch names the three paths and the script", () => {
    for (const k of ["diffPath", "filesPath", "claudeMdPath"]) {
      expect(spine).toContain(k);
    }
    expect(spine).toContain("scripts/build-review-inputs.ts");
  });

  it("review.md passes workspaceRoot in the script payload (env var is never exported)", () => {
    expect(spine).toContain('--arg root "$WORKSPACE_ROOT"');
    expect(spine).toContain("workspaceRoot: $root");
  });

  it("review.md no longer instructs pasting the full diff", () => {
    expect(spine).not.toContain("the full `origin/$base` diff;");
    expect(spine).toContain("never paste the diff");
  });

  it("the verifier receives paths, not the pasted diff", () => {
    expect(multi).toContain("`diffPath`");
    expect(multi).not.toContain("passing the diff,");
  });

  it("the methodology contract documents the path inputs", () => {
    for (const k of ["diffPath", "filesPath", "claudeMdPath"]) {
      expect(contract).toContain(`**\`${k}\`**`);
    }
  });
});

describe("agent definitions read the diff file first", () => {
  for (const agent of ["code-reviewer", "finding-verifier"]) {
    it(`${agent} reads diffPath first and errors when missing`, () => {
      const body = read(`agents/${agent}.md`);
      expect(body).toContain("Read the diff file first");
      expect(body).toContain("diffPath");
      expect(body).toContain("diff file missing");
    });
  }
});
