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
  for (const rel of principlesConsumers.filter((r) => !r.includes("step7"))) {
    it(`${rel} keeps .claude/shipwright/principles.md as a deprecated fallback`, () => {
      const c = read(rel);
      expect(c).toContain(".claude/shipwright/principles.md");
      expect(c).toMatch(/deprecated `?\.claude\/shipwright\/principles\.md/);
    });
  }
  for (const rel of [
    "skills/entropy-scan/SKILL.md",
    "skills/entropy-fix/SKILL.md",
    "skills/plan-session/SKILL.md",
    "skills/dev-task/SKILL.md",
  ]) {
    it(`${rel} runs the loader CLI and prints its Deprecated: notice`, () => {
      const c = read(rel);
      expect(c).toContain(
        'scripts/principles.ts" --default "${CLAUDE_PLUGIN_ROOT}/references/principles.yml" --legacy-dir ".claude/shipwright" "$PWD"',
      );
      expect(c).toContain("Deprecated:");
    });
    it(`codex ${rel} passes the Codex default and legacy dir to the loader`, () => {
      expect(read(`codex/${rel}`)).toContain(
        'scripts/principles.ts" --default "../../../codex/references/principles.yml" --legacy-dir ".codex/shipwright" "$PWD"',
      );
    });
  }
});

describe("Codex loads its own default principles", () => {
  it("the Codex principles.yml carries no Claude-only wording", () => {
    expect(read("codex/references/principles.yml")).not.toContain("CLAUDE.md");
  });
});

describe("security-scan loads .shipwright/security-principles.yml", () => {
  const c = read("skills/security-scan/SKILL.md");
  it("runs the loader with the security name and prints notices", () => {
    expect(c).toContain("## Step 2.5: Load Security Principles");
    expect(c).toContain(
      'scripts/principles.ts" --name security-principles --default "${CLAUDE_PLUGIN_ROOT}/references/principles.yml" --legacy-dir ".claude/shipwright" "$PWD"',
    );
    expect(read("codex/skills/security-scan/SKILL.md")).toContain(
      '--name security-principles --default "../../../codex/references/principles.yml" --legacy-dir ".codex/shipwright" "$PWD"',
    );
    expect(c).toContain(".claude/shipwright/security-principles.md");
    expect(c).toContain("`Deprecated:` line");
  });
  it("disabled principles switch off the checks they drive", () => {
    expect(c).toContain("`hardcoded_secrets` skips Step 4 item 2");
    expect(c).toContain("`authn_authz_boundary` skips Step 4 item 1");
  });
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
      expect(c).toContain(".claude/shipwright/test-readiness-decisions.md");
      expect(c).toContain(
        'scripts/principles.ts" --decisions --legacy-dir ".claude/shipwright"',
      );
      expect(c).toContain("`decisions:` list");
      expect(read(`codex/${rel}`)).toContain(
        '--decisions --legacy-dir ".codex/shipwright"',
      );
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
  it("documents the loader CLI and the decisions YAML shape", () => {
    expect(c).toContain("#### Loader CLI");
    expect(c).toContain("#### Decisions YAML shape");
    expect(c).toContain("decisions:\n  - name:");
  });
  it("documents disabling by id with a reason", () => {
    expect(c).toContain("disabled: <reason>");
  });
});
