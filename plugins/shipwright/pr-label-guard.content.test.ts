import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const PLUGIN_DIR = import.meta.dir;

function walkMarkdown(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkMarkdown(full));
    else if (entry.endsWith(".md")) out.push(full);
  }
  return out;
}

const files = [
  ...walkMarkdown(join(PLUGIN_DIR, "commands")),
  ...walkMarkdown(join(PLUGIN_DIR, "skills")),
].map((full) => ({ rel: relative(PLUGIN_DIR, full), content: readFileSync(full, "utf-8") }));

// Files allowed to instruct adding the `shipwright` label by hand. Everything else gets it from
// the agent PR reconciler. prd and plan-session label via scripts/open-docs-pr.ts, so they never
// carry the literal instruction.
const SHIPWRIGHT_LABEL_ALLOWLIST = new Set([
  "commands/prd.md",
  "commands/plan-session.md",
  "commands/hitl.md",
  "skills/entropy-scan/SKILL.md",
  "skills/duplication-scan/SKILL.md",
  "commands/research-docs.md",
  "skills/test-readiness/SKILL.md",
]);

const CRON_SKILLS: Record<string, string> = {
  "skills/entropy-scan/SKILL.md": "cron:entropy-patrol",
  "skills/duplication-scan/SKILL.md": "cron:duplication-patrol",
  "commands/research-docs.md": "cron:docs-freshness",
  "skills/test-readiness/SKILL.md": "cron:test-readiness",
};

const MANUAL_LABEL = /gh label create\s+["']?shipwright\b|--label\s+["']?shipwright\b/;

describe("PR label guard", () => {
  it("scans a non-trivial set of markdown files", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it("only allowlisted files instruct adding the shipwright label", () => {
    const offenders = files
      .filter((f) => MANUAL_LABEL.test(f.content) && !SHIPWRIGHT_LABEL_ALLOWLIST.has(f.rel))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  it("allowlist entries all exist", () => {
    const rels = new Set(files.map((f) => f.rel));
    for (const entry of SHIPWRIGHT_LABEL_ALLOWLIST) expect(rels.has(entry)).toBe(true);
  });

  for (const [rel, label] of Object.entries(CRON_SKILLS)) {
    it(`${rel} contains its own literal ${label} label`, () => {
      const f = files.find((x) => x.rel === rel);
      expect(f?.content).toContain(`gh label create ${label}`);
      expect(f?.content).toContain(`--label ${label}`);
    });
  }

  it("no skill or command contains a cron:<...> placeholder or cuid-shaped cron label", () => {
    const offenders = files
      .filter((f) => /cron:</.test(f.content) || /cron:c[a-z0-9]{24}\b/.test(f.content))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });
});
