import { describe, expect, it } from "bun:test";
import {
  decideEnvironmentChecks,
  type EnvDecision,
} from "./environments-decisions.ts";
import type {
  GitHubActionsClient,
  WorkflowJob,
  WorkflowRun,
} from "./readiness-api-detectors.ts";

const WORKFLOW = ".github/workflows/ci.yml";
const CI = `on: [push, pull_request]
jobs:
  e2e:
    steps: []
`;
const MET = `suppressions:
  - rule: environment
    match: { check: preview-environment }
    status: met
    reason: CI boots the app and runs the browser tests
    proof: { workflow: ${WORKFLOW}, job: e2e }
    addedBy: someone
    date: 2026-01-01
`;
const waiver = (extra: string) => `  - rule: environment
    match: { check: preview-environment }
    ${extra}
    reason: no app
    addedBy: someone
    date: 2026-01-01
`;

const run = (id: number, over: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id,
  event: "push",
  conclusion: "success",
  ...over,
});
const job = (conclusion: string | null, name = "e2e"): WorkflowJob => ({
  name,
  conclusion,
});

function github(o: {
  main?: WorkflowRun[];
  pulls?: Record<string, WorkflowRun[]>;
  jobs?: Record<number, WorkflowJob[]>;
}): GitHubActionsClient {
  return {
    getDefaultBranch: async () => "main",
    listCompletedRuns: async (_repo, _workflow, of) =>
      "branch" in of ? (o.main ?? []) : (o.pulls?.[of.headSha] ?? []),
    listRunJobs: async (_repo, id) => o.jobs?.[id] ?? [],
    listMergedPulls: async () => Object.keys(o.pulls ?? {}),
  };
}

async function decide(
  client: GitHubActionsClient,
  files: Record<string, string> = {},
): Promise<EnvDecision | undefined> {
  const all: Record<string, string> = {
    "package.json": "{}",
    ".shipwright/suppressions.yml": MET,
    [WORKFLOW]: CI,
    ...files,
  };
  const decisions = await decideEnvironmentChecks({
    repo: "acme/widgets",
    reader: { listFiles: () => Object.keys(all), read: (p) => all[p] },
    clock: { now: () => new Date("2026-11-28T00:00:00Z") },
    github: client,
  });
  return decisions.get("preview-environment");
}

const passing = github({ main: [run(1)], jobs: { 1: [job("success")] } });
const noCalls: GitHubActionsClient = {
  getDefaultBranch: () => Promise.reject(new Error("unexpected call")),
  listCompletedRuns: () => Promise.reject(new Error("unexpected call")),
  listRunJobs: () => Promise.reject(new Error("unexpected call")),
  listMergedPulls: () => Promise.reject(new Error("unexpected call")),
};

describe("decideEnvironmentChecks: the workflow file", () => {
  it("passes and says how the goal is met and which job proves it", async () => {
    expect(await decide(passing)).toEqual({
      result: "pass",
      reason:
        "CI boots the app and runs the browser tests (proven by job e2e in .github/workflows/ci.yml)",
    });
  });

  for (const [name, on] of [
    ["a string", "on: pull_request"],
    ["a mapping without options", "on:\n  pull_request:\n  push:"],
    ["a mapping with types", "on:\n  pull_request:\n    types: [opened]"],
    ["a quoted key", '"on": [pull_request]'],
  ]) {
    it(`accepts a pull request trigger written as ${name}`, async () => {
      const d = await decide(passing, {
        [WORKFLOW]: CI.replace("on: [push, pull_request]", on),
      });
      expect(d?.result).toBe("pass");
    });
  }

  const broken: [string, Record<string, string>, RegExp][] = [
    ["the workflow is gone", { [WORKFLOW]: "" }, /no such workflow file/],
    [
      "the job is gone",
      { [WORKFLOW]: CI.replace("e2e:", "unit:") },
      /no such job/,
    ],
    [
      "the pull request trigger is dropped",
      { [WORKFLOW]: CI.replace(", pull_request", "") },
      /does not run on pull requests/,
    ],
    [
      "it only runs on pull_request_target",
      { [WORKFLOW]: CI.replace("pull_request", "pull_request_target") },
      /does not run on pull requests/,
    ],
    [
      "it only runs when a pull request closes",
      {
        [WORKFLOW]: CI.replace(
          "on: [push, pull_request]",
          "on:\n  pull_request:\n    types: [closed]",
        ),
      },
      /does not run on pull requests/,
    ],
    ["the workflow is not YAML", { [WORKFLOW]: "on: [" }, /not valid YAML/],
    [
      "the job name is only an expression",
      {
        [WORKFLOW]: CI.replace("steps: []", `name: \${{ matrix.suite }}`),
      },
      /only an expression/,
    ],
  ];
  for (const [name, files, why] of broken) {
    it(`fails naming the job, without asking GitHub, when ${name}`, async () => {
      const d = await decide(noCalls, files);
      expect(d?.result).toBe("fail");
      expect(d?.reason).toContain(`job e2e in ${WORKFLOW}`);
      expect(d?.reason).toMatch(why);
    });
  }
});

