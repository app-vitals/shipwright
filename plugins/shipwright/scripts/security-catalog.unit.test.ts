/**
 * plugins/shipwright/scripts/security-catalog.unit.test.ts
 *
 * Schema validation for references/security-class-catalog.yml and a denylist
 * content test keeping catalog and schema-doc text generic.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";

const REFS = join(import.meta.dir, "../references");
const ROOT = join(import.meta.dir, "../../..");
const CATALOG = join(REFS, "security-class-catalog.yml");
const SCHEMA_DOC = join(REFS, "security-class-catalog-schema.md");

const DETECTIONS = ["sast-mapped", "contract-review", "posture", "manual"];
const PRECISIONS = ["high", "medium", "opt-in"];
const ROUTES = ["auto", "review", "plan"];
const REQUIRED_CLASS_IDS = [
  "access-control-gap",
  "over-broad-credentials",
  "privilege-escalation",
  "credential-wrong-destination",
  "untrusted-text-in-prompts",
  "fail-open-handling",
  "lenient-crypto-secret-handling",
  "weak-session-oidc",
  "csrf-origin",
  "missing-audit-trail",
  "data-retention",
  "supply-chain-ci",
  "dangerous-defaults",
  "shell-route-auth-bypass",
];

// Project-specific identifiers that must never appear in catalog or schema text.
const DENYLIST = [
  "shipwright",
  "vitals",
  "app-vitals",
  "squadron",
  "warchild",
  "factorymode",
  "supplement-cert",
  "anthropic",
  "claude",
];

interface Fix {
  id: string;
  description: string;
  route: string;
}
interface Cls {
  id: string;
  name: string;
  owasp: string;
  cwe: string[];
  detection: string;
  precision: string;
  best_practice: string;
  fix_options: Fix[];
}
interface Catalog {
  version: number;
  severity_policy: { id: string; severity: string }[];
  classes: Cls[];
}

const text = readFileSync(CATALOG, "utf8");
const catalog = yaml.load(text) as Catalog;

describe("security class catalog", () => {
  test("every class satisfies the schema", () => {
    expect(catalog.version).toBe(1);
    for (const c of catalog.classes) {
      expect(c.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(c.name.trim()).not.toBe("");
      expect(c.owasp).toMatch(/^A(0[1-9]|10)$/);
      expect(c.cwe.length).toBeGreaterThan(0);
      for (const cwe of c.cwe) expect(cwe).toMatch(/^CWE-\d+$/);
      expect(DETECTIONS).toContain(c.detection);
      expect(PRECISIONS).toContain(c.precision);
      expect(c.best_practice.trim()).not.toBe("");
      expect(c.fix_options.length).toBeGreaterThan(0);
      for (const f of c.fix_options) {
        expect(f.id.trim()).not.toBe("");
        expect(f.description.trim()).not.toBe("");
        expect(ROUTES).toContain(f.route);
      }
    }
  });

  test("class ids are unique", () => {
    const ids = catalog.classes.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("every audit class is represented", () => {
    const ids = catalog.classes.map((c) => c.id);
    for (const id of REQUIRED_CLASS_IDS) expect(ids).toContain(id);
  });

  test("manual classes are review prompts, not high-precision detections", () => {
    for (const c of catalog.classes.filter((x) => x.detection === "manual"))
      expect(c.precision).not.toBe("high");
  });

  test("severity policy is stated", () => {
    const sev = Object.fromEntries(
      catalog.severity_policy.map((p) => [p.id, p.severity]),
    );
    expect(sev["missing-contract"]).toBe("low");
    expect(sev["access-control-with-contract"]).toBe("high");
    expect(sev["access-control-defaults-only"]).toBe("medium");
    expect(sev.sast).toBe("tool");
  });

  test("schema docs state the severity policy and opt-in key", () => {
    const doc = readFileSync(
      join(
        ROOT,
        "plugin-src/shipwright/references/security-class-catalog-schema.md",
      ),
      "utf8",
    );
    expect(doc).toContain("`low`");
    expect(doc).toContain("`high`");
    expect(doc).toContain("`medium`");
    expect(doc).toContain("precision_opt_in");
    const contractDoc = readFileSync(
      join(
        ROOT,
        "plugin-src/shipwright/references/security-contract-schema.md",
      ),
      "utf8",
    );
    expect(contractDoc).toContain("precision_opt_in");
  });
});

describe("security catalog content", () => {
  for (const [name, path] of [
    ["catalog", CATALOG],
    ["schema doc", SCHEMA_DOC],
  ] as const) {
    test(`${name} has no project-specific identifiers`, () => {
      const body = readFileSync(path, "utf8").toLowerCase();
      for (const word of DENYLIST) {
        // the schema doc may name the shipwright contract file path generically
        const scrubbed = body.replaceAll(".shipwright/security.yml", "");
        expect(scrubbed).not.toContain(word);
      }
    });
  }
});
