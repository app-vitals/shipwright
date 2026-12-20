import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");

/** Every former slash command; each is now a skill with the same name. */
const FORMER_COMMANDS = [
  "brainstorm",
  "dev-command",
  "dev-task",
  "hitl",
  "learn",
  "learn-dream",
  "merge",
  "patch",
  "plan-session",
  "plan-sesh",
  "prd",
  "refresh-plan",
  "research",
  "research-docs",
  "review",
  "unblock",
];

describe("commands directory removed (commands-to-skills conversion)", () => {
  it("has no plugins/shipwright/commands or plugin-src/shipwright/commands directory", () => {
    expect(existsSync(join(ROOT, "plugins", "shipwright", "commands"))).toBe(false);
    expect(existsSync(join(ROOT, "plugin-src", "shipwright", "commands"))).toBe(false);
  });

  it.each(FORMER_COMMANDS)("former command %s resolves to a skill in source and output", (name) => {
    expect(existsSync(join(ROOT, "plugin-src", "shipwright", "skills", name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(ROOT, "plugins", "shipwright", "skills", name, "SKILL.md"))).toBe(true);
  });
});
