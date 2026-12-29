import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DOMAINS,
  loadDecisions,
  loadPrinciples,
  loadPrinciplesWith,
  main,
  mergeById,
  PLUGIN_DEFAULT,
  PrinciplesError,
  parseMarkdownDecisions,
  parseMarkdownPrinciples,
  parseYamlDecisions,
  readDefaultPrinciples,
  resolveConfig,
  splitSecurityOwned,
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
  test("--legacy-dir reads the Codex legacy dir with a deprecation notice", () => {
    const root = repo({ ".codex/shipwright/principles.md": DEFAULT_MD });
    expect(resolveConfig(root, "principles", def()).source).toBe("default");
    const r = resolveConfig(root, "principles", def(), ".codex/shipwright");
    expect(r.source).toBe("legacy");
    expect(r.path).toBe(".codex/shipwright/principles.md");
    expect(r.notices[0]).toMatch(
      /^Deprecated: \.codex\/shipwright\/principles\.md is read as a fallback/,
    );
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
  test("accepts a rationale field on an override", () => {
    const root = repo({
      ".shipwright/principles.yml":
        "principles:\n  - id: missing_tests\n    rationale: why\n",
    });
    const s = loadPrinciples(root, { defaultPath: def() });
    expect(s.principles.find((p) => p.id === "missing_tests")?.rationale).toBe(
      "why",
    );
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
  test("the --init seed (bare principles: plus comments) loads as no overrides", () => {
    const seed =
      "# Override a principle by id, disable one with a reason, or add one:\n" +
      "# principles:\n#   - id: missing_tests\n#     severity: medium\n" +
      "principles:\n#  - id: judgment_only\n#    disabled: not for us\n";
    const s = loadPrinciples(repo({ ".shipwright/principles.yml": seed }), {
      defaultPath: def(),
    });
    expect(s.source).toBe("shipwright");
    expect(s.principles.map((p) => p.id)).toEqual([
      "missing_tests",
      "judgment_only",
    ]);
    expect(s.disabled).toEqual([]);
  });
  describe("yaml validation errors name the file and field", () => {
    const cases: [string, string, RegExp][] = [
      [
        "duplicate id",
        "principles:\n  - id: missing_tests\n    severity: low\n  - id: missing_tests\n    severity: medium\n",
        /principles\.yml: principles\[1\]\.id: duplicate id missing_tests/,
      ],
      [
        "disabled with a sibling field",
        "principles:\n  - id: missing_tests\n    disabled: noisy\n    severity: low\n",
        /principles\.yml: principles\[0\]\.severity: not allowed alongside disabled/,
      ],
      [
        "blank disabled reason",
        'principles:\n  - id: missing_tests\n    disabled: ""\n',
        /principles\.yml: principles\[0\]\.disabled: must be a non-empty reason/,
      ],
      [
        "blank rationale",
        'principles:\n  - id: missing_tests\n    rationale: "  "\n',
        /principles\.yml: principles\[0\]\.rationale: must be a non-empty string/,
      ],
      [
        "bad hitl",
        "principles:\n  - id: missing_tests\n    hitl: sometimes\n",
        /principles\.yml: principles\[0\]\.hitl: must be one of always, never, per-finding/,
      ],
      [
        "bad domain",
        "principles:\n  - id: missing_tests\n    domain: vibes\n",
        /principles\.yml: principles\[0\]\.domain: must be one of architecture/,
      ],
      [
        "non-boolean pr_worthy",
        'principles:\n  - id: missing_tests\n    pr_worthy: "yes"\n',
        /principles\.yml: principles\[0\]\.pr_worthy: must be a boolean/,
      ],
    ];
    for (const [name, yml, re] of cases) {
      test(name, () => {
        const root = repo({ ".shipwright/principles.yml": yml });
        expect(() => loadPrinciples(root, { defaultPath: def() })).toThrow(re);
      });
    }
  });
  test("malformed yaml is reported with the file", () => {
    const root = repo({ ".shipwright/principles.yml": "principles: [" });
    expect(() => loadPrinciples(root, { defaultPath: def() })).toThrow(
      /malformed YAML/,
    );
  });
});

describe("the real plugin default (references/principles.yml)", () => {
  const ps = readDefaultPrinciples(PLUGIN_DEFAULT);
  test("parses every principle and skips the <id> schema template", () => {
    expect(ps.length).toBeGreaterThan(10);
    expect(ps.map((p) => p.id)).not.toContain("<id>");
    expect(new Set(ps.map((p) => p.id)).size).toBe(ps.length);
  });
  test("every domain and severity is valid", () => {
    for (const p of ps) {
      expect(DOMAINS).toContain(p.domain);
      expect(["low", "medium", "high"]).toContain(p.severity);
      expect(p.statement).not.toBe("");
    }
  });
  test("PR-worthy false and every HITL value parse from the default", () => {
    const byId = (id: string) => ps.find((p) => p.id === id);
    expect(byId("commented_out_blocks")).toMatchObject({
      pr_worthy: false,
      hitl: "never",
    });
    expect(byId("dead_exports")).toMatchObject({
      pr_worthy: true,
      hitl: "never",
    });
    expect(byId("hardcoded_secrets")).toMatchObject({
      pr_worthy: true,
      hitl: "always",
    });
    expect(byId("architecture_layering")).toMatchObject({
      pr_worthy: true,
      hitl: "per-finding",
    });
    // Judgment-only entries carry neither field.
    expect(byId("error_handling")?.pr_worthy).toBeUndefined();
    expect(byId("error_handling")?.hitl).toBeUndefined();
  });
  test("a deprecated markdown default path is still read", () => {
    const root = repo({});
    const md = join(root, "default.md");
    writeFileSync(md, DEFAULT_MD);
    expect(readDefaultPrinciples(md).map((p) => p.id)).toEqual(
      parseMarkdownPrinciples(DEFAULT_MD).map((p) => p.id),
    );
  });
  test("a YAML default rejects a disabled entry and malformed YAML", () => {
    const root = repo({});
    const bad = join(root, "d.yml");
    writeFileSync(bad, "principles:\n  - id: x\n    disabled: nope\n");
    expect(() => readDefaultPrinciples(bad)).toThrow(
      /not allowed in a default/,
    );
    writeFileSync(bad, "principles: [");
    expect(() => readDefaultPrinciples(bad)).toThrow(/malformed YAML/);
  });
  test("a wrapped Detection keeps its continuation lines", () => {
    const d = ps.find((p) => p.id === "dead_exports")?.detection ?? "";
    expect(d).toStartWith("For each TypeScript/JavaScript source file");
    expect(d).toContain("(`export function`, `export const`");
    expect(d).toEndWith("Report: file path, export name, export type.");
  });
});

describe("decisions", () => {
  test("yaml: reads entries, skips uninterpretable ones without failing", () => {
    const r = parseYamlDecisions(
      [
        "decisions:",
        "  - name: a",
        "    item: lib/x.ts flagged",
        "    decision: accept",
        "    revisit: a 4th call site",
        "  - name: b",
        "    decision: no item",
        "  - just a string",
      ].join("\n"),
      "d.yml",
    );
    expect(r.decisions).toEqual([
      {
        name: "a",
        item: "lib/x.ts flagged",
        decision: "accept",
        revisit: "a 4th call site",
      },
    ]);
    expect(r.skipped).toEqual([
      "d.yml: decisions[1].item: required",
      "d.yml: decisions[2]: must be a mapping",
    ]);
  });
  test("yaml with a bare decisions: key is an empty registry", () => {
    expect(parseYamlDecisions("decisions:\n# none yet\n", "d.yml")).toEqual({
      decisions: [],
      skipped: [],
    });
  });
  test("yaml without a decisions list, or malformed, is an error", () => {
    expect(() => parseYamlDecisions("principles: []", "d.yml")).toThrow(
      /d\.yml: decisions: required list/,
    );
    expect(() => parseYamlDecisions("decisions: [", "d.yml")).toThrow(
      /malformed YAML/,
    );
  });
  test("markdown: wrapped fields, fenced template ignored", () => {
    const md = [
      "```",
      "### <template>",
      "**Item:** <x>",
      "**Decision:** <y>",
      "```",
      "",
      "### `one`",
      "",
      "**Item:** first line",
      "  continued",
      "**Decision:** accept",
      "**Revisit:** never",
      "",
      "### incomplete",
      "**Item:** no decision",
    ].join("\n");
    expect(parseMarkdownDecisions(md)).toEqual([
      {
        name: "one",
        item: "first line continued",
        decision: "accept",
        revisit: "never",
      },
    ]);
  });
  test("loadDecisions prefers the yml and falls back to legacy md", () => {
    const yml = "decisions:\n  - name: n\n    item: i\n    decision: d\n";
    const md = "### m\n**Item:** i\n**Decision:** d\n";
    const both = loadDecisions(
      repo({
        ".shipwright/test-readiness-decisions.yml": yml,
        ".claude/shipwright/test-readiness-decisions.md": md,
      }),
    );
    expect(both.source).toBe("shipwright");
    expect(both.decisions.map((d) => d.name)).toEqual(["n"]);
    const legacy = loadDecisions(
      repo({ ".claude/shipwright/test-readiness-decisions.md": md }),
    );
    expect(legacy.source).toBe("legacy");
    expect(legacy.notices[0]).toMatch(/^Deprecated:/);
    expect(legacy.decisions.map((d) => d.name)).toEqual(["m"]);
    expect(loadDecisions(repo({}))).toMatchObject({
      source: "none",
      decisions: [],
    });
  });
});

describe("CLI main", () => {
  const run = (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = main(
      argv,
      (s) => out.push(s),
      (s) => err.push(s),
    );
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  test("prints the merged principles as JSON", () => {
    const root = repo({
      ".shipwright/principles.yml":
        "principles:\n  - id: judgment_only\n    disabled: no\n",
    });
    const r = run(["--default", def(), root]);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.source).toBe("shipwright");
    expect(j.principles.map((p: { id: string }) => p.id)).toEqual([
      "missing_tests",
    ]);
    expect(j.disabled).toEqual([{ id: "judgment_only", reason: "no" }]);
  });
  test("--name selects the security file and the plugin default is used", () => {
    const root = repo({
      ".shipwright/security-principles.yml":
        "principles:\n  - id: hardcoded_secrets\n    disabled: covered by gitleaks\n",
    });
    const r = run(["--name", "security-principles", root]);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.path).toBe(".shipwright/security-principles.yml");
    expect(j.disabled[0].id).toBe("hardcoded_secrets");
    expect(j.principles.length).toBeGreaterThan(10);
  });
  test("invalid config exits 1 with errors naming file and field", () => {
    const root = repo({
      ".shipwright/principles.yml": "principles:\n  - id: a\n    bogus: 1\n",
    });
    const r = run(["--default", def(), root]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain(".shipwright/principles.yml: principles[0].bogus");
  });
  test("--decisions prints the decisions registry", () => {
    const root = repo({
      ".shipwright/test-readiness-decisions.yml":
        "decisions:\n  - name: n\n    item: i\n    decision: d\n",
    });
    const r = run(["--decisions", root]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).decisions).toEqual([
      { name: "n", item: "i", decision: "d" },
    ]);
  });
  test("--legacy-dir resolves the Codex legacy file for principles and decisions", () => {
    const root = repo({
      ".codex/shipwright/principles.md": DEFAULT_MD,
      ".codex/shipwright/test-readiness-decisions.md":
        "### m\n**Item:** i\n**Decision:** d\n",
    });
    const r = run(["--legacy-dir", ".codex/shipwright", root]);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.source).toBe("legacy");
    expect(j.path).toBe(".codex/shipwright/principles.md");
    expect(j.notices[0]).toMatch(/^Deprecated: \.codex\/shipwright/);
    const d = run(["--decisions", "--legacy-dir", ".codex/shipwright", root]);
    expect(d.code).toBe(0);
    expect(JSON.parse(d.out)).toMatchObject({
      source: "legacy",
      path: ".codex/shipwright/test-readiness-decisions.md",
    });
  });
  test("a bare principles: seed exits 0", () => {
    const root = repo({
      ".shipwright/principles.yml": "principles:\n# add overrides here\n",
    });
    const r = run(["--default", def(), root]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).principles).toHaveLength(2);
  });
  test("runs as a script", () => {
    const p = Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "principles.ts"),
      "--default",
      def(),
      repo({}),
    ]);
    expect(p.exitCode).toBe(0);
    expect(JSON.parse(p.stdout.toString()).source).toBe("default");
  });
});

