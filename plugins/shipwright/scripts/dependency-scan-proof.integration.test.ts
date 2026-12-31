/**
 * The `met` entry for the missing dependency scan, checked against a fake CI
 * client: the finding is waived only while the named scheduled job passes.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  decideDependencyScan,
  main,
  proposeDependencyScanEntry,
} from "./dependency-scan-proof.ts";
import type {
  GitHubActionsClient,
  WorkflowJob,
  WorkflowRun,
} from "./readiness-api-detectors.ts";
import { parseSuppressions } from "./suppressions.ts";

const REPO = "acme/widgets";
const FILE = ".shipwright/suppressions.yml";
const WORKFLOW = ".github/workflows/audit.yml";
const clock = { now: () => new Date("2026-11-28T00:00:00Z") };

const SCHEDULED = `on:
  schedule: [{ cron: "0 3 * * *" }]
  push: { branches: [main] }
jobs:
  audit:
    name: Dependency audit
    steps: [{ run: osv-scanner -r . }]
`;
const entry = (job = "audit", workflow = WORKFLOW) => `  - rule: posture
    match: { path: .github/workflows/dependency-scan.yml }
    status: met
    reason: CI audits the lockfiles nightly
    proof: { workflow: ${workflow}, job: ${job} }
    addedBy: someone
    date: 2026-01-01
`;
const MET = `suppressions:\n${entry()}`;

const run = (id: number, event = "schedule"): WorkflowRun => ({
  id,
  event,
  conclusion: "success",
});
const job = (conclusion: string, name = "Dependency audit"): WorkflowJob => ({
  name,
  conclusion,
});

/** A CI history; `jobs` is keyed by run id. */
function ci(
  runs: WorkflowRun[] = [run(1)],
  jobs: Record<number, WorkflowJob[]> = { 1: [job("success")] },
): GitHubActionsClient {
  return {
    getDefaultBranch: async () => "main",
    listCompletedRuns: async (_repo, _workflow, of) =>
      "branch" in of ? runs : [run(99, "pull_request")],
    listRunJobs: async (_repo, id) => jobs[id] ?? [job("success")],
    listMergedPulls: async () => ["abc123"],
  };
}

const down: GitHubActionsClient = {
  ...ci(),
  listCompletedRuns: async () => {
    throw new Error("GET workflow runs: HTTP 502");
  },
};

const decide = (files: Record<string, string>, github = ci()) =>
  decideDependencyScan({
    repo: REPO,
    reader: { listFiles: () => Object.keys(files), read: (p) => files[p] },
    github,
    clock,
  });
const repo = (workflow = SCHEDULED, suppressions = MET) => ({
  [WORKFLOW]: workflow,
  [FILE]: suppressions,
});

describe("decideDependencyScan", () => {
  it("waives the finding while the scheduled job passes, naming it", async () => {
    expect(await decide(repo())).toEqual({
      status: "waived",
      reason: `Dependency scanning is covered by job audit in ${WORKFLOW}; the patrol does not read its results.`,
    });
  });

  it("says nothing when there is no met entry", async () => {
    expect((await decide({ [WORKFLOW]: SCHEDULED })).status).toBe("none");
    const other = MET.replace("status: met", "status: false_positive");
    expect((await decide(repo(SCHEDULED, other))).status).toBe("none");
  });

  it("keeps the finding when the workflow has no schedule", async () => {
    for (const on of [
      "on: pull_request",
      "on: [push, pull_request]",
      "on:\n  pull_request:\n  push: { branches: [main] }",
    ]) {
      const got = await decide(
        repo(SCHEDULED.replace(/on:[\s\S]*?(?=jobs:)/, `${on}\n`)),
      );
      expect(got.status).toBe("report");
      expect(got.reason).toContain("has no schedule trigger");
    }
  });

  it("keeps the finding for a job that only ran on pull requests", async () => {
    const got = await decide(
      repo(),
      ci([run(2, "pull_request"), run(1)], { 1: [job("skipped")] }),
    );
    expect(got.status).toBe("report");
    expect(got.reason).toContain("has no completed run on main");
  });

  it("keeps the finding for a missing workflow or job", async () => {
    expect((await decide({ [FILE]: MET })).reason).toContain(
      "no such workflow file",
    );
    const got = await decide(repo(SCHEDULED, `suppressions:\n${entry("x")}`));
    expect(got.status).toBe("report");
    expect(got.reason).toContain("no such job");
  });

  it("keeps the finding when the latest default-branch run failed", async () => {
    const got = await decide(
      repo(),
      ci([run(2), run(1)], { 2: [job("failure")], 1: [job("success")] }),
    );
    expect(got.status).toBe("report");
    expect(got.reason).toContain("failed in its latest completed run on main");
  });

  it("is unknown when CI status cannot be read", async () => {
    const got = await decide(repo(), down);
    expect(got.status).toBe("unknown");
    expect(got.error).toContain("HTTP 502");
  });

  it("lets any passing entry cover, and an unreadable one outrank a failed one", async () => {
    const two = `suppressions:\n${entry("gone")}${entry()}`;
    expect((await decide(repo(SCHEDULED, two))).status).toBe("waived");
    expect((await decide(repo(SCHEDULED, two), down)).status).toBe("unknown");
  });

  it("throws on an invalid suppressions file", async () => {
    await expect(decide(repo(SCHEDULED, "suppressions: ["))).rejects.toThrow(
      FILE,
    );
  });
});

