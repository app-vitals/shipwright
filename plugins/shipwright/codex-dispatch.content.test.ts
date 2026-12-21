/**
 * Content guard for the native Codex dispatch wording: every fragment exists in
 * both renderings, the Codex renderings carry no Claude dispatch vocabulary,
 * and every plugin agent is also a Codex skill that the dispatch text can name.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PLUGIN = import.meta.dir;
const ROOT = join(PLUGIN, "../..");
const FRAGMENTS = join(ROOT, "plugin-src/fragments");
const fragmentNames = (target: string) =>
  readdirSync(join(FRAGMENTS, target))
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.slice(0, -3))
    .sort();
const read = (path: string) => readFileSync(path, "utf8");

const DISPATCH_FRAGMENTS = [
  "agent-tool",
  "foreground-flag",
  "run-in-background",
  "subagent-type",
];
const AGENTS = readdirSync(join(PLUGIN, "agents"))
  .filter((f) => f.endsWith(".md") && !f.endsWith(".test.ts"))
  .map((f) => f.slice(0, -3))
  .sort();

describe("dispatch fragments", () => {
  it("every fragment has both a claude and a codex version", () => {
    expect(fragmentNames("codex")).toEqual(fragmentNames("claude"));
  });

  it("each plugin agent has a named fragment in both renderings", () => {
    for (const agent of AGENTS) {
      expect(read(join(FRAGMENTS, "claude", `agent-${agent}.md`))).toBe(
        `shipwright:${agent}`,
      );
      expect(read(join(FRAGMENTS, "codex", `agent-${agent}.md`))).toBe(agent);
    }
  });

  it("codex dispatch fragments avoid the Claude Agent-tool vocabulary", () => {
    for (const name of DISPATCH_FRAGMENTS) {
      const text = read(join(FRAGMENTS, "codex", `${name}.md`));
      expect(text).not.toMatch(
        /Agent tool|subagent_type|run_in_background|Claude/,
      );
    }
  });

  it("claude dispatch fragments keep the Agent-tool wording", () => {
    expect(read(join(FRAGMENTS, "claude", "agent-tool.md"))).toBe("Agent tool");
    expect(read(join(FRAGMENTS, "claude", "subagent-type.md"))).toBe(
      "subagent_type",
    );
    expect(read(join(FRAGMENTS, "claude", "foreground-flag.md"))).toBe(
      "run_in_background: false",
    );
  });
});

describe("agents as Codex skills", () => {
  it("found the six plugin agents", () => {
    expect(AGENTS).toHaveLength(6);
  });

  it.each(AGENTS)("%s is a Codex skill named for its directory", (agent) => {
    const file = join(PLUGIN, "codex/skills", agent, "SKILL.md");
    expect(existsSync(file)).toBe(true);
    const front = read(file).split("---")[1] ?? "";
    expect(front).toMatch(new RegExp(`^name: ${agent}$`, "m"));
    expect(front).toMatch(/^description: \S/m);
  });

  it("the Codex dispatch text names the skills to follow", () => {
    const devTask = read(join(PLUGIN, "codex/skills/dev-task/SKILL.md"));
    expect(devTask).toContain("`spec-compliance-reviewer`");
    expect(devTask).toContain("`docs-refresher`");
    expect(devTask).not.toContain("shipwright:");
    expect(read(join(PLUGIN, "skills/dev-task/SKILL.md"))).toContain(
      "`shipwright:spec-compliance-reviewer`",
    );
  });

  it("review names the code-reviewer one way per rendering", () => {
    const codex = read(join(PLUGIN, "codex/skills/review/SKILL.md"));
    expect(codex).toContain('// "code-reviewer"');
    expect(codex).toContain(":-code-reviewer}");
    expect(codex).not.toContain("shipwright:code-reviewer");
    const claude = read(join(PLUGIN, "skills/review/SKILL.md"));
    expect(claude).toContain('// "shipwright:code-reviewer"');
    expect(claude).toContain(":-shipwright:code-reviewer}");
  });
});
