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
