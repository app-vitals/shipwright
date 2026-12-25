/**
 * duplication-scan content tests — DRU-1.1
 *
 * Verifies Step 1 ("Load the Suppressions (Accepted Duplication Debt)") cites the
 * shared decisions-registry pattern reference doc
 * (references/decisions-registry.md), the generic description of the schema
 * the duplication suppressions and test-readiness-decisions.md both follow.
 *
 * Content-assertion only: existsSync/readFileSync, no I/O beyond local file
 * reads.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILL_MD_PATH = join(import.meta.dir, "SKILL.md");

function readSkill(): string {
  return readFileSync(SKILL_MD_PATH, "utf8");
}

describe("duplication-scan — SKILL.md exists", () => {
  it("file exists", () => {
    expect(existsSync(SKILL_MD_PATH)).toBe(true);
  });
});

describe("duplication-scan — cites the shared decisions-registry reference doc", () => {
  it("Step 1 cites references/decisions-registry.md", () => {
    expect(readSkill()).toContain("references/decisions-registry.md");
  });
});

describe("duplication-scan — shipwright label on docs PR", () => {
  it("upserts the label before gh pr create and passes --label shipwright", () => {
    const content = readFileSync(join(import.meta.dir, "SKILL.md"), "utf-8");
    const labelIdx = content.indexOf("gh label create shipwright");
    const prIdx = content.indexOf("gh pr create");
    expect(labelIdx).toBeGreaterThan(-1);
    expect(prIdx).toBeGreaterThan(labelIdx);
    expect(content).toContain("--force");
    expect(content).toContain("4F8EF7");
    expect(content).toContain("Opened by a Shipwright agent");
    expect(content).toContain("--label shipwright");
  });

  it("labels the PR with the literal cron:duplication-patrol cron label, upserted with --force before gh pr create", () => {
    const c = readFileSync(join(import.meta.dir, "SKILL.md"), "utf-8");
    expect(c).toContain("gh label create cron:duplication-patrol");
    expect(c).toContain("8B5CF6");
    expect(c).toContain("--label cron:duplication-patrol");
    expect(c).not.toContain("cron:<id>");
    expect(c.indexOf("gh label create cron:duplication-patrol")).toBeLessThan(
      c.indexOf("gh pr create"),
    );
  });
});
