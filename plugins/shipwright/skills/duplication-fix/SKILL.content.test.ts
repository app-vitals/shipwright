/**
 * duplication-fix content tests — PLU-4.4 origin provenance (updated by PCR-3.2: cron-run origin).
 * Content-assertion only: local file reads.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("PLU-4.4 origin provenance", () => {
  it("files tasks with originKind cron and the patrol cron id as originRef", () => {
    const text = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
    expect(text).toContain('"originKind": "cron"');
    expect(text).toContain('"originRef": "duplication-patrol"');
  });

  it("still writes source unchanged", () => {
    const text = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
    expect(text).toContain('"source": "duplication-fix"');
  });
});

describe("SKILL.md — task branch is derived from the task id", () => {
  it("uses fix/{task-id-lowercased} so branches never repeat across repos or weeks", () => {
    const text = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
    expect(text).toContain('"branch": "fix/{task-id-lowercased}"');
  });

  it("no longer uses the colliding description-based branch template", () => {
    const text = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
    expect(text).not.toContain(
      "feat/duplication-{fingerprint-or-slug}-{short-description}",
    );
  });
});

describe("duplication-fix — queued tasks carry priority low", () => {
  const skill = readFileSync(join(import.meta.dir, "SKILL.md"), "utf8");
  it("sets priority low in the task template", () => {
    expect(skill).toContain('"priority": "low"');
  });
});
