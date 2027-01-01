// Every script that builds patrol tasks passes the open-task cap's task-standard
// check, so the cap never holds a task a builder produced.
import { describe, expect, it } from "bun:test";
import {
  buildCleanCheckoutTask,
  type Judgment,
} from "./clean-checkout-task.ts";
import {
  buildDuplicationTasks,
  type DuplicationCandidate,
} from "./duplication-tasks.ts";
import { type BaselineFinding, planBaselineTasks } from "./entropy-baseline.ts";
import type { Judged } from "./entropy-task.ts";
import { ENV_GUIDANCE } from "./environments-guidance.ts";
import {
  applyPreviewVerdict,
  type PreviewVerdict,
} from "./environments-preview-verdict.ts";
import { type EnvFinding, planTasks } from "./environments-scan.ts";
import { type CandidateTask, selectPatrolTasks } from "./patrol-task-cap.ts";
import { type PatternTaskFinding, planPatternTasks } from "./pattern-tasks.ts";
import type { GitHubActionsClient } from "./readiness-api-detectors.ts";

const REPO = "acme/widgets";
const WEEK = "2026-W48";
const clock = { now: () => new Date("2026-11-28T12:00:00Z") };

const incomplete = (tasks: object[]) => {
  expect(tasks.length).toBeGreaterThan(0);
  return selectPatrolTasks(tasks as CandidateTask[], {
    cap: 100,
    openCount: 0,
    existingIds: new Set(),
  }).incomplete;
};

const JUDGED: (Judged | undefined)[] = [
  undefined,
  { route: "review" },
  { route: "plan" },
  { verdict: "false alarm", evidence: "read a.ts:1", proposal: "exempt it" },
  { acceptanceCriteria: ["callers re-checked", " "] },
];

describe("entropy builders", () => {
  const baseline = (judged?: Judged): BaselineFinding => ({
    ruleId: "tooling_linter",
    severity: "medium",
    category: "tooling",
    file: "package.json",
    line: null,
    symbol: "linter",
    description: "no linter",
    effort: "small",
    route: "auto",
    ecosystem: "node",
    judged,
  });
  const pattern = (
    route: PatternTaskFinding["route"],
    judged?: Judged,
  ): PatternTaskFinding => ({
    ruleId: "pattern:layering",
    severity: "medium",
    category: "inconsistent_patterns",
    file: "a.ts",
    description: "layers are skipped",
    route,
    judged,
  });

  it.each(JUDGED)("tooling tasks pass, judged %p", (judged) => {
    const tasks = planBaselineTasks([baseline(judged)], REPO, WEEK, []);
    expect(incomplete(tasks)).toEqual([]);
  });

  it.each(JUDGED)("pattern tasks pass on every route, judged %p", (judged) => {
    for (const route of ["auto", "review", "hitl"] as const) {
      const tasks = planPatternTasks([pattern(route, judged)], REPO, WEEK, []);
      expect(incomplete(tasks)).toEqual([]);
    }
  });
});

describe("clean-checkout builder", () => {
  it.each<[Judgment["route"], Judgment["verdict"]]>([
    ["auto", "real debt"],
    ["review", "real debt"],
    ["plan", "real debt"],
    ["auto", "false alarm"],
  ])("passes on the %s route, verdict %s", (route, verdict) => {
    const judgment: Judgment = {
      verdict,
      route,
      evidence: "ran it",
      risk: "none",
      complexity: 2,
      question: "Which one?",
      recommendation: "fix it because it fails",
    };
    const task = buildCleanCheckoutTask(
      { passed: false, command: "task test", exitCode: 1, judgment },
      REPO,
      clock,
    );
    expect(incomplete([task])).toEqual([]);
  });
});

describe("duplication builder", () => {
  const candidate: DuplicationCandidate = {
    fingerprint: "abcdef123456",
    description: "retry loop",
    files: ["a.ts:1", "b.ts:1"],
    proposedShape: "retry(fn)",
    route: "auto",
    helper: "retry in src/retry.ts",
    coexist: [["b.ts:1"]],
    patternRules: ["keep the layering", " "],
  };
  const pattern = {
    id: "one-retry",
    kind: "enforce",
    detector: { type: "regex" },
    paths: ["**/*.ts"],
  };
  const shapes: [string, Partial<DuplicationCandidate>][] = [
    ["a chain", {}],
    ["a chain under review", { route: "review" }],
    ["a small fix", { size: "small" }],
    ["a small fix with a question", { size: "small", question: "Which one?" }],
    ["a plan", { route: "plan" }],
    ["a plan with a question", { route: "plan", question: "Which one?" }],
    ["an exemption", { verdict: "false alarm", evidence: "read a.ts:1" }],
  ];

  it.each(shapes)("passes for %s", (_name, extra) => {
    const tasks = buildDuplicationTasks(
      [{ ...candidate, ...extra }],
      REPO,
      WEEK,
    );
    expect(incomplete(tasks)).toEqual([]);
  });

  it.each<["auto" | "review" | "plan", object | null]>([
    ["auto", pattern],
    ["review", null],
    ["plan", pattern],
  ])("passes for a pattern-first chain on the %s route", (route, proposed) => {
    const filed = {
      id: `duplication-abcdef12-widgets-${WEEK}-pattern`,
      status: "merged",
    };
    const tasks = buildDuplicationTasks(
      [{ ...candidate, route, proposedPattern: proposed as never }],
      REPO,
      WEEK,
      [filed],
    );
    expect(incomplete(tasks)).toEqual([]);
  });
});

describe("environments builders", () => {
  const findings = (metFailed: boolean): EnvFinding[] =>
    Object.keys(ENV_GUIDANCE).flatMap((id) =>
      (["auto", "review", "plan"] as const).map((route) => ({
        id: id as EnvFinding["id"],
        title: "gap",
        why: "nothing found",
        route,
        priority: 1,
        paths: ["package.json"],
        metFailed,
      })),
    );

  it.each([false, true])(
    "planned tasks pass, met entry failed %p",
    (failed) => {
      for (const f of findings(failed)) {
        expect(incomplete(planTasks([f], REPO, [], clock))).toEqual([]);
      }
    },
  );

  const workflow = ".github/workflows/ci.yml";
  const verdicts: PreviewVerdict[] = [
    { verdict: "gap", missing: "no job starts the app" },
    {
      verdict: "unsure",
      question: "Does it start?",
      recommendation: "Treat it as a gap",
      why: "it only builds",
    },
    {
      verdict: "met",
      reason: "CI starts the app",
      proof: { workflow, job: "boot" },
      starts: "the server",
      tests: "its routes",
    },
  ];
  const ci = `on: [pull_request]\njobs:\n  boot:\n    steps: [{ run: ./boot.sh }]\n`;
  const github = {
    getDefaultBranch: async () => "main",
    listCompletedRuns: async () => [
      { id: 1, event: "push", conclusion: "success" },
    ],
    listRunJobs: async () => [{ name: "boot", conclusion: "success" }],
    listMergedPulls: async () => [],
  } as unknown as GitHubActionsClient;

  it.each(verdicts)(
    "the preview task passes after a $verdict verdict",
    async (verdict) => {
      const preview = findings(false).filter(
        (f) => f.id === "preview-environment",
      );
      for (const f of preview) {
        const [task] = planTasks([f], REPO, [], clock);
        const out = await applyPreviewVerdict(task, verdict, {
          repo: REPO,
          clock,
          github,
          reader: { listFiles: () => [workflow], read: () => ci },
        });
        expect(incomplete([out])).toEqual([]);
      }
    },
  );
});