describe("loadPrinciplesWith", () => {
  test("resolves overrides through the reader, not the filesystem", () => {
    const files: Record<string, string> = {
      ".shipwright/principles.yml":
        "principles:\n  - id: missing_tests\n    severity: low\n",
    };
    const set = loadPrinciplesWith((p) => files[p] ?? null, {
      defaultPath: def(),
    });
    expect(set.source).toBe("shipwright");
    expect(set.principles.find((p) => p.id === "missing_tests")?.severity).toBe(
      "low",
    );
  });
  test("falls back to the deprecated markdown location, then the default", () => {
    const legacy: Record<string, string> = {
      ".codex/shipwright/principles.md": DEFAULT_MD,
    };
    expect(
      loadPrinciplesWith((p) => legacy[p] ?? null, {
        defaultPath: def(),
        legacyDir: ".codex/shipwright",
      }).source,
    ).toBe("legacy");
    expect(loadPrinciplesWith(() => null, { defaultPath: def() }).source).toBe(
      "default",
    );
  });
});

describe("splitSecurityOwned (entropy does not file what review and the security patrol own)", () => {
  const defaults = readDefaultPrinciples(PLUGIN_DEFAULT);
  test("removes every default security entry, with or without detection", () => {
    const { principles, ownedBySecurity } = splitSecurityOwned(
      defaults,
      defaults,
    );
    expect(principles.some((p) => p.domain === "security")).toBe(false);
    expect(ownedBySecurity).toEqual(
      defaults.filter((p) => p.domain === "security").map((p) => p.id),
    );
    expect(principles.some((p) => p.id === "dead_exports")).toBe(true);
  });
  test("keeps a security entry the repo added itself", () => {
    const mine = {
      id: "no_debug_routes",
      domain: "security",
      severity: "low",
      statement: "s",
      detection: "d",
    } as const;
    const r = splitSecurityOwned([...defaults, mine], defaults);
    expect(r.principles).toContainEqual(mine);
    expect(r.ownedBySecurity).not.toContain("no_debug_routes");
  });
  test("--entropy applies it on the CLI after the root argument", () => {
    const out: string[] = [];
    expect(main([repo({}), "--entropy"], (s) => out.push(s))).toBe(0);
    const j = JSON.parse(out[0]);
    expect(j.ownedBySecurity).toContain("hardcoded_secrets");
    expect(j.principles.map((p: { id: string }) => p.id)).not.toContain(
      "hardcoded_secrets",
    );
  });
});
