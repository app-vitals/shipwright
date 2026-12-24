import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PLUGIN = join(import.meta.dir, "../..");
const codex = readFileSync(
  join(PLUGIN, "codex/skills/dev-command/SKILL.md"),
  "utf-8",
);
const claude = readFileSync(join(import.meta.dir, "SKILL.md"), "utf-8");

describe("dev-command — Codex rendering", () => {
  it("tells the model to run description commands in the $ form", () => {
    expect(codex).toContain("`$plugin:name args`");
    expect(codex).toContain("`$shipwright:error-scan --repo org/repo`");
    expect(codex).toMatch(/arguments unchanged/);
  });

  it("keeps the $ form instruction out of the Claude rendering", () => {
    expect(claude).not.toContain("$plugin:name");
    expect(claude).not.toContain("$shipwright:error-scan");
  });
});
