import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DEV_COMMAND_MD_PATH = join(import.meta.dir, "dev-command.md");

let content: string;

beforeAll(() => {
  content = readFileSync(DEV_COMMAND_MD_PATH, "utf-8");
});

describe("dev-command.md — structure", () => {
  it("declares a required task-id argument", () => {
    expect(content).toContain('argument-hint: "<task-id>"');
    expect(content).toMatch(/`task-id` is \*\*required\*\*/);
  });

  it("documents the fetch and claim steps", () => {
    expect(content).toContain("GET $SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}");
    expect(content).toContain("POST /tasks/{id}/claim");
    expect(content).toContain("task-lifecycle.md");
  });

  it("runs the description verbatim, single or chained", () => {
    expect(content).toMatch(/verbatim/i);
    expect(content).toMatch(/Single command/);
    expect(content).toMatch(/Chained commands/);
  });

  it("links the non-retryable failure guard instead of duplicating it", () => {
    expect(content).toContain("non-retryable-failures.md");
    expect(content).not.toContain("## Retryable vs non-retryable");
  });

  it("completes the task via POST /tasks/{id}/complete and prints DONE", () => {
    expect(content).toContain("POST /tasks/{id}/complete");
    expect(content).toContain("DONE: {id}");
  });
});

describe("dev-command.md — no code-delivery steps", () => {
  it.each([
    "worktree",
    "toolchain",
    "build",
    "pull request",
    "gh pr",
    "git push",
  ])("does not mention %s", (term) => {
    expect(content.toLowerCase()).not.toContain(term);
  });

  it("has no PR step", () => {
    expect(content).not.toMatch(/\bPR\b/);
  });
});
