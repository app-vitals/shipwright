/**
 * Content guard for .github/workflows/ci.yml (AE-8.4): the CI integration tests
 * run through the `test:integration:env` script, which owns database creation,
 * migration and the test database URLs. The workflow must not repeat them.
 *
 * Lives at the repo root (not under .github/) because `bun test` never walks
 * dot-directories.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);

type Step = { name?: string; run?: string; env?: Record<string, string> };
type Job = { steps: Step[]; env?: Record<string, string> };
const text = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
const wf = Bun.YAML.parse(text) as { jobs: Record<string, Job> };
const taskfile = Bun.YAML.parse(
  readFileSync(join(ROOT, "Taskfile.yml"), "utf8"),
) as { tasks: Record<string, { cmds: string[] }> };
const job = wf.jobs.ci;
const step = job.steps.find((s) => s.name === "Integration tests");
const integrationCmds = taskfile.tasks["test:integration:ci"]?.cmds ?? [];

describe("ci.yml integration tests", () => {
  it("runs through the test:integration:ci task with DATABASE_URL set", () => {
    expect(step?.run).toBe("task test:integration:ci");
    expect(step?.env?.DATABASE_URL).toMatch(/^postgres:\/\/.*localhost:5432\//);
  });

  it("the task calls the test:integration:env script with coverage flags", () => {
    expect(integrationCmds).toHaveLength(1);
    expect(integrationCmds[0]).toContain("bun run test:integration:env");
    expect(integrationCmds[0]).toContain("--coverage");
    expect(integrationCmds[0]).toContain("--coverage-reporter=lcov");
  });

  it("does not repeat the database setup the script covers", () => {
    const jobText = JSON.stringify(job);
    expect(jobText).not.toContain("CREATE DATABASE");
    expect(jobText).not.toContain("prisma migrate deploy");
    expect(jobText).not.toMatch(/DATABASE_URL_(ADMIN|SHIPWRIGHT_[A-Z_]+)/);
    expect(job.env).toBeUndefined();
  });

  it("merges the integration lcov into the gated report", () => {
    const cmds = taskfile.tasks["test:coverage:ci"].cmds.join("\n");
    expect(cmds).toContain("merge-lcov.ts coverage/lcov.info");
    expect(cmds).toContain("coverage/integration/lcov.info");
    expect(cmds).toContain("check-coverage.ts");
    expect(cmds).toContain("--path-ignore-patterns='**/*.integration.test.ts'");
  });

  it("runs the integration step before the remaining tests", () => {
    const names = job.steps.map((s) => s.name);
    expect(names.indexOf("Integration tests")).toBeLessThan(
      names.indexOf("Test"),
    );
  });
});
