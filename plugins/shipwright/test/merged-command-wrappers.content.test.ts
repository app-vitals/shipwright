import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

// plugins/shipwright/test/ -> plugins/shipwright/
const pluginRoot = resolve(import.meta.dir, "..");

// Thin command wrappers folded into their same-named skills (codex-port-7.1).
const MERGED = [
  "agent-readiness",
  "duplication-fix",
  "duplication-scan",
  "entropy-fix",
  "entropy-scan",
  "environments-fix",
  "environments-scan",
  "error-fix",
  "error-resolve",
  "error-scan",
  "leak-scan",
  "test-debt",
  "test-design",
  "test-fix",
  "test-inventory",
  "test-migration",
  "test-roadmap",
  // Remaining small commands converted to skills (codex-port-7.2).
  "brainstorm",
  "dev-command",
  "learn",
  "learn-dream",
  "plan-sesh",
  "refresh-plan",
  "research",
  // Pipeline commands converted to skills (codex-port-7.3).
  "dev-task",
  "patch",
  "review",
  "merge",
];

describe("merged command wrappers resolve to skills", () => {
  for (const name of MERGED) {
    it(`${name} resolves to skills/${name}/SKILL.md and commands/${name}.md is gone`, () => {
      expect(existsSync(join(pluginRoot, "skills", name, "SKILL.md"))).toBe(true);
      expect(existsSync(join(pluginRoot, "commands", `${name}.md`))).toBe(false);
    });
  }
});
