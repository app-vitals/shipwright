/**
 * scripts/check-codex-package.ts
 * Assert the result of installing the Codex package with the real CLI.
 *
 * CI (the `codex-package` job) installs the plugin into an isolated CODEX_HOME,
 * saves `codex debug prompt-input`, and runs:
 *
 *   bun scripts/check-codex-package.ts <prompt-input-file> <installed-plugin-root>
 *
 * Codex leaves skills whose `agents/openai.yaml` sets
 * `allow_implicit_invocation: false` out of the model-visible list (they stay
 * installed and run on explicit `$shipwright:<name>`), so the list must hold
 * exactly the implicitly invocable skills, and the installed plugin must hold
 * every skill.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const SKILLS_DIR = join(root, "plugins/shipwright/codex/skills");

export interface CodexSkill {
  name: string;
  implicit: boolean;
}

export function listCodexSkills(skillsDir: string = SKILLS_DIR): CodexSkill[] {
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const yaml = join(skillsDir, e.name, "agents/openai.yaml");
      const implicit =
        !existsSync(yaml) ||
        !/^\s*allow_implicit_invocation:\s*false\s*$/m.test(
          readFileSync(yaml, "utf8"),
        );
      return { name: e.name, implicit };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Names rendered as `shipwright:<name>` in the prompt input. */
export function listedSkills(promptInput: string): string[] {
  const names = new Set<string>();
  for (const m of promptInput.matchAll(/shipwright:([a-z0-9][a-z0-9-]*)/g)) {
    names.add(m[1] as string);
  }
  return [...names].sort();
}

/** Problems with the rendered skill list; empty when it is right. */
export function checkPromptInput(
  promptInput: string,
  skills: readonly CodexSkill[],
): string[] {
  const problems: string[] = [];
  const listed = new Set(listedSkills(promptInput));
  for (const s of skills) {
    if (s.implicit && !listed.has(s.name)) {
      problems.push(`skill list is missing shipwright:${s.name}`);
    }
    if (!s.implicit && listed.has(s.name)) {
      problems.push(
        `shipwright:${s.name} is listed although implicit invocation is off`,
      );
    }
  }
  const known = new Set(skills.map((s) => s.name));
  for (const name of listed) {
    if (!known.has(name))
      problems.push(`unknown listed skill shipwright:${name}`);
  }
  if (promptInput.includes("source-command-")) {
    problems.push("skill list contains a source-command-* entry");
  }
  return problems;
}

/** Problems with the installed plugin root; empty when every skill is installed. */
export function checkInstalled(
  pluginRoot: string,
  skills: readonly CodexSkill[],
): string[] {
  const problems: string[] = [];
  for (const s of skills) {
    if (!existsSync(join(pluginRoot, "codex/skills", s.name, "SKILL.md"))) {
      problems.push(`installed plugin is missing skill ${s.name}`);
    }
  }
  return problems;
}

export function main(argv: readonly string[]): number {
  const [promptFile, pluginRoot] = argv;
  if (!promptFile || !pluginRoot) {
    console.error(
      "usage: check-codex-package.ts <prompt-input-file> <installed-plugin-root>",
    );
    return 2;
  }
  const skills = listCodexSkills();
  const problems = [
    ...checkPromptInput(readFileSync(promptFile, "utf8"), skills),
    ...checkInstalled(pluginRoot, skills),
  ];
  for (const p of problems) console.error(p);
  if (problems.length > 0) return 1;
  const implicit = skills.filter((s) => s.implicit).length;
  console.log(
    `codex package ok: ${skills.length} skills installed, ${implicit} listed, ${skills.length - implicit} explicit-only`,
  );
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
