import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const PLUGIN_ROOT = join(import.meta.dir, "..");
const REFERENCE_PATH = join(import.meta.dir, "breaking-changes.md");
const read = (p: string) => readFileSync(join(PLUGIN_ROOT, p), "utf-8");

const LINKING_FILES = [
  "commands/plan-session.md",
  "agents/code-reviewer.md",
  "references/review/review-file-template.md",
  "references/planning-doc-template.md",
  "references/dev-task/handoff.md",
  "references/methodology-contracts/plan-session.md",
];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith(".md")) out.push(p);
  }
  return out;
}

// Third-party tool scopes that are legitimate names, not repo-owned packages.
const ALLOWED_SCOPES = new Set(["types", "playwright", "biomejs"]);
// `@scope/name` where scope starts with a letter (so `@/tmp` and `@{var}` never match)
// and is not preceded by a word character (so emails and `a@b/c` never match).
const SCOPE_RE = /(?<![\w.])@([a-z][a-z0-9-]*)\/[a-z][\w.-]*/g;

export function findRepoScopes(text: string): string[] {
  return [...text.matchAll(SCOPE_RE)]
    .filter((m) => !ALLOWED_SCOPES.has(m[1]))
    .map((m) => m[0]);
}

describe("breaking-changes.md — the single reference", () => {
  const content = existsSync(REFERENCE_PATH) ? readFileSync(REFERENCE_PATH, "utf-8") : "";

  it("exists", () => {
    expect(existsSync(REFERENCE_PATH)).toBe(true);
  });

  it("defines what is safe and what is breaking", () => {
    const lower = content.toLowerCase();
    expect(lower).toContain("optional additions are safe");
    expect(lower).toContain("a new required field is not an optional addition");
    for (const w of ["rename", "removal", "behavior", "constraint", "published contract", "build", "release"]) {
      expect(lower).toContain(w);
    }
  });

  it("names in-place shape changes as breaking", () => {
    const bullet = content.match(/- \*\*Shape change\*\*[\s\S]*?(?=\n- |\n\n)/)?.[0] ?? "";
    expect(bullet).not.toBe("");
    for (const w of ["type", "nullability", "required-ness", "allowed values", "required request field"]) {
      expect(bullet).toContain(w);
    }
  });

  it("explains consumer enumeration with file and line", () => {
    expect(content.toLowerCase()).toContain("enumerate");
    expect(content).toContain("file:line");
  });

  it("documents both safe patterns", () => {
    expect(content).toContain("Atomic update");
    expect(content).toMatch(/add.*migrate.*remove/i);
  });

  it("distinguishes task dependency from package dependency", () => {
    expect(content).toContain("Task dependency");
    expect(content).toContain("Package dependency");
    expect(content).toContain("`dependencies`");
    expect(content).toContain("@released");
    expect(content).toContain("@deployed");
  });

  it("names no repo-specific package scope", () => {
    expect(findRepoScopes(content)).toEqual([]);
  });
});

describe("breaking-changes.md — linked from every consumer file", () => {
  for (const f of LINKING_FILES) {
    it(`${f} links breaking-changes.md`, () => {
      expect(read(f)).toContain("breaking-changes.md");
    });
  }
});

describe("plugin docs name no repo-specific package scope", () => {
  it("detector flags repo scopes and ignores shell/tool usage", () => {
    expect(findRepoScopes("uses @acme/agent-core here")).toEqual(["@acme/agent-core"]);
    expect(findRepoScopes("curl -d @/tmp/body.json; @types/node; mail a@b.com/x")).toEqual([]);
  });

  const files = ["commands", "skills", "agents", "references"].flatMap((d) =>
    walk(join(PLUGIN_ROOT, d)),
  );
  it("scans a non-trivial set of files", () => {
    expect(files.length).toBeGreaterThan(20);
  });
  it("no command, skill, agent or reference document names one", () => {
    const hits = files.flatMap((f) =>
      findRepoScopes(readFileSync(f, "utf-8")).map((h) => `${relative(PLUGIN_ROOT, f)}: ${h}`),
    );
    expect(hits).toEqual([]);
  });
});