describe("decideEnvironmentChecks: the job's latest run", () => {
  it("judges the job, not the workflow", async () => {
    const jobs = (e2e: string, unit: string) => ({
      1: [job(e2e), job(unit, "unit")],
    });
    const failedRun = [run(1, { conclusion: "failure" })];
    expect(
      (
        await decide(
          github({ main: failedRun, jobs: jobs("success", "failure") }),
        )
      )?.result,
    ).toBe("pass");
    const d = await decide(
      github({ main: failedRun, jobs: jobs("failure", "success") }),
    );
    expect(d?.result).toBe("fail");
    expect(d?.reason).toContain("job e2e in .github/workflows/ci.yml failed");
    expect(d?.reason).toContain("on main");
  });

  it("uses the newest result, passing over cancelled and skipped jobs", async () => {
    const main = [run(3), run(2), run(1)];
    const at = (newest: string, middle: string) =>
      decide(
        github({
          main,
          jobs: { 3: [job(newest)], 2: [job(middle)], 1: [job("success")] },
        }),
      );
    expect((await at("failure", "success"))?.result).toBe("fail");
    expect((await at("timed_out", "success"))?.result).toBe("fail");
    expect((await at("cancelled", "failure"))?.result).toBe("fail");
    expect((await at("skipped", "success"))?.result).toBe("pass");
  });

  it("ignores fork pull request runs whose branch is also called main", async () => {
    const d = await decide(
      github({
        main: [run(2, { event: "pull_request" }), run(1)],
        jobs: { 2: [job("failure")], 1: [job("success")] },
      }),
    );
    expect(d?.result).toBe("pass");
  });

  it("fails when GitHub could not start the workflow", async () => {
    const d = await decide(
      github({
        main: [run(2, { conclusion: "startup_failure" }), run(1)],
        jobs: { 1: [job("success")] },
      }),
    );
    expect(d?.result).toBe("fail");
  });

  it("needs every matrix leg and reusable workflow job to pass", async () => {
    const legs = (b: string) =>
      decide(
        github({
          main: [run(1)],
          jobs: { 1: [job("success", "e2e (a)"), job(b, "e2e (b) / inner")] },
        }),
      );
    expect((await legs("success"))?.result).toBe("pass");
    expect((await legs("failure"))?.result).toBe("fail");
  });

  it("finds the job by its display name, with or without expressions", async () => {
    const named = (name: string, shown: string) =>
      decide(github({ main: [run(1)], jobs: { 1: [job("success", shown)] } }), {
        [WORKFLOW]: CI.replace("steps: []", `name: ${name}`),
      });
    expect((await named("Browser tests", "Browser tests"))?.result).toBe(
      "pass",
    );
    expect(
      (await named(`Browser \${{ matrix.b }} (ci)`, "Browser x (ci)"))?.result,
    ).toBe("pass");
    expect((await named("Browser tests", "e2e"))?.result).toBe("fail");
  });

  it("falls back to the latest merged pull request when it does not run on the default branch", async () => {
    const at = (newest: string) =>
      decide(
        github({
          main: [run(9)],
          pulls: { new: [run(2)], old: [run(1)] },
          jobs: {
            9: [job("skipped")],
            2: [job(newest)],
            1: [job("success")],
          },
        }),
      );
    expect((await at("success"))?.result).toBe("pass");
    const failed = await at("failure");
    expect(failed?.result).toBe("fail");
    expect(failed?.reason).toContain("latest merged pull request");
  });

  it("fails when the job has no completed run at all", async () => {
    const d = await decide(github({}));
    expect(d?.result).toBe("fail");
    expect(d?.reason).toContain("job e2e");
    expect(d?.reason).toContain("no completed run");
  });

  it("is unknown when GitHub cannot be read", async () => {
    const d = await decide(noCalls);
    expect(d?.result).toBe("unknown");
    expect(d?.reason).toContain("job e2e");
    expect(d?.error).toBe("unexpected call");
  });
});

describe("decideEnvironmentChecks: which entry counts", () => {
  const FILE = ".shipwright/suppressions.yml";

  it("an active waiver is n/a and needs no CI status, even beside a met entry", async () => {
    const d = await decide(noCalls, {
      [FILE]: MET + waiver("status: false_positive"),
    });
    expect(d).toEqual({ result: "n/a", reason: "no app" });
  });

  it("an expired waiver has no effect", async () => {
    const expired = waiver("status: accepted_risk\n    expires: 2026-02-01");
    expect(
      await decide(noCalls, { [FILE]: `suppressions:\n${expired}` }),
    ).toBeUndefined();
    expect((await decide(passing, { [FILE]: MET + expired }))?.result).toBe(
      "pass",
    );
  });

  it("ignores a met entry when the repo passes the check as written", async () => {
    const d = await decide(noCalls, {
      "compose.yml": "",
      [WORKFLOW]: `${CI}# docker compose up; bun run e2e\n`,
    });
    expect(d).toBeUndefined();
  });

  it("no file means no decisions", async () => {
    expect(await decide(noCalls, { [FILE]: "" })).toBeUndefined();
  });
});
