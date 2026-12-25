import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  loadPrinciples,
  mergeById,
  PrinciplesError,
  parseMarkdownPrinciples,
  resolveConfig,
} from "./principles";

const DEFAULT_MD = `# Principles

## Testing

### \`missing_tests\`

**Domain:** testing
**Severity:** high

Every module has tests.

**Detection:** Find modules without a test file.
**PR-worthy:** true
**HITL:** never

### \`judgment_only\`

**Domain:** architecture
**Severity:** low

Prefer small modules.
`;

const roots: string[] = [];
function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "principles-"));
  roots.push(root);
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return root;
}
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const def = (): string => {
  const r = repo({ "default.md": DEFAULT_MD });
  return join(r, "default.md");
};

describe("parseMarkdownPrinciples", () => {
  test("reads fields, and treats a missing Detection as judgment-only", () => {
    const ps = parseMarkdownPrinciples(DEFAULT_MD);
    expect(ps.map((p) => p.id)).toEqual(["missing_tests", "judgment_only"]);
    expect(ps[0]).toMatchObject({
      domain: "testing",
      severity: "high",
      pr_worthy: true,
      hitl: "never",
    });
    expect(ps[0].detection).toBe("Find modules without a test file.");
    expect(ps[1].detection).toBeUndefined();
    expect(ps[1].statement).toBe("Prefer small modules.");
  });
});

describe("mergeById", () => {
  const base = parseMarkdownPrinciples(DEFAULT_MD);
  test("overrides a field and inherits the rest", () => {
    const s = mergeById(
      base,
      [{ id: "missing_tests", severity: "low" }],
      "f.yml",
    );
    expect(s.principles.find((p) => p.id === "missing_tests")).toMatchObject({
      severity: "low",
      domain: "testing",
    });
    expect(s.principles).toHaveLength(2);
  });
  test("disables by id with a reason and keeps the others", () => {
    const s = mergeById(
      base,
      [{ id: "judgment_only", disabled: "too noisy" }],
      "f.yml",
    );
    expect(s.principles.map((p) => p.id)).toEqual(["missing_tests"]);
    expect(s.disabled).toEqual([{ id: "judgment_only", reason: "too noisy" }]);
  });
  test("adds a new complete principle; rejects an incomplete one", () => {
    const s = mergeById(
      base,
      [{ id: "mine", domain: "docs", severity: "low", statement: "x" }],
      "f.yml",
    );
    expect(s.principles.map((p) => p.id)).toContain("mine");
    expect(() => mergeById(base, [{ id: "bad" }], "f.yml")).toThrow(
      /bad.domain: required/,
    );
  });
  test("rejects disabling an unknown id", () => {
    expect(() =>
      mergeById(base, [{ id: "nope", disabled: "r" }], "f.yml"),
    ).toThrow(/not found/);
  });
});

describe("resolveConfig precedence", () => {
  test("new path beats legacy and notes the legacy file is ignored", () => {
    const root = repo({
      ".shipwright/principles.yml": "principles: []",
      ".claude/shipwright/principles.md": "x",
    });
    const r = resolveConfig(root, "principles", def());
    expect(r.source).toBe("shipwright");
    expect(r.notices[0]).toMatch(/Deprecated.*ignored/);
  });
  test("legacy beats the default and prints a deprecation notice", () => {
    const root = repo({ ".claude/shipwright/principles.md": DEFAULT_MD });
    const r = resolveConfig(root, "principles", def());
    expect(r.source).toBe("legacy");
    expect(r.notices[0]).toMatch(/Move it to \.shipwright\/principles\.yml/);
  });
  test("falls back to the default, then to none", () => {
    expect(resolveConfig(repo({}), "principles", def()).source).toBe("default");
    const none = resolveConfig(repo({}), "test-readiness-decisions");
    expect(none).toEqual({ source: "none", path: null, notices: [] });
  });
  test("resolves the security and decisions names the same way", () => {
    const root = repo({
      ".shipwright/security-principles.yml": "principles: []",
      ".claude/shipwright/test-readiness-decisions.md": "x",
    });
    expect(resolveConfig(root, "security-principles").source).toBe(
      "shipwright",
    );
    expect(resolveConfig(root, "test-readiness-decisions").source).toBe(
      "legacy",
    );
  });
});

describe("loadPrinciples", () => {
  test("merges the new yml over the plugin default", () => {
    const root = repo({
      ".shipwright/principles.yml":
        "principles:\n  - id: judgment_only\n    disabled: not for us\n  - id: missing_tests\n    severity: medium\n",
    });
    const s = loadPrinciples(root, { defaultPath: def() });
    expect(s.source).toBe("shipwright");
    expect(s.principles.map((p) => [p.id, p.severity])).toEqual([
      ["missing_tests", "medium"],
    ]);
    expect(s.disabled[0].reason).toBe("not for us");
  });
  test("legacy md is used in its entirety (no merge)", () => {
    const md =
      "### `only_one`\n\n**Domain:** docs\n**Severity:** low\n\nKeep docs.\n";
    const s = loadPrinciples(repo({ ".claude/shipwright/principles.md": md }), {
      defaultPath: def(),
    });
    expect(s.principles.map((p) => p.id)).toEqual(["only_one"]);
  });
  test("default only when nothing is configured", () => {
    const s = loadPrinciples(repo({}), { defaultPath: def() });
    expect(s.source).toBe("default");
    expect(s.principles).toHaveLength(2);
  });
  test("errors name the file and field", () => {
    const root = repo({
      ".shipwright/principles.yml":
        "principles:\n  - id: a\n    severity: huge\n",
    });
    expect(() => loadPrinciples(root, { defaultPath: def() })).toThrow(
      PrinciplesError,
    );
    expect(() => loadPrinciples(root, { defaultPath: def() })).toThrow(
      /principles\.yml: principles\[0\]\.severity/,
    );
  });
  test("malformed yaml is reported with the file", () => {
    const root = repo({ ".shipwright/principles.yml": "principles: [" });
    expect(() => loadPrinciples(root, { defaultPath: def() })).toThrow(
      /malformed YAML/,
    );
  });
});
