import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const content = readFileSync(join(import.meta.dir, "finding-verifier.md"), "utf-8");

describe("finding-verifier sibling repo inputs (review-sibling-repos-3.1)", () => {
  it("documents the optional siblingReposPath and repoVisibility inputs", () => {
    expect(content).toContain("(Optional) `siblingReposPath`");
    expect(content).toContain("(Optional) `repoVisibility`");
  });

  it("reads listed siblings to check the other side, never unlisted ones", () => {
    expect(content).toContain("check the other side of a finding");
    expect(content).toContain("Never read an unlisted sibling");
  });

  it("keeps private sibling details out of evidence under the public rule", () => {
    expect(content).toContain("never copy a `private` sibling's name, path, commit or code into your `evidence`");
  });

  it("stays read-only", () => {
    expect(content).toContain("tools: Glob, Grep, LS, Read");
  });
});

describe("finding-verifier criteria coverage (one-shot-evidence-7.1)", () => {
  it("documents the optional taskText input; absent means no linked task", () => {
    expect(content).toContain("(Optional) `taskText`");
    expect(content).toContain("Absent means the PR has no linked task");
  });

  it("returns criteriaCoverage per verdict with the three values", () => {
    expect(content).toContain('"criteriaCoverage": "named"');
    for (const v of ["`named`", "`not_named`", "`no_task`"]) {
      expect(content).toContain(v);
    }
  });

  it("labels it a judgment that never affects substantiated", () => {
    expect(content).toContain("It is a judgment, not a measurement");
    expect(content).toContain("it never affects `substantiated`");
  });

  it("leaves the existing output fields and substantiated rules unchanged", () => {
    expect(content).toContain(
      '{ "index": 0, "substantiated": true, "evidence": "short reason, citing file:line", "criteriaCoverage": "named" }',
    );
    expect(content).toContain("Mark `substantiated: true` if the evidence is there, or if you are unsure.");
    expect(content).toContain("When in doubt, `substantiated: true`.");
    expect(content).toContain("Never add new findings. Never change a finding's severity, confidence, title, or text.");
    expect(content).toContain("Return exactly one verdict per input finding, keyed by its `index`.");
  });
});
