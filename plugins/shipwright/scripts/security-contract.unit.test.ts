/**
 * plugins/shipwright/scripts/security-contract.unit.test.ts
 *
 * Unit tests for security-contract.ts and a content test that the schema
 * reference documents every v1 key.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as yaml from "js-yaml";
import {
  loadSecurityContract,
  parseSecurityContract,
  RESERVED_SECTIONS,
  SecurityContractError,
} from "./security-contract.ts";

const FIX = join(import.meta.dir, "test-helpers/fixtures/security-contract");
const fixture = (name: string) => readFileSync(join(FIX, name), "utf8");

function errorsOf(text: string): string[] {
  try {
    parseSecurityContract(text);
  } catch (e) {
    expect(e).toBeInstanceOf(SecurityContractError);
    return (e as SecurityContractError).errors;
  }
  throw new Error("expected parse to throw");
}

function repoWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "sec-contract-"));
  for (const [rel, body] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, body);
  }
  return dir;
}

describe("precision_opt_in", () => {
  test("accepts a list of class ids", () => {
    const c = parseSecurityContract(
      "version: 1\nprecision_opt_in:\n  - csrf-origin\n",
    );
    expect(c.precision_opt_in).toEqual(["csrf-origin"]);
  });
  test("rejects a non-list value", () => {
    expect(errorsOf("version: 1\nprecision_opt_in: csrf-origin\n")).toEqual([
      "precision_opt_in: must be a list of strings",
    ]);
  });
});

describe("parseSecurityContract", () => {
  test("valid v1 file parses", () => {
    const c = parseSecurityContract(fixture("valid.yml"));
    expect(c.version).toBe(1);
    expect(c.auth?.default_policy).toBe("deny");
    expect(c.auth?.public_routes?.[0]).toEqual({
      path: "/health",
      reason: "Liveness probe",
    });
  });

  test("custom rules parse with optional severity", () => {
    const c = parseSecurityContract(fixture("valid.yml"));
    expect(c.custom_rules).toEqual([
      {
        id: "no-raw-sql",
        description: "Use the query builder",
        severity: "high",
      },
      { id: "no-eval", description: "Never evaluate dynamic strings" },
    ]);
  });

  test("reserved sections and unknown keys round-trip unchanged", () => {
    const text = fixture("extensions.yml");
    const c = parseSecurityContract(text);
    expect(JSON.stringify(c)).toBe(JSON.stringify(yaml.load(text)));
    for (const k of RESERVED_SECTIONS) expect(c[k]).toBeDefined();
    expect(c.owner_section).toEqual({ anything: [1, 2] });
    expect(c.auth?.owner_note).toBe("kept");
    expect(c.custom_rules?.[0]?.team).toBe("platform");
  });

  test("missing version names the key", () => {
    expect(errorsOf("auth:\n  model: x\n")).toContain("version: required");
  });

  test("wrong types name the key path", () => {
    const errs = errorsOf(fixture("invalid.yml"));
    expect(errs).toContain("version: required");
    expect(errs).toContain("auth.model: must be a string");
    expect(errs).toContain(
      "auth.public_routes[0].reason: required and must be a non-empty string",
    );
    expect(errs).toContain("custom_rules: must be a list");
    expect(errs).toContain("notes: must be a string");
  });

  test("wrong version type and list item types are reported", () => {
    const errs = errorsOf(
      'version: "1"\nauth:\n  route_sources: [1]\ncustom_rules:\n  - id: a\n',
    );
    expect(errs).toContain("version: must be a positive integer");
    expect(errs).toContain("auth.route_sources[0]: must be a string");
    expect(errs).toContain(
      "custom_rules[0].description: required and must be a non-empty string",
    );
  });

  test("blank or missing required strings name the key path", () => {
    const errs = errorsOf(
      [
        "version: 1",
        "auth:",
        "  public_routes:",
        "    - path: /status",
        '      reason: "  "',
        "    - reason: Open probe",
        "custom_rules:",
        '  - id: ""',
        "    description: Keep inputs bounded",
        "",
      ].join("\n"),
    );
    expect(errs).toEqual([
      "auth.public_routes[0].reason: required and must be a non-empty string",
      "auth.public_routes[1].path: required and must be a non-empty string",
      "custom_rules[0].id: required and must be a non-empty string",
    ]);
  });

  test("auth that is not a mapping is rejected", () => {
    expect(errorsOf("version: 1\nauth: bearer\n")).toEqual([
      "auth: must be a mapping",
    ]);
  });

  test("public route entries that are not mappings are rejected", () => {
    expect(errorsOf("version: 1\nauth:\n  public_routes: [x]\n")).toEqual([
      "auth.public_routes[0]: must be a mapping",
    ]);
  });

  test("public_routes that is not a list is rejected", () => {
    expect(errorsOf("version: 1\nauth:\n  public_routes: /status\n")).toEqual([
      "auth.public_routes: must be a list",
    ]);
  });

  test("malformed YAML is a parse error", () => {
    const errs = errorsOf(fixture("malformed.yml"));
    expect(errs).toHaveLength(1);
    expect(errs[0]).toStartWith("YAML parse error");
  });

  test("non-mapping document is rejected", () => {
    expect(errorsOf("- a\n- b\n")[0]).toStartWith("document:");
    expect(errorsOf("")).toHaveLength(1);
  });
});

describe("loadSecurityContract", () => {
  test("missing file is no contract and does not throw", () => {
    const r = loadSecurityContract(repoWith({}));
    expect(r).toMatchObject({ status: "none", contract: null, errors: [] });
    expect(r.securityProse).toBeNull();
  });

  test("valid file returns contract, missing sections and SECURITY.md prose", () => {
    const dir = repoWith({
      ".shipwright/security.yml": "version: 1\nnotes: hi\n",
      "SECURITY.md": "# Policy\nReport privately.\n",
    });
    const r = loadSecurityContract(dir);
    expect(r.status).toBe("valid");
    expect(r.contract?.notes).toBe("hi");
    expect(r.missingRecommended).toEqual(["auth", "custom_rules"]);
    expect(r.securityProse).toBe("# Policy\nReport privately.\n");
  });

  test("complete contract has nothing missing", () => {
    const r = loadSecurityContract(
      repoWith({ ".shipwright/security.yml": fixture("valid.yml") }),
    );
    expect(r.missingRecommended).toEqual([]);
  });

  test("invalid file reports errors and yields no contract", () => {
    const r = loadSecurityContract(
      repoWith({ ".shipwright/security.yml": fixture("invalid.yml") }),
    );
    expect(r.status).toBe("invalid");
    expect(r.contract).toBeNull();
    expect(r.errors.length).toBeGreaterThan(1);
  });
});

describe("validator CLI", () => {
  const run = (file: string) =>
    Bun.spawnSync(["bun", join(import.meta.dir, "security-contract.ts"), file]);

  test("exits 0 on a valid file", () => {
    expect(run(join(FIX, "valid.yml")).exitCode).toBe(0);
  });

  test("exits 0 when the file is absent", () => {
    expect(run(join(FIX, "does-not-exist.yml")).exitCode).toBe(0);
  });

  test("exits non-zero listing every error on an invalid file", () => {
    const r = run(join(FIX, "invalid.yml"));
    expect(r.exitCode).not.toBe(0);
    const err = r.stderr.toString();
    for (const k of ["version", "auth.model", "custom_rules", "notes"])
      expect(err).toContain(k);
  });
});

describe("schema reference", () => {
  const doc = readFileSync(
    join(import.meta.dir, "../references/security-contract-schema.md"),
    "utf8",
  );
  const keys = [
    "version",
    "auth",
    "auth.model",
    "auth.default_policy",
    "auth.public_routes",
    "auth.route_sources",
    "auth.sweep_tests",
    "custom_rules",
    "notes",
    "trust_boundaries",
    "secret_handling",
    "audit_trail",
    "path",
    "reason",
    "id",
    "description",
    "severity",
  ];
  test.each(keys)("documents %s", (k) => {
    expect(doc).toContain(`\`${k}\``);
  });
});

describe("sast_class_overrides", () => {
  test("accepts a mapping of rule id to class id", () => {
    const c = parseSecurityContract(
      "version: 1\nsast_class_overrides:\n  tool.rule: supply-chain-ci\n",
    );
    expect(c.sast_class_overrides).toEqual({ "tool.rule": "supply-chain-ci" });
  });

  test("rejects a non-mapping or blank class id", () => {
    expect(() =>
      parseSecurityContract("version: 1\nsast_class_overrides: [a]\n"),
    ).toThrow(/sast_class_overrides/);
    expect(() =>
      parseSecurityContract('version: 1\nsast_class_overrides:\n  r: ""\n'),
    ).toThrow(/sast_class_overrides\.r/);
  });
});
