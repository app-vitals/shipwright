/**
 * principles.yml content tests — PRN-1.1, converted to YAML in PSE-8.3
 *
 * Verifies the unified principles file
 * (plugins/shipwright/references/principles.yml) carries every required rule ID,
 * the correct per-entry fields, the entropy-scannable entries, and none of the
 * removed rule IDs, and that it covers every entry of the pre-conversion
 * markdown (test/fixtures/principles-legacy.md) with identical fields. A
 * deliberate change to an entry is made in that copy too.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type Principle,
  parseMarkdownPrinciples,
  readDefaultPrinciples,
} from "../scripts/principles.ts";

// plugins/shipwright/test/ → plugins/shipwright/
const pluginRoot = resolve(import.meta.dir, "..");

const principlesPath = join(pluginRoot, "references", "principles.yml");
const legacyPath = join(import.meta.dir, "fixtures", "principles-legacy.md");

const principles = (): Principle[] => readDefaultPrinciples(principlesPath);
const entry = (id: string): Principle | undefined =>
  principles().find((p) => p.id === id);
const raw = (): string => readFileSync(principlesPath, "utf8");

describe("principles.yml — file", () => {
  it("references/principles.yml exists and the markdown default is gone", () => {
    expect(existsSync(principlesPath)).toBe(true);
    expect(existsSync(join(pluginRoot, "references", "principles.md"))).toBe(
      false,
    );
  });

  it("has unique ids", () => {
    const ids = principles().map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

// ── Parity with the pre-conversion markdown ──────────────────────────────────

describe("principles.yml — parity with the legacy markdown", () => {
  const norm = (s?: string) => s?.replace(/\s+/g, " ").trim();
  // The markdown used a render-time placeholder for the repo's context file.
  const legacy = parseMarkdownPrinciples(readFileSync(legacyPath, "utf8")).map(
    (p) => ({
      ...p,
      statement: p.statement.replaceAll(
        "{% context_file %}",
        "CLAUDE.md or AGENTS.md",
      ),
      detection: p.detection?.replaceAll(
        "{% context_file %}",
        "CLAUDE.md or AGENTS.md",
      ),
    }),
  );

  it("the legacy fixture still parses to the full entry set", () => {
    expect(legacy.length).toBe(32);
  });

  it("covers exactly the same ids in the same order", () => {
    expect(principles().map((p) => p.id)).toEqual(legacy.map((p) => p.id));
  });

  for (const old of legacy) {
    it(`\`${old.id}\` keeps every field`, () => {
      const cur = entry(old.id);
      expect(cur).toBeDefined();
      expect(cur?.domain).toBe(old.domain);
      expect(cur?.severity).toBe(old.severity);
      expect(norm(cur?.statement)).toBe(norm(old.statement));
      expect(norm(cur?.detection)).toBe(norm(old.detection));
      expect(cur?.pr_worthy).toBe(old.pr_worthy);
      expect(cur?.hitl).toBe(old.hitl);
    });
  }
});

// ── Required rule IDs present ────────────────────────────────────────────────

describe("principles.yml — required rule IDs present", () => {
  const requiredIds = [
    // dead_code
    "dead_exports",
    "commented_out_blocks",
    "unreferenced_files",
    // todo_debt
    "todo_fixme_hack",
    "stale_todo",
    // docs
    "undocumented_exports",
    "missing_readme_section",
    // security
    "hardcoded_secrets",
    "authn_authz_boundary",
    "webhook_signature_verification",
    "injection_at_trust_boundary",
    "external_text_is_data",
    "least_privilege_tokens",
    "secrets_in_logs",
    "workflow_job_timeout",
    "authorization_single_home",
    "constant_time_secret_comparison",
    "credentialed_client_single_home",
    // inconsistent patterns
    "duplicated_utility",
    // architecture
    "architecture_layering",
    // testing (t4 intentionally skipped — elevated to architecture)
    "t1_no_global_mocking",
    "t2_clock_injection",
    "t3_recorded_fixture_pattern",
    "t5_no_duplicate_coverage",
    "t6_layer_speed_mismatch",
    "t7_canary_safety",
    "t8_file_naming_convention",
    "t9_new_service_canary_wiring",
    "t10_untested_critical_logic",
  ];

  for (const id of requiredIds) {
    it(`contains an entry for \`${id}\``, () => {
      expect(entry(id)).toBeDefined();
    });
  }

  it("contains at least one error-handling entry", () => {
    expect(entry("error_handling")).toBeDefined();
  });

  it("contains at least one data-layer entry", () => {
    expect(principles().some((p) => p.id.startsWith("data_layer"))).toBe(true);
  });

  it("does not define a testing-domain t4 entry (elevated to architecture)", () => {
    expect(principles().some((p) => p.id.startsWith("t4_"))).toBe(false);
  });
});

// ── Removed rule IDs absent ──────────────────────────────────────────────────

describe("principles.yml — removed rule IDs absent", () => {
  const removedIds = [
    "ungated_outbound",
    "missing_test_file",
    "empty_test_file",
  ];

  for (const id of removedIds) {
    it(`does not mention \`${id}\` anywhere`, () => {
      expect(raw()).not.toContain(id);
    });
  }
});

// ── Entropy-scannable entries ────────────────────────────────────────────────

describe("principles.yml — scannable entries", () => {
  const cases: Array<[string, boolean, Principle["hitl"]]> = [
    ["architecture_layering", true, "per-finding"],
    ["webhook_signature_verification", true, "always"],
    ["workflow_job_timeout", true, "never"],
  ];
  for (const [id, prWorthy, hitl] of cases) {
    it(`\`${id}\` has detection, pr_worthy ${prWorthy} and hitl ${hitl}`, () => {
      const e = entry(id);
      expect(e?.detection).toBeTruthy();
      expect(e?.pr_worthy).toBe(prWorthy);
      expect(e?.hitl).toBe(hitl);
    });
  }
});

// ── Per-entry required fields (spot-check one per domain) ─────────────────────

describe("principles.yml — required per-entry fields", () => {
  const domainSamples: Array<{
    id: string;
    domain: Principle["domain"];
    severity: Principle["severity"];
  }> = [
    { id: "dead_exports", domain: "dead_code", severity: "medium" },
    { id: "stale_todo", domain: "todo_debt", severity: "high" },
    { id: "undocumented_exports", domain: "docs", severity: "low" },
    { id: "hardcoded_secrets", domain: "security", severity: "high" },
    { id: "architecture_layering", domain: "architecture", severity: "high" },
    { id: "t1_no_global_mocking", domain: "testing", severity: "high" },
  ];

  for (const { id, domain, severity } of domainSamples) {
    it(`\`${id}\` has domain, severity, and a statement`, () => {
      const e = entry(id);
      expect(e?.domain).toBe(domain);
      expect(e?.severity).toBe(severity);
      expect(e?.statement.trim().length).toBeGreaterThan(0);
    });
  }
});

// ── Judgment-only entries carry no detection ────────────────────────────────

describe("principles.yml — judgment-only entries omit detection", () => {
  const judgmentOnly = [
    "t1_no_global_mocking",
    "t5_no_duplicate_coverage",
    "error_handling",
    "authn_authz_boundary",
    "injection_at_trust_boundary",
    "external_text_is_data",
    "least_privilege_tokens",
    "secrets_in_logs",
    "authorization_single_home",
    "constant_time_secret_comparison",
    "credentialed_client_single_home",
  ];

  for (const id of judgmentOnly) {
    it(`\`${id}\` has no detection`, () => {
      expect(entry(id)?.detection).toBeUndefined();
    });
  }
});

// ── Cassette/VCR terminology rename regression guard ─────────────────────────

describe("principles.yml — no cassette/VCR terminology", () => {
  it("does not contain 'cassette' (case-insensitive)", () => {
    expect(raw().toLowerCase()).not.toContain("cassette");
  });

  it("does not contain 'VCR' (case-insensitive)", () => {
    expect(raw().toLowerCase()).not.toContain("vcr");
  });

  it("uses 'recorded fixture doubles' terminology", () => {
    expect(raw().toLowerCase()).toContain("recorded fixture double");
  });
});

describe("principles.yml — external_text_is_data", () => {
  it("is a medium-severity security entry", () => {
    const e = entry("external_text_is_data");
    expect(e?.domain).toBe("security");
    expect(e?.severity).toBe("medium");
  });
});
