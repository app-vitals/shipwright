/**
 * Content guard for the Codex package: the manifest, the root marketplace, the
 * per-skill metadata and the forbidden-string baseline are valid and agree with
 * the plugin directory and the Claude package they coexist with.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getTarget } from "@app-vitals/agent-lib/plugin-gen";
import {
  CODEX_BASELINE,
  collectViolations,
} from "../../scripts/generate-plugin.ts";

const CODEX_FORBIDDEN_STRINGS = getTarget("codex").forbidden?.strings ?? [];
const PLUGIN = import.meta.dir;
const ROOT = join(PLUGIN, "../..");
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

const manifest = json(join(PLUGIN, ".codex-plugin/plugin.json"));
const claudeManifest = json(join(PLUGIN, ".claude-plugin/plugin.json"));
const marketplace = json(join(ROOT, ".agents/plugins/marketplace.json"));
const claudeMarketplace = json(join(ROOT, ".claude-plugin/marketplace.json"));
const skillsDir = join(PLUGIN, "codex/skills");
const skills = readdirSync(skillsDir, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name);

describe("Codex manifest", () => {
  it("is versionless and named like the Claude manifest", () => {
    expect(manifest.version).toBeUndefined();
    expect(claudeManifest.version).toBeUndefined();
    expect(manifest.name).toBe("shipwright");
    expect(manifest.name).toBe(claudeManifest.name);
    expect(manifest.license).toBe(claudeManifest.license);
    expect(manifest.repository).toBe(claudeManifest.repository);
  });

  it("points skills at the generated Codex skills", () => {
    expect(manifest.skills).toBe("./codex/skills");
    expect(existsSync(join(PLUGIN, manifest.skills))).toBe(true);
  });

  it("carries interface display metadata", () => {
    for (const key of [
      "displayName",
      "shortDescription",
      "longDescription",
      "developerName",
      "category",
    ]) {
      expect(typeof manifest.interface[key]).toBe("string");
      expect(manifest.interface[key].length).toBeGreaterThan(0);
    }
    expect(Array.isArray(manifest.interface.capabilities)).toBe(true);
  });
});

describe("marketplaces", () => {
  it("Codex marketplace lists the plugin with a local ./ path to its directory", () => {
    expect(marketplace.name).toBe("shipwright");
    expect(marketplace.version).toBeUndefined();
    expect(marketplace.plugins).toHaveLength(1);
    const entry = marketplace.plugins[0];
    expect(entry.name).toBe(manifest.name);
    expect(entry.source.source).toBe("local");
    expect(entry.source.path).toBe("./plugins/shipwright");
    expect(entry.version).toBeUndefined();
    expect(entry.policy.installation).toBe("AVAILABLE");
    expect(typeof entry.category).toBe("string");
    expect(
      existsSync(join(ROOT, entry.source.path, ".codex-plugin/plugin.json")),
    ).toBe(true);
  });

  it("coexists with the Claude marketplace for the same plugin directory", () => {
    expect(claudeMarketplace.version).toBeUndefined();
    expect(claudeMarketplace.plugins).toHaveLength(1);
    expect(claudeMarketplace.plugins[0].name).toBe(manifest.name);
    expect(claudeMarketplace.plugins[0].source).toBe("./plugins/shipwright");
    expect(claudeMarketplace.plugins[0].version).toBeUndefined();
  });
});

describe("Codex skills", () => {
  it("covers every Claude skill and agent, with no source-command-* entry", () => {
    const expected = [
      ...readdirSync(join(PLUGIN, "skills"), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name),
      ...readdirSync(join(PLUGIN, "agents"))
        .filter((f) => f.endsWith(".md"))
        .map((f) => f.replace(/\.md$/, "")),
    ].sort();
    expect([...skills].sort()).toEqual(expected);
    expect(skills.some((s) => s.startsWith("source-command-"))).toBe(false);
  });

  it("gives every skill a SKILL.md named after its directory and an openai.yaml", () => {
    for (const name of skills) {
      const md = readFileSync(join(skillsDir, name, "SKILL.md"), "utf8");
      expect(md).toMatch(new RegExp(`^---\\nname: ${name}\\n`));
      const yaml = join(skillsDir, name, "agents/openai.yaml");
      expect(existsSync(yaml)).toBe(true);
      const body = readFileSync(yaml, "utf8");
      expect(body).toContain("display_name:");
      expect(body).toContain("short_description:");
    }
  });

  it("turns implicit invocation off for the explicit-target executors", () => {
    for (const name of [
      "dev-task",
      "dev-command",
      "patch",
      "review",
      "review-staged",
      "merge",
      "hitl",
      "unblock",
      "system-cron-triage",
    ]) {
      const body = readFileSync(
        join(skillsDir, name, "agents/openai.yaml"),
        "utf8",
      );
      expect(body).toContain("allow_implicit_invocation: false");
    }
  });
});

describe("forbidden-string baseline", () => {
  const baseline = json(join(ROOT, CODEX_BASELINE)) as {
    violations: { path: string; string: string; count: number }[];
  };

  it("is well formed", () => {
    expect(Array.isArray(baseline.violations)).toBe(true);
    for (const v of baseline.violations) {
      expect(v.path.startsWith("plugins/shipwright/codex/")).toBe(true);
      expect(CODEX_FORBIDDEN_STRINGS).toContain(v.string);
      expect(Number.isInteger(v.count) && v.count >= 1).toBe(true);
    }
  });

  it("is empty: the Codex rendering has no Claude-only strings", () => {
    expect(baseline.violations).toEqual([]);
  });

  it("lists exactly the current violations", () => {
    expect(baseline.violations).toEqual(
      collectViolations(CODEX_FORBIDDEN_STRINGS),
    );
  });
});
