/**
 * scripts/codex-metadata.ts
 * Per-skill `agents/openai.yaml` for the generated Codex package.
 *
 * The plugin generator only emits markdown, so the Codex skill metadata is
 * derived here from each generated `codex/skills/<name>/SKILL.md` frontmatter.
 * `generate-plugin.ts` writes these files on `generate` and compares them on
 * `check`, so the drift gate covers them like the rest of the output.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const CODEX_SKILLS_DIR = "plugins/shipwright/codex/skills";

/**
 * Skills Codex must never pick from a prompt. These are the explicit-target
 * executors (they need a task id or `org/repo#number`), the scheduled patrol and
 * pipeline phases (they need `--repo`), the planning entry points that need a
 * session, and the agent-as-skill reviewers that are only ever dispatched by
 * name. Everything else stays implicitly invocable. Explicit `$name` invocation
 * works for all of them.
 */
export const EXPLICIT_ONLY_SKILLS: ReadonlySet<string> = new Set([
  // explicit-target executors
  "dev-task",
  "dev-command",
  "patch",
  "review",
  "review-staged",
  "merge",
  "merge-lean",
  "hitl",
  "unblock",
  "system-cron-triage",
  "investigate-stuck",
  // planning entry points that need a session argument
  "plan-session",
  "plan-sesh",
  "prd",
  "brainstorm",
  // scheduled patrol, readiness and learning phases
  "agent-readiness",
  "duplication-scan",
  "duplication-fix",
  "entropy-scan",
  "entropy-fix",
  "environments-scan",
  "environments-fix",
  "error-scan",
  "error-fix",
  "error-resolve",
  "security-scan",
  "security-fix",
  "leak-scan",
  "learn-dream",
  "test-readiness",
  // agents rendered as skills; dispatched by name only
  "code-reviewer",
  "docs-refresher",
  "finding-verifier",
  "learning-dreamer",
  "researcher",
  "spec-compliance-reviewer",
]);

const MAX_SHORT = 100;

function frontmatter(content: string): Record<string, unknown> {
  const lines = content.split("\n");
  if (lines[0] !== "---") return {};
  const end = lines.indexOf("---", 1);
  if (end < 0) return {};
  const parsed = Bun.YAML.parse(lines.slice(1, end).join("\n"));
  return parsed && typeof parsed === "object"
    ? (parsed as Record<string, unknown>)
    : {};
}

export function displayName(name: string): string {
  return name
    .split("-")
    .map((w) => (w === "prd" || w === "hitl" ? w.toUpperCase() : w))
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function shortDescription(description: string): string {
  const flat = description.replace(/\s+/g, " ").trim();
  const lead = flat.split(" — ")[0] ?? flat;
  const text = lead.length > 0 ? lead : flat;
  if (text.length <= MAX_SHORT) return text;
  return `${text.slice(0, MAX_SHORT - 3).trimEnd()}...`;
}

export function renderOpenAiYaml(name: string, description: string): string {
  const lines = [
    "interface:",
    `  display_name: ${JSON.stringify(displayName(name))}`,
    `  short_description: ${JSON.stringify(shortDescription(description))}`,
  ];
  if (EXPLICIT_ONLY_SKILLS.has(name)) {
    lines.push("", "policy:", "  allow_implicit_invocation: false");
  }
  return `${lines.join("\n")}\n`;
}

/** Expected `agents/openai.yaml` contents keyed by repo-relative path. */
export function expectedMetadata(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const dir = join(root, CODEX_SKILLS_DIR);
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skill = join(dir, entry.name, "SKILL.md");
    if (!existsSync(skill)) continue;
    const fm = frontmatter(readFileSync(skill, "utf8"));
    const description =
      typeof fm.description === "string" ? fm.description : "";
    out.set(
      `${CODEX_SKILLS_DIR}/${entry.name}/agents/openai.yaml`,
      renderOpenAiYaml(entry.name, description),
    );
  }
  return out;
}

/** Existing `agents/openai.yaml` paths under the Codex skills dir. */
export function existingMetadata(root: string): string[] {
  const dir = join(root, CODEX_SKILLS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => `${CODEX_SKILLS_DIR}/${e.name}/agents/openai.yaml`)
    .filter((p) => existsSync(join(root, p)));
}
