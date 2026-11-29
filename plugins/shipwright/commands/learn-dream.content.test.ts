import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

let content: string;
let normalized: string;
let flushSection: string;

function extractSection(
  text: string,
  startHeading: string,
  endHeading: string,
): string {
  const startIdx = text.indexOf(startHeading);
  const endIdx = text.indexOf(endHeading, startIdx + startHeading.length);
  if (startIdx === -1 || endIdx === -1 || startIdx >= endIdx) return "";
  return text.slice(startIdx, endIdx);
}

beforeAll(() => {
  content = readFileSync(join(import.meta.dir, "learn-dream.md"), "utf-8");
  normalized = content.replace(/\s+/g, " ");
  flushSection = extractSection(
    content,
    "## Flushing the Harness TODO queue",
    "## Scheduling",
  );
});

describe("learn-dream.md — retired surfaces", () => {
  it("has no review/apply modes, review file or last-run file", () => {
    expect(content).not.toContain("--review");
    expect(content).not.toContain("--apply");
    expect(content).not.toContain("LEARNINGS-REVIEW.md");
    expect(content).not.toContain("learn-dream-last-run.json");
    expect(content).not.toContain("--repo");
  });
});

describe("learn-dream.md — flow", () => {
  it("defaults --since to 14d", () => {
    expect(content).toMatch(/argument-hint:.*--since/);
    expect(normalized).toMatch(/default[^.]*14d|14d[^.]*default/i);
    expect(content).not.toMatch(/last 24h/i);
  });

  it("dispatches the learning-dreamer agent", () => {
    expect(content).toContain("learning-dreamer");
  });

  it("routes candidates through the task builder and bulk endpoint", () => {
    expect(content).toContain("learn-dream-tasks.ts");
    expect(content).toContain("/tasks/bulk");
    expect(content).toContain("SHIPWRIGHT_TASK_STORE_TOKEN");
  });

  it("posts only emitted tasks; invalid and unroutable are never queued", () => {
    expect(normalized).toMatch(/only the `tasks`/i);
    expect(normalized).toMatch(
      /`invalid`[^.]*never[^.]*(queued|posted)|never[^.]*(queue|post)[^.]*`invalid`/i,
    );
    expect(normalized).toMatch(
      /`unroutable`[^.]*never[^.]*(queued|posted)|never[^.]*(queue|post)[^.]*`unroutable`/i,
    );
  });

  it("has no hand-written task JSON", () => {
    expect(content).not.toMatch(/"status":\s*"pending"/);
    expect(content).not.toMatch(/"hitl"/);
    expect(content).not.toMatch(/```json/);
  });

  it("confines local edits to the agent workspace and lists them in the summary", () => {
    expect(normalized).toMatch(/agent workspace/i);
    expect(normalized).toMatch(/CLAUDE\.local\.md/);
    expect(normalized).toMatch(
      /nothing is ever applied to a repo checkout without a PR/i,
    );
    expect(normalized).toMatch(
      /local edits?[^.]*summary|summary[^.]*local edits?/i,
    );
  });

  it("summary covers queued, invalid, unroutable, dropped and deduped", () => {
    for (const w of [
      "auto",
      "review",
      "invalid",
      "unroutable",
      "dropped",
      "deduped",
    ]) {
      expect(normalized.toLowerCase()).toContain(w);
    }
  });

  it("keeps the no-manual-anchor precheck substance", () => {
    expect(content).toContain("check-learn-dream.ts");
    expect(content).toContain("completedAt");
  });
});

describe("learn-dream.md — Harness TODO flush", () => {
  it("exists and uses the same routing", () => {
    expect(flushSection).not.toBe("");
    expect(flushSection).toContain("learn-dream-tasks.ts");
    expect(flushSection).toMatch(/unroutable/);
    expect(flushSection).toMatch(
      /removed? from `# Harness TODO`|remove[^.]*`# Harness TODO`/i,
    );
  });

  it("creates no branchless hitl tasks and overrides the agent's older wording", () => {
    expect(flushSection).toMatch(/no branchless/i);
    expect(flushSection).toMatch(/overrides/i);
  });
});
