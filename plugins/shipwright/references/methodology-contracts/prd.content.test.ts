import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REFERENCE_PATH = join(import.meta.dir, "prd.md");

let content: string;

beforeAll(() => {
  if (existsSync(REFERENCE_PATH)) {
    content = readFileSync(REFERENCE_PATH, "utf-8");
  } else {
    content = "";
  }
});

describe("prd.md — file exists and has content", () => {
  it("file exists", () => {
    expect(existsSync(REFERENCE_PATH)).toBe(true);
  });

  it("is non-empty", () => {
    expect(content.length).toBeGreaterThan(200);
  });
});

describe("prd.md — framed as an implementation-agnostic interface contract", () => {
  it("frames the contract as applying to any prd-phase subagent, not just one built-in implementation exclusively", () => {
    expect(content.toLowerCase()).toMatch(/any (?:prd-phase )?subagent|custom subagent/);
  });

  it("references prd.md (skills/prd/SKILL.md) or reference implementation as the reference", () => {
    expect(content).toMatch(/commands\/prd\.md|reference implementation/);
  });
});

describe("prd.md — key contract characteristics", () => {
  it("documents that prd has no task-store writes (unlike other phases)", () => {
    expect(content.toLowerCase()).toMatch(/task.?store|task store/);
    expect(content.toLowerCase()).toMatch(/(?:never|no|without|no.*writes|does not).*(?:write|touch|write)/);
  });

  it("documents that prd is not loop-dispatched (human-invoked only)", () => {
    expect(content.toLowerCase()).toMatch(/loop.?dispatched|loop-orchestrator|human-invok|manual|direct|explicit/);
  });

  it("documents the output location planning/{session}/PRODUCT-SPEC.md", () => {
    expect(content).toContain("planning/");
    expect(content).toContain("PRODUCT-SPEC.md");
  });

  it("references the product-spec-template.md template", () => {
    expect(content).toContain("product-spec-template.md");
  });
});

describe("prd.md — output section details", () => {
  it("documents required section headings from the template (Overview, Problem Statement, etc.)", () => {
    expect(content).toContain("Overview");
    expect(content).toContain("Problem Statement");
    expect(content).toContain("Users & Context");
    expect(content).toContain("Features");
    expect(content).toContain("Technical Constraints");
    expect(content).toContain("Scope");
    expect(content).toContain("Priorities & Sequence");
    expect(content).toContain("Testing Strategy");
  });

  it("documents Resolved Decisions as part of the output contract", () => {
    expect(content).toContain("Resolved Decisions");
  });

  it("documents Acceptance Criteria quality requirement (testable checkboxes)", () => {
    expect(content).toContain("Acceptance Criteria");
    expect(content.toLowerCase()).toMatch(/(?:checkbox|testable|observable|specific|verifiable)/);
  });

  it("documents Success Criteria as part of the output", () => {
    expect(content).toContain("Success Criteria");
  });

  it("documents that the file is consumed by /plan-session (downstream integration point)", () => {
    expect(content).toMatch(/plan-session|\/plan-session/);
  });
});

describe("prd.md — scope section", () => {
  it("has a Scope section", () => {
    expect(content).toMatch(/^##\s+Scope/m);
  });

  it("clarifies scope covers only the output-artifact shape, not the discovery process", () => {
    expect(content.toLowerCase()).toMatch(/(?:output|artifact|shape)|(?:discovery|process)/);
  });
});

describe("prd.md — quality bar details", () => {
  it("requires at least one automated-verification criterion per feature", () => {
    expect(content).toContain(
      "At least one criterion per feature must map to automated verification",
    );
  });

  it("cites the reference implementation's no-TBD rule by its real location (Phase 1, Q8)", () => {
    expect(content).toContain("Phase 1 (Q8)");
    expect(content).not.toContain("Phase 8");
  });
});

describe("prd.md — numbered specs, repos, owner (PLU-3.2)", () => {
  const inputs = () =>
    content.slice(content.indexOf("## Inputs"), content.indexOf("## Output"));

  it("lists specPath, specNumber, repos and owner as inputs", () => {
    const section = inputs();
    for (const name of ["specPath", "specNumber", "repos", "owner"]) {
      expect(section).toContain(`**\`${name}\`**`);
    }
  });

  it("documents numbered output with the legacy PRODUCT-SPEC.md as spec 1", () => {
    expect(content).toContain("planning/{session}/SPEC-{NNNN}.md");
    expect(content).toMatch(/legacy `PRODUCT-SPEC\.md` is spec 1/);
    expect(content).toContain("SPEC-0002.md");
  });

  it("lists the Repos line as a required section", () => {
    const required = content.slice(
      content.indexOf("**Required sections**"),
      content.indexOf("**Quality bar**"),
    );
    expect(required).toContain("**Repos**");
    expect(required.toLowerCase()).toContain("required");
  });

  it("never lets the owner into the file", () => {
    expect(content.toLowerCase()).toMatch(/never write it into the file/);
  });
});