describe("proposeDependencyScanEntry", () => {
  const ctx = (github: GitHubActionsClient) => ({
    repo: REPO,
    reader: { listFiles: () => [WORKFLOW], read: () => SCHEDULED },
    github,
    clock,
  });
  const candidate = {
    reason: "CI audits the lockfiles nightly",
    proof: { workflow: WORKFLOW, job: "audit" },
  };

  it("returns an entry the parser accepts", async () => {
    const [got] = parseSuppressions(
      await proposeDependencyScanEntry(candidate, ctx(ci())),
    );
    expect(got).toEqual({
      rule: "posture",
      match: { path: ".github/workflows/dependency-scan.yml" },
      status: "met",
      reason: candidate.reason,
      proof: candidate.proof,
      addedBy: "security-fix",
      date: "2026-11-28",
    });
  });

  it("refuses a job whose proof does not hold or cannot be read", async () => {
    await expect(
      proposeDependencyScanEntry(
        candidate,
        ctx(ci([run(1)], { 1: [job("failure")] })),
      ),
    ).rejects.toThrow("failed");
    await expect(
      proposeDependencyScanEntry(candidate, ctx(down)),
    ).rejects.toThrow("could not be read");
  });
});

describe("main", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "dep-scan-proof-"));
    for (const [rel, content] of Object.entries(repo())) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), content);
    }
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const cli = async (argv: string[], github = ci()) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, {
      github,
      clock,
      log: (l) => out.push(l),
      error: (l) => err.push(l),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("prints the decision for a checkout", async () => {
    const got = await cli(["--repo", REPO, "--root", root]);
    expect(got.code).toBe(0);
    expect(JSON.parse(got.out).status).toBe("waived");
  });

  it("prints the entry to propose for a candidate job", async () => {
    const got = await cli([
      "--repo",
      REPO,
      "--root",
      root,
      "--workflow",
      WORKFLOW,
      "--job",
      "audit",
      "--reason",
      "CI audits the lockfiles nightly",
    ]);
    expect(got.code).toBe(0);
    expect(parseSuppressions(got.out)).toHaveLength(1);
  });

  it("exits 1 for a refused candidate and 3 when its CI status cannot be read", async () => {
    const candidate = ["--repo", REPO, "--root", root];
    candidate.push("--workflow", WORKFLOW, "--job", "audit", "--reason", "x");
    const failed = await cli(candidate, ci([run(1)], { 1: [job("failure")] }));
    expect(failed.code).toBe(1);
    const unread = await cli(candidate, down);
    expect(unread.code).toBe(3);
    expect(unread.out).toBe("");
    expect(unread.err).toContain("HTTP 502");
  });

  it("exits 2 on a usage error and 1 on an invalid suppressions file", async () => {
    expect((await cli(["--repo", REPO])).code).toBe(2);
    expect(
      (await cli(["--repo", REPO, "--root", root, "--job", "audit"])).code,
    ).toBe(2);
    writeFileSync(join(root, FILE), "suppressions: [");
    const bad = await cli(["--repo", REPO, "--root", root]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain(FILE);
  });
});
