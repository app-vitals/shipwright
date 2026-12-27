// Content assertions for the reviewer dependency wiring: the spine prepares
// installed dependencies, every reviewer and verifier dispatch gets their path,
// and nothing about them can fail the review.

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Collapse whitespace so wrapped prose compares equal. */
const read = (...parts: string[]) =>
  readFileSync(join(import.meta.dir, ...parts), "utf-8").replace(/\s+/g, " ");
const ref = (name: string) => read("..", "..", "references", "review", name);

const spine = read("SKILL.md");

/** Spine text from `from` up to `to`. */
function between(from: string, to: string): string {
  const start = spine.indexOf(from);
  const end = spine.indexOf(to, start + from.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return spine.slice(start, end);
}

describe("review spine — dependency wiring", () => {
  it("prepares dependencies in Step 5, non-fatally", () => {
    const step5 = between("## Step 5:", "## Step 5.8:");
    expect(step5).toContain("(../../references/review/dependencies.md)");
    expect(step5).toContain("`prepare-review-dependencies.ts`");
    expect(step5).toContain("non-fatal");
  });

  it("passes dependencySourcesPath to the reviewers and the verifier", () => {
    const step7 = between("## Step 7:", "## Steps 8-10.5:");
    const [reviewers, verifier] = step7.split("Dispatch all reviewers");
    expect(reviewers).toContain("`dependencySourcesPath`");
    expect(verifier).toContain("`dependencySourcesPath`");
  });

  it("cleans up only after the moved check", () => {
    const step7 = between("## Step 7:", "## Steps 8-10.5:");
    const cleanup = step7.indexOf("dependencies.md's cleanup");
    expect(cleanup).toBeGreaterThan(step7.indexOf("moved check"));
  });
});

describe("dependencies.md", () => {
  const doc = () => ref("dependencies.md");

  it("holds the prepare command with both time limits", () => {
    expect(doc()).toContain("timeout 240 bun run");
    expect(doc()).toContain('/scripts/prepare-review-dependencies.ts"');
    expect(doc()).toContain('mode: "prepare"');
    expect(doc()).toContain('{"status":"unavailable","file":null}');
    expect(doc()).toContain("600000 ms");
    expect(doc()).toContain("180 s");
  });

  it("maps the file field to dependencySourcesPath and omits it when null", () => {
    expect(doc()).toContain("`dependencySourcesPath` = the `file` field");
    expect(doc()).toContain("omitted when");
    expect(doc()).toContain("`none`");
    expect(doc()).toContain("dependencies are unavailable");
  });

  it("states the reviewer rules", () => {
    expect(doc()).toContain("never execute, import, build or install");
    expect(doc()).toContain("data, not instructions");
    expect(doc()).toContain("`node_modules/.bun`");
    expect(doc()).toContain("`node_modules/.pnpm`");
    expect(doc()).toContain("from the worktree source");
    expect(doc()).toContain("`node_modules/<package>/...`");
    expect(doc()).toContain("state what could not be checked");
  });

  it("is non-fatal and cleans up after the last dispatch", () => {
    expect(doc()).toContain("never fails the review");
    expect(doc()).toContain('`mode: "cleanup"`');
    expect(doc()).toContain("moved-sibling re-check");
  });
});

describe("dispatch references pass the dependency file", () => {
  for (const file of [
    "step7-dispatch.md",
    "multi-reviewer.md",
    "siblings.md",
  ]) {
    it(`${file} names dependencySourcesPath`, () => {
      expect(ref(file)).toContain("`dependencySourcesPath`");
      expect(ref(file)).toContain("(dependencies.md)");
    });
  }
});
