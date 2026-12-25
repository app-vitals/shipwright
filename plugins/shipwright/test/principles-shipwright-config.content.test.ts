/**
 * Each principles / decisions consumer reads the `.shipwright/` YAML location
 * first, treats the `.claude/shipwright` markdown as a deprecated fallback, and
 * `--init` writes under `.shipwright/`.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

const principlesConsumers = [
  "skills/entropy-scan/SKILL.md",
  "skills/entropy-fix/SKILL.md",
  "skills/plan-session/SKILL.md",
  "skills/dev-task/SKILL.md",
  "agents/code-reviewer.md",
  "references/review/step7-dispatch.md",
];

describe("principles consumers read .shipwright/principles.yml first", () => {
  for (const rel of principlesConsumers) {
    it(`${rel} names the new path`, () => {
      expect(read(rel)).toContain(".shipwright/principles.yml");
    });
  }
  for (const rel of principlesConsumers.filter(
    (r) => !r.includes("step7") && !r.includes("dev-task"),
  )) {
    it(`${rel} keeps the legacy markdown as a fallback`, () => {
      expect(read(rel)).toContain("principles.md");
    });
  }
});

describe("--init writes under .shipwright/", () => {
  it("entropy-scan --init", () => {
    const c = read("skills/entropy-scan/SKILL.md");
    expect(c).toContain("Created `.shipwright/principles.yml`");
    expect(c).not.toContain("Created `.claude");
  });
  it("security-scan --init", () => {
    const c = read("skills/security-scan/SKILL.md");
    expect(c).toContain("Created `.shipwright/security-principles.yml`");
    expect(c).not.toContain("Created `.claude");
  });
});

describe("decisions consumers", () => {
  for (const rel of [
    "skills/test-inventory/SKILL.md",
    "skills/test-fix/SKILL.md",
  ]) {
    it(`${rel} resolves .shipwright/test-readiness-decisions.yml first`, () => {
      const c = read(rel);
      expect(c).toContain(".shipwright/test-readiness-decisions.yml");
      expect(c).toContain("test-readiness-decisions.md");
    });
  }
});

describe("principles-pattern.md documents precedence and merge by id", () => {
  const c = read("references/principles-pattern.md");
  it("states new, legacy, default precedence", () => {
    expect(c).toContain("### Resolution");
    expect(c.indexOf(".shipwright/<name>.yml")).toBeLessThan(
      c.indexOf("(legacy, deprecated)"),
    );
  });
  it("documents disabling by id with a reason", () => {
    expect(c).toContain("disabled: <reason>");
  });
});
