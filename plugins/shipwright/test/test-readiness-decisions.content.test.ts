/**
 * test-readiness-decisions.yml content tests — TRD-1.1
 *
 * Verifies the repo-tracked test-readiness decisions registry
 * (.shipwright/test-readiness-decisions.yml) exists, documents its own entry
 * format, explains who maintains it and how `test-inventory`/`test-fix`
 * consume it, and carries real seeded entries — including the html-escape.ts
 * decision accepting indirect Playwright e2e coverage over a bun:test unit
 * file. Entries are read through the same loader the skills use.
 *
 * Content-assertion only: local file reads, no other I/O.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Decision, loadDecisions } from "../scripts/principles";

// plugins/shipwright/test/ → repo root
const repoRoot = resolve(import.meta.dir, "..", "..", "..");

const registryRel = join(".shipwright", "test-readiness-decisions.yml");
const registryPath = join(repoRoot, registryRel);

function readRegistry(): string {
  return readFileSync(registryPath, "utf8");
}

/** Leading `#` comment block of the YAML file (the doc-comment). */
function headerComment(): string {
  const lines = readRegistry().split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("#")) break;
    out.push(line);
  }
  return out.join("\n");
}

function findDecision(nameSubstring: string): Decision | undefined {
  return loadDecisions(repoRoot).decisions.find((d) =>
    d.name.includes(nameSubstring),
  );
}

// ── File exists and loads ───────────────────────────────────────────────────

describe("test-readiness-decisions.yml — file", () => {
  it(".shipwright/test-readiness-decisions.yml exists", () => {
    expect(existsSync(registryPath)).toBe(true);
  });

  it("the legacy .claude/shipwright/test-readiness-decisions.md is gone", () => {
    expect(
      existsSync(
        join(repoRoot, ".claude", "shipwright", "test-readiness-decisions.md"),
      ),
    ).toBe(false);
  });

  it("loadDecisions resolves the yml with no skipped entries or notices", () => {
    const r = loadDecisions(repoRoot);
    expect(r.source).toBe("shipwright");
    expect(r.path).toBe(registryRel);
    expect(r.skipped).toEqual([]);
    expect(r.notices).toEqual([]);
    expect(r.decisions.length).toBeGreaterThanOrEqual(2);
  });
});

// ── Top-of-file doc-comment explains maintenance and consumption ────────────

describe("test-readiness-decisions.yml — top-of-file doc-comment", () => {
  it("explains the registry is human-owned", () => {
    expect(headerComment().toLowerCase()).toContain("human");
  });

  it("mentions test-inventory as a consumer", () => {
    expect(headerComment()).toContain("test-inventory");
  });

  it("mentions test-fix as a consumer", () => {
    expect(headerComment()).toContain("test-fix");
  });

  it("explains agents never write the file", () => {
    expect(headerComment().toLowerCase()).toContain("never write");
  });
});

// ── Documented entry format ──────────────────────────────────────────────────

describe("test-readiness-decisions.yml — documented entry format", () => {
  for (const field of ["name", "item", "decision", "rationale", "revisit"]) {
    it(`documents the ${field} field`, () => {
      expect(headerComment()).toContain(field);
    });
  }
});

// ── Seeded entry: html-escape.ts indirect e2e coverage decision ─────────────

describe("test-readiness-decisions.yml — seeded html-escape.ts entry", () => {
  it("has an html-escape.ts entry", () => {
    expect(findDecision("html-escape.ts")).toBeDefined();
  });

  it("item mentions test-t-073-shipwright", () => {
    expect(findDecision("html-escape.ts")?.item).toContain(
      "test-t-073-shipwright",
    );
  });

  it("has all four fields populated in the same entry", () => {
    const d = findDecision("html-escape.ts");
    expect(d?.item).toBeTruthy();
    expect(d?.decision).toBeTruthy();
    expect(d?.rationale).toBeTruthy();
    expect(d?.revisit).toBeTruthy();
  });

  it("names the 3 matching spec files covering the call sites", () => {
    const d = findDecision("html-escape.ts");
    const text = `${d?.decision} ${d?.rationale}`;
    expect(text).toContain("compare.spec.ts");
    expect(text).toContain("self-hosted.spec.ts");
    expect(text).toContain("vs-devin.spec.ts");
  });

  it("rationale mentions site/ has no unit-test convention", () => {
    expect(findDecision("html-escape.ts")?.rationale?.toLowerCase()).toContain(
      "no unit-test convention",
    );
  });

  it("revisit condition names a concrete triggering event (4th call site or convention change)", () => {
    expect(findDecision("html-escape.ts")?.revisit?.toLowerCase()).toMatch(
      /4th call site/,
    );
  });
});
