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
  "parallel-dispatch",
  "run-in-background",
  "skill-tool",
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
      expect(read(join(FRAGMENTS, "codex", `agent-${agent}.md`))).toBe(
        `shipwright:${agent}`,
      );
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

  it("codex dispatch fragments name the real Codex tools and rules", () => {
    const tool = read(join(FRAGMENTS, "codex", "agent-tool.md"));
    expect(tool).toContain("`spawn_agent`");
    expect(tool).toContain("`$shipwright:<name>`");
    expect(tool).toContain("`general-purpose`");
    expect(tool).toContain("`model`");
    expect(tool).toContain("Model tiers section of AGENTS.md");
    expect(tool).toContain("this skill instructs you to spawn");
    expect(read(join(FRAGMENTS, "codex", "foreground-flag.md"))).toMatch(
      /`wait_agent`.*re-wait on a timeout until every agent is final.*final message/,
    );
    expect(read(join(FRAGMENTS, "codex", "parallel-dispatch.md"))).toContain(
      "`spawn_agent`",
    );
  });

  it("claude dispatch fragments keep the Agent-tool wording", () => {
    expect(read(join(FRAGMENTS, "claude", "agent-tool.md"))).toBe("Agent tool");
    expect(read(join(FRAGMENTS, "claude", "subagent-type.md"))).toBe(
      "subagent_type",
    );
    expect(read(join(FRAGMENTS, "claude", "foreground-flag.md"))).toBe(
      "`run_in_background: false`",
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
    expect(devTask).toContain("`shipwright:spec-compliance-reviewer`");
    expect(devTask).toContain("`shipwright:docs-refresher`");
    expect(devTask).toContain("`spawn_agent`");
    expect(devTask).toContain("`wait_agent`");
    expect(devTask).toContain("`model: task.model ?? 'sonnet'`");
    expect(read(join(PLUGIN, "skills/dev-task/SKILL.md"))).toContain(
      "`shipwright:spec-compliance-reviewer`",
    );
  });

  it("review names the code-reviewer one way per rendering", () => {
    const codex = read(join(PLUGIN, "codex/skills/review/SKILL.md"));
    expect(codex).toContain('// "shipwright:code-reviewer"');
    expect(codex).toContain(":-shipwright:code-reviewer}");
    const claude = read(join(PLUGIN, "skills/review/SKILL.md"));
    expect(claude).toContain('// "shipwright:code-reviewer"');
    expect(claude).toContain(":-shipwright:code-reviewer}");
  });
});

describe("Codex dispatching skills", () => {
  const FILES = [
    "codex/skills/review/SKILL.md",
    "codex/references/review/multi-reviewer.md",
    "codex/skills/dev-task/SKILL.md",
    "codex/skills/patch/SKILL.md",
    "codex/skills/prd/SKILL.md",
    "codex/skills/plan-session/SKILL.md",
  ];
  it.each(FILES)(
    "%s uses spawn_agent/wait_agent and no Claude wording",
    (f) => {
      const text = read(join(PLUGIN, f));
      expect(text).toContain("`spawn_agent`");
      expect(text).not.toMatch(
        /Agent tool|subagent_type|run_in_background|Agent call/,
      );
    },
  );
  it.each(FILES.filter((f) => !f.includes("multi-reviewer")))(
    "%s waits on the spawned agents and passes model",
    (f) => {
      const text = read(join(PLUGIN, f));
      expect(text).toContain("`wait_agent`");
      expect(text).toContain("model");
    },
  );
  it("review keeps the reviewer-failed skip-reason marker", () => {
    const text = read(join(PLUGIN, "codex/skills/review/SKILL.md"));
    expect(text).toContain("[skip-reason:review:reviewer-failed:");
  });
});

describe("Codex renderings of the five dispatching skills", () => {
  const SKILLS = ["plan-session", "review", "dev-task", "patch", "prd"];
  const markdownUnder = (dir: string): string[] =>
    existsSync(dir)
      ? readdirSync(dir, { recursive: true, withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith(".md"))
          .map((e) => join(e.parentPath, e.name))
      : [];
  const files = SKILLS.flatMap((s) => [
    ...markdownUnder(join(PLUGIN, "codex/skills", s)),
    ...markdownUnder(join(PLUGIN, "codex/references", s)),
    join(PLUGIN, "codex/references/methodology-contracts", `${s}.md`),
  ]).filter((f) => existsSync(f));

  it("covers every skill", () => {
    expect(files.length).toBeGreaterThanOrEqual(SKILLS.length);
  });

  it("every file that mentions spawn_agent also mentions wait_agent", () => {
    const spawners = files.filter((f) => read(f).includes("spawn_agent"));
    expect(spawners.length).toBeGreaterThan(0);
    for (const f of spawners) {
      const text = read(f);
      // multi-reviewer.md is the fan-out detail; its wait is in the same file.
      expect({ f, waits: text.includes("wait_agent") }).toEqual({
        f,
        waits: true,
      });
    }
  });

  it("none contains a Claude-only dispatch string or a stray double backtick", () => {
    for (const f of files) {
      const text = read(f);
      expect({
        f,
        hit: text.match(
          /Agent tool|subagent_type|run_in_background|Agent call|(?<!`)``(?!`)\w/,
        )?.[0],
      }).toEqual({ f, hit: undefined });
    }
  });
});
