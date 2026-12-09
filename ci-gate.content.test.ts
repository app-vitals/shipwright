/**
 * Content guard for the `CI` gate job in .github/workflows/ci.yml: the single
 * check branch protection requires. It must need every other job in the file
 * (Helm included) and accept only success or skipped.
 *
 * Lives at the repo root because `bun test` never walks dot-directories.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);

type Job = {
  name?: string;
  if?: string;
  needs?: string | string[];
  uses?: string;
  steps?: { run?: string }[];
};
type Workflow = { jobs: Record<string, Job> };

const wf = Bun.YAML.parse(
  readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"),
) as Workflow;
const gateId = Object.keys(wf.jobs).find((k) => wf.jobs[k].name === "CI");

describe("ci.yml CI gate job", () => {
  it("exists, named CI, and runs always()", () => {
    expect(gateId).toBeDefined();
    expect(wf.jobs[gateId as string].if).toBe("always()");
  });

  it("needs every other job in ci.yml", () => {
    const needs = [wf.jobs[gateId as string].needs ?? []].flat();
    const others = Object.keys(wf.jobs).filter((k) => k !== gateId);
    expect([...needs].sort()).toEqual([...others].sort());
  });

  it("includes the Helm jobs via the called helm.yml workflow", () => {
    expect(wf.jobs.helm.uses).toBe("./.github/workflows/helm.yml");
    expect(wf.jobs.helm.if).toContain("always()");
    expect(wf.jobs.helm.if).toContain("needs.changes.result != 'success'");
  });

  it("accepts only success or skipped", () => {
    const run = (wf.jobs[gateId as string].steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    expect(run).toContain('.value.result != "success"');
    expect(run).toContain('.value.result != "skipped"');
    expect(run).toContain("exit 1");
    expect(run).not.toMatch(/"(failure|cancelled)"/);
  });
});
