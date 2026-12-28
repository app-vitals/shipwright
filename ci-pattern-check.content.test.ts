/**
 * Content guard for the pattern-check step in the `ci` job of
 * .github/workflows/ci.yml. The step must run inside the existing required job
 * (no new check name, no new job), after the private-terms step, with no
 * secrets, no `if` and no continue-on-error.
 *
 * Lives at the repo root because `bun test` never walks dot-directories.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);
const COMMAND =
  "bun scripts/pattern-check-ci.ts --repo . --defaults plugins/shipwright/references/patterns";

type Step = {
  name?: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
  "continue-on-error"?: boolean | string;
};
type Job = { name?: string; needs?: string | string[]; steps?: Step[] };
type Workflow = { jobs: Record<string, Job> };

const wf = Bun.YAML.parse(
  readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"),
) as Workflow;
const ciJob = wf.jobs.ci;
const steps = ciJob.steps ?? [];
const idx = steps.findIndex((s) => s.name === "Pattern check");
const step = steps[idx];

describe("ci.yml pattern-check step", () => {
  it("is a step in the existing required job ci (lint / typecheck / test)", () => {
    expect(ciJob.name).toBe("lint / typecheck / test");
    expect(idx).toBeGreaterThanOrEqual(0);
    const hits = Object.entries(wf.jobs).filter(([, j]) =>
      (j.steps ?? []).some((s) => (s.run ?? "").includes("pattern-check-ci")),
    );
    expect(hits.map(([id]) => id)).toEqual(["ci"]);
  });

  it("runs the exact command with the shipwright defaults", () => {
    expect((step.run ?? "").trim()).toBe(COMMAND);
  });

  it("runs after the private-terms step", () => {
    const priv = steps.findIndex((s) => s.name === "Check private terms");
    expect(priv).toBeGreaterThanOrEqual(0);
    expect(idx).toBeGreaterThan(priv);
  });

  it("is unconditional: no if, no continue-on-error", () => {
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
  });

  it("uses no secrets and no env", () => {
    expect(step.env).toBeUndefined();
    expect(JSON.stringify(step)).not.toContain("secrets.");
  });

  it("adds no new job and no new required check name", () => {
    const names = Object.values(wf.jobs).map((j) => j.name ?? "");
    expect(names.filter((n) => /pattern/i.test(n))).toEqual([]);
  });

  it("the CI gate job still lists ci in its needs", () => {
    const gate = Object.values(wf.jobs).find((j) => j.name === "CI");
    expect([gate?.needs ?? []].flat()).toContain("ci");
  });
});
