/**
 * One fixture repo, scored and scanned through both paths with the same
 * recorded GitHub responses, so the two can never disagree about a waiver or a
 * `met` entry in `.shipwright/suppressions.yml`.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  dirReader,
  ghSettingsClient,
  scoreRepo,
} from "./agent-readiness-scorer.ts";
import { ENV_CHECKS, type EnvCheckId } from "./environments-checks.ts";
import { dirIO, runEnvironmentsScan } from "./environments-scan.ts";
import type { DetectorDeps } from "./readiness-api-detectors.ts";

const REPO = "acme/widgets";
const FILE = ".shipwright/suppressions.yml";
const WORKFLOW = ".github/workflows/ci.yml";
const HOW = "CI boots the app and runs the browser tests against it";
const clock = { now: () => new Date("2026-11-28T00:00:00Z") };
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      join(import.meta.dir, "test-helpers/fixtures/readiness", name),
      "utf8",
    ),
  );

const CI = `on:
  push: { branches: [main] }
  pull_request:
jobs:
  unit:
    steps: [{ run: bun test }]
  e2e:
    name: Browser tests
    steps: [{ run: bun run test:browser }]
`;
const MET = `suppressions:
  - rule: environment
    match: { check: preview-environment }
    status: met
    reason: ${HOW}
    proof: { workflow: ${WORKFLOW}, job: e2e }
    addedBy: someone
    date: 2026-01-01
`;
const waive = (check: string, status: string) => `suppressions:
  - rule: environment
    match: { check: ${check} }
    ${status}
    reason: docs only
    addedBy: someone
    date: 2026-01-01
`;

type Reply = { status: number; body: unknown };
const ok = (name: string): Reply => ({ status: 200, body: fixture(name) });
const RUNS = `repos/${REPO}/actions/workflows/ci.yml/runs`;

/** Recorded replies by path prefix; everything else about the repo is a 404. */
function replies(over: Record<string, Reply> = {}): Record<string, Reply> {
  return {
    [`${RUNS}?branch=main&`]: ok("github-actions-runs-main.json"),
    [`${RUNS}?head_sha=6dcb09b5b57875f334f61aebed695e2e4193db5e&`]: ok(
      "github-actions-runs-pull.json",
    ),
    [`repos/${REPO}/actions/runs/902/jobs`]: ok(
      "github-actions-jobs-passed.json",
    ),
    [`repos/${REPO}/actions/runs/800/jobs`]: ok(
      "github-actions-jobs-passed.json",
    ),
    [`repos/${REPO}/pulls?`]: ok("github-pulls-closed.json"),
    ...over,
  };
}

let root: string;
const put = (rel: string, content: string) => {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "env-decisions-"));
  put("package.json", '{"name":"widgets"}');
  put(WORKFLOW, CI);
  put(FILE, MET);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Score and scan the same checkout with the same GitHub. */
async function both(
  table = replies(),
  check: EnvCheckId = "preview-environment",
) {
  const github = ghSettingsClient((path) => {
    if (path === `repos/${REPO}`)
      return { status: 200, body: { default_branch: "main" } };
    const hit = Object.keys(table).find((k) => path.startsWith(k));
    return hit ? (table[hit] as Reply) : { status: 404, body: null };
  });
  const deps: DetectorDeps = {
    clock,
    github,
    systemCrons: { list: async () => [] },
    taskStore: {
      latestRun: async () => null,
      newestRun: async () => null,
      listFindings: async () => [],
      listCronTasks: async () => [],
    },
  };
  const score = await scoreRepo(REPO, dirReader(root), deps);
  const scan = await runEnvironmentsScan({
    repo: REPO,
    io: dirIO(root),
    clock,
    github,
    currentDoc: null,
    activeTasks: [],
  });
  return {
    scored: score.checks.find((c) => c.id === ENV_CHECKS[check].readinessId),
    finding: scan.findings.find((f) => f.id === check),
    task: scan.tasks.find((t) => t.id.startsWith(`environments-${check}-`)),
    scan,
  };
}

