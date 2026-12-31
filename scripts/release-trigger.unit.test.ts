/**
 * The semver jobs in release.yml check out workflow_run's head commit and then
 * build, push and tag it, so they may only run for a push to this repository's
 * main branch. A pull request from a fork can use a branch named `main`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const workflow = Bun.YAML.parse(
  readFileSync(
    join(import.meta.dir, "../.github/workflows/release.yml"),
    "utf8",
  ),
) as { jobs: Record<string, { if?: string; needs?: string | string[] }> };

describe("release.yml semver jobs", () => {
  test("filter runs only for successful push CI on this repository's main", () => {
    const condition = workflow.jobs.filter?.if ?? "";
    expect(condition).not.toContain("||");
    expect(condition.split("&&").map((c) => c.trim())).toEqual([
      "github.event_name == 'workflow_run'",
      "github.event.workflow_run.conclusion == 'success'",
      "github.event.workflow_run.event == 'push'",
      "github.event.workflow_run.head_branch == 'main'",
      "github.event.workflow_run.head_repository.full_name == github.repository",
    ]);
  });

  test("release is gated on filter", () => {
    expect(workflow.jobs.release?.needs).toBe("filter");
  });
});
