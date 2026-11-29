import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const LEARNING_DREAMER_PATH = join(import.meta.dir, "learning-dreamer.md");

let content: string;
let normalized: string;
let miningTable: string;
let routingSection: string;
let outputSection: string;
let flushSection: string;

function extractSection(text: string, startHeading: string, endHeading: string): string {
  const startIdx = text.indexOf(startHeading);
  const endIdx = text.indexOf(endHeading, startIdx + startHeading.length);
  if (startIdx === -1 || endIdx === -1 || startIdx >= endIdx) return "";
  return text.slice(startIdx, endIdx);
}

beforeAll(() => {
  content = readFileSync(LEARNING_DREAMER_PATH, "utf-8");
  normalized = content.replace(/\s+/g, " ");
  miningTable = extractSection(content, "## What to mine for", "## The gate");
  routingSection = extractSection(content, "## Routing", "## Output");
  outputSection = extractSection(content, "## Output", "## Flushing the Harness TODO queue");
  flushSection = extractSection(content, "## Flushing the Harness TODO queue", "## Anti-patterns");
});

describe("learning-dreamer.md — model and retired surfaces", () => {
  it("uses model: opus", () => {
    expect(content).toMatch(/^model: opus$/m);
    expect(content).not.toMatch(/^model: haiku$/m);
  });

  it("no longer mentions the review file, apply/review flags, or memory routing", () => {
    expect(content).not.toContain("LEARNINGS-REVIEW.md");
    expect(content).not.toContain("LEARNINGS-APPLIED.md");
    expect(content).not.toContain("LEARNINGS.md");
    expect(content).not.toContain("--review");
    expect(content).not.toContain("--apply");
    expect(content).not.toContain("## Memory");
    expect(content).not.toContain("type: user");
  });

  it("mining table has no person/agent row", () => {
    expect(miningTable).not.toBe("");
    expect(miningTable).not.toMatch(/specific person/i);
  });
});

describe("learning-dreamer.md — routing contract", () => {
  it("states the destination order: skill/plugin, repo CLAUDE.md, repo docs, local last", () => {
    const iSkill = routingSection.indexOf("skill or plugin");
    const iClaude = routingSection.indexOf("repo `CLAUDE.md`");
    const iDocs = routingSection.indexOf("repo `docs/*.md`");
    const iLocal = routingSection.indexOf("Truly local");
    expect(iSkill).toBeGreaterThan(-1);
    expect(iClaude).toBeGreaterThan(iSkill);
    expect(iDocs).toBeGreaterThan(iClaude);
    expect(iLocal).toBeGreaterThan(iDocs);
  });

  it("requires justifying rejection of a/b/c before choosing local", () => {
    expect(normalize(routingSection)).toContain("why each of a, b and c was rejected");
    expect(outputSection).toContain("local_justification");
  });

  it("sets a higher evidence bar for plugin/skill than repo CLAUDE.md/docs", () => {
    expect(routingSection).toContain("≥4 sessions across ≥2 distinct days");
    expect(routingSection).toContain("≥2–3 sessions");
  });

  it("drops sub-bar plugin/skill candidates with no task and no ledger", () => {
    const n = normalize(routingSection);
    expect(n).toContain("dropped for this run");
    expect(n).toContain("no task");
    expect(n).toContain("no ledger");
  });

  it("defines auto and review routes with a needs-review question", () => {
    expect(routingSection).toContain("`auto`");
    expect(routingSection).toContain("`review`");
    expect(routingSection).toContain("needs-review:");
  });
});

describe("learning-dreamer.md — output schema", () => {
  it("documents a JSON array with every field the task builder consumes", () => {
    expect(outputSection).toContain("JSON array");
    for (const field of ["kind", "repo", "file", "change", "evidence", "route", "needs_review"]) {
      expect(outputSection).toContain(`"${field}"`);
    }
  });

  it("documents the example as valid JSON", () => {
    const m = outputSection.match(/```json\n([\s\S]*?)```/);
    expect(m).not.toBeNull();
    const parsed = JSON.parse(m![1]);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0].repo).toMatch(/^[^/]+\/[^/]+$/);
  });

  it("keeps pruning routed the same way", () => {
    expect(normalized).toContain("Pruning");
    expect(outputSection).toContain("prune");
  });
});

describe("learning-dreamer.md — Harness flush respects the JSON-only output contract", () => {
  it("does not ask for a free-text flush report in the output summary", () => {
    expect(flushSection).not.toBe("");
    const n = normalize(flushSection);
    expect(n).not.toContain("output summary");
    expect(n).not.toMatch(/Report and clear/);
  });

  it("keeps the final answer the JSON array on flush runs", () => {
    const n = normalize(flushSection);
    expect(n).toContain("Do **not** add a prose summary");
    expect(n).toContain("stays the JSON array defined in [Output](#output)");
    expect(normalize(outputSection)).toContain("flush results are never reported in the final answer");
  });
});

function normalize(s: string): string {
  return s.replace(/\s+/g, " ");
}