describe("a met entry, scored and scanned", () => {
  it("passes in both and shows how the goal is met", async () => {
    const r = await both();
    expect(r.scored?.result).toBe("pass");
    expect(r.scored?.reason).toContain(HOW);
    expect(r.scored?.reason).toContain(`job e2e in ${WORKFLOW}`);
    expect(r.finding).toBeUndefined();
    expect(r.task).toBeUndefined();
    expect(r.scan.met.map((m) => m.check)).toEqual(["preview-environment"]);
    expect(r.scan.doc).toContain("## Met another way");
    expect(r.scan.doc).toContain(HOW);
    expect(r.scan.violations).toEqual([]);
  });

  it("passes on the latest merged pull request when the job never runs on the default branch", async () => {
    const r = await both(
      replies({
        [`${RUNS}?branch=main&`]: { status: 200, body: { workflow_runs: [] } },
      }),
    );
    expect(r.scored?.result).toBe("pass");
    expect(r.finding).toBeUndefined();
  });

  const jobsFailed = {
    [`repos/${REPO}/actions/runs/902/jobs`]: ok(
      "github-actions-jobs-failed.json",
    ),
  };
  const broken: [string, string, Record<string, Reply>][] = [
    ["the job is removed", CI.replace(/ {2}e2e:[\s\S]*/, ""), {}],
    [
      "the pull request trigger is dropped",
      CI.replace("  pull_request:\n", ""),
      {},
    ],
    ["the latest run failed", CI, jobsFailed],
  ];
  for (const [name, workflow, over] of broken) {
    it(`fails in both, naming the job, when ${name}`, async () => {
      put(WORKFLOW, workflow);
      const r = await both(replies(over));
      expect(r.scored?.result).toBe("fail");
      expect(r.scored?.reason).toContain(`job e2e in ${WORKFLOW}`);
      expect(r.finding?.why).toBe(r.scored?.reason as string);
      expect(r.task?.description).toContain(`job e2e in ${WORKFLOW}`);
      expect(r.task?.description).toMatch(/Recommendation: repair that job/);
      expect(r.scan.doc).not.toContain("## Met another way");
    });
  }

  it("names the job in a blocked task's question when the latest run failed", async () => {
    put(FILE, MET.replace("preview-environment", "error-tracking"));
    const r = await both(replies(jobsFailed), "error-tracking");
    expect(r.scored?.result).toBe("fail");
    expect(r.task?.status).toBe("blocked");
    expect(r.task?.blockedReason).toContain(`job e2e in ${WORKFLOW}`);
    expect(r.task?.blockedReason).toMatch(/Recommendation: repair that job/);
  });

  for (const [name, reply] of [
    ["a forbidden", { status: 403, body: { message: "rate limited" } }],
    ["a missing", { status: 404, body: { message: "Not Found" } }],
    ["a malformed", { status: 200, body: null }],
  ] as [string, Reply][]) {
    it(`is unknown in the score and files nothing in the scan on ${name} reply`, async () => {
      const r = await both(replies({ [`${RUNS}?branch=main&`]: reply }));
      expect(r.scored?.result).toBe("unknown");
      expect(r.scored?.reason).toContain("job e2e");
      expect(r.finding).toBeUndefined();
      expect(r.task).toBeUndefined();
      expect(r.scan.unknown.map((u) => u.check)).toEqual([
        "preview-environment",
      ]);
      expect(r.scan.doc).toContain("## Not checked");
      // The other checks are still reported.
      expect(r.scan.findings.length).toBeGreaterThan(0);
    });
  }
});

describe("a waiver, scored and scanned", () => {
  for (const status of [
    "status: false_positive",
    "status: accepted_risk\n    expires: 2026-11-28",
  ]) {
    it(`is n/a in the score and no finding in the scan (${status.split("\n")[0]})`, async () => {
      put(FILE, waive("staged-canary", status));
      const r = await both(replies(), "staged-canary");
      expect(r.scored?.result).toBe("n/a");
      expect(r.scored?.reason).toContain("docs only");
      expect(r.finding).toBeUndefined();
      expect(r.scan.doc).toContain("- **staged-canary** — docs only");
    });
  }

  it("covers the strict checks too", async () => {
    put(FILE, waive("lockfile", "status: false_positive"));
    const r = await both(replies(), "lockfile");
    expect(r.scored?.result).toBe("n/a");
    expect(r.finding).toBeUndefined();
  });

  it("has no effect in either once expired", async () => {
    put(
      FILE,
      waive("staged-canary", "status: accepted_risk\n    expires: 2026-11-27"),
    );
    const r = await both(replies(), "staged-canary");
    expect(r.scored?.result).toBe("fail");
    expect(r.scored?.reason).not.toContain("docs only");
    expect(r.finding).toBeDefined();
  });

  for (const [name, text] of [
    ["is malformed YAML", "suppressions: ["],
    [
      "names an unknown check",
      waive("no-such-check", "status: false_positive"),
    ],
  ]) {
    it(`scores without the entries, and says so, when the file ${name}`, async () => {
      put(FILE, text);
      const github = ghSettingsClient(() => ({ status: 404, body: null }));
      await expect(
        runEnvironmentsScan({
          repo: REPO,
          io: dirIO(root),
          clock,
          github,
          currentDoc: null,
          activeTasks: [],
        }),
      ).rejects.toThrow(/suppressions\.yml/);
      const score = await scoreRepo(REPO, dirReader(root), {
        clock,
        github,
        systemCrons: { list: async () => [] },
        taskStore: {
          latestRun: async () => null,
          newestRun: async () => null,
          listFindings: async () => [],
          listCronTasks: async () => [],
        },
      });
      const preview = score.checks.find((c) => c.id === "preview-environment");
      expect(preview?.result).toBe("fail");
      expect(preview?.reason).toContain(`${FILE} is invalid`);
    });
  }
});
