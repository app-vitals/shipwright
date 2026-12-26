/**
 * Integration tests for readiness-api-detectors.ts — recorded GitHub and
 * task-store response fixtures served through injected client doubles, with an
 * injected Clock for the 30-day boundaries.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.ts";
import {
  type BranchInfo,
  type BranchRule,
  type CronRun,
  type CronTask,
  type DetectorDeps,
  detectCoverageAtGateTarget,
  detectDefaultBranchProtected,
  detectDocsFresh,
  detectNoCriticalSecurityFindings,
  detectNoHighEntropyFindings,
  detectNoHighSecurityFindingStale,
  detectNoStaleDuplicationPattern,
  detectNoUntriagedError2d,
  detectNoUntriagedError7d,
  detectorCheckIds,
  detectSelfMaintaining,
  detectSuitePassesCleanCheckout,
  detectTestSuiteSpeedBudget,
  OWNER_CRON_IDS,
  type PatrolFinding,
  runApiDetectors,
  type SystemCron,
} from "./readiness-api-detectors.ts";

const REPO = "acme/widgets";
const dir = join(import.meta.dir, "test-helpers/fixtures/readiness");
const load = <T>(name: string): T =>
  JSON.parse(readFileSync(join(dir, name), "utf8")) as T;

const at = (iso: string): Clock => ({ now: () => new Date(iso) });
const NOW = "2026-11-28T00:00:00.000Z";

interface Data {
  branch: BranchInfo;
  rules: BranchRule[];
  runs: CronRun[];
  findings: PatrolFinding[];
  crons: SystemCron[];
  tasks: CronTask[];
}

function baseData(): Data {
  return {
    branch: load("github-branch-classic-required-ci.json"),
    rules: [],
    runs: load("cron-runs.json"),
    findings: load("patrol-findings.json"),
    crons: load("system-crons.json"),
    tasks: load("cron-tasks.json"),
  };
}

function depsFor(
  d: Data,
  clock: Clock = at(NOW),
  broken = false,
): DetectorDeps {
  const boom = async (): Promise<never> => {
    throw new Error("ECONNREFUSED");
  };
  const runsFor = (cronId: string, repo: string) =>
    d.runs.filter((r) => r.cronId === cronId && r.repo === repo);
  return {
    clock,
    github: {
      getDefaultBranch: broken ? boom : async () => "main",
      getBranch: async () => d.branch,
      getBranchRules: async () => d.rules,
    },
    taskStore: {
      latestRun: broken
        ? boom
        : async (c, r) =>
            runsFor(c, r)
              .filter((x) => x.outcome !== "failed")
              .at(-1) ?? null,
      newestRun: async (c, r) => runsFor(c, r).at(-1) ?? null,
      recentRuns: broken
        ? boom
        : async (c, r, limit) => runsFor(c, r).reverse().slice(0, limit),
      listCronTasks: async (c, r) =>
        d.tasks.filter(
          (t) =>
            (t as CronTask & { originRef: string; repo: string }).originRef ===
              c && (t as CronTask & { repo: string }).repo === r,
        ),
      listFindings: async (q) =>
        d.findings.filter(
          (f) =>
            f.cronId === q.cronId &&
            f.repo === q.repo &&
            (q.status === undefined || f.status === q.status) &&
            (q.severity === undefined || f.detail?.severity === q.severity) &&
            (q.olderThan === undefined ||
              Date.parse(f.firstSeen) < Date.parse(q.olderThan)),
        ),
    },
    systemCrons: { list: broken ? boom : async () => d.crons },
  };
}

describe("default-branch-protected", () => {
  const run = (d: Data) => detectDefaultBranchProtected(REPO, depsFor(d));
  test("passes with classic protection only", async () => {
    expect((await run(baseData())).result).toBe("pass");
  });
  test("passes with a ruleset only", async () => {
    const d = baseData();
    d.branch = load("github-branch-ruleset-only.json");
    d.rules = load("github-rules-required-ci.json");
    expect((await run(d)).result).toBe("pass");
  });
  test("fails when protected without status checks", async () => {
    const d = baseData();
    d.branch = load("github-branch-classic-no-ci.json");
    const r = await run(d);
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("no CI");
  });
  test("fails with a reason when neither protection nor ruleset exists", async () => {
    const d = baseData();
    d.branch = load("github-branch-unprotected.json");
    const r = await run(d);
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("no branch protection or ruleset");
  });
  test("is unknown when protected but checks are unreadable", async () => {
    const d = baseData();
    d.branch = load("github-branch-ruleset-only.json");
    const r = await run(d);
    expect(r.result).toBe("unknown");
    expect(r.reason).toContain("not readable");
  });
  test("is unknown with a reason when the branch is unreadable", async () => {
    const deps = depsFor(baseData());
    deps.github.getBranch = async () => {
      throw new Error("GET branch: HTTP 403");
    };
    const r = await detectDefaultBranchProtected(REPO, deps);
    expect(r.result).toBe("unknown");
    expect(r.reason).toContain("HTTP 403");
  });
});

describe("docs-fresh 30-day boundary", () => {
  // fixture run finished 2026-10-29T00:04:00Z
  test("passes at exactly 30 days", async () => {
    const r = await detectDocsFresh(
      REPO,
      depsFor(baseData(), at("2026-11-28T00:04:00.000Z")),
    );
    expect(r.result).toBe("pass");
  });
  test("fails one ms past 30 days", async () => {
    const r = await detectDocsFresh(
      REPO,
      depsFor(baseData(), at("2026-11-28T00:04:00.001Z")),
    );
    expect(r.result).toBe("fail");
  });
  test("fails (does not throw) when no docs-freshness run exists", async () => {
    const d = baseData();
    d.runs = d.runs.filter((x) => x.cronId !== "docs-freshness");
    const r = await detectDocsFresh(REPO, depsFor(d));
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("no docs-freshness run");
  });
  for (const finishedAt of ["", "not-a-date"]) {
    test(`fails on an unparseable finishedAt (${JSON.stringify(finishedAt)})`, async () => {
      const d = baseData();
      for (const run of d.runs) {
        if (run.cronId === "docs-freshness") run.finishedAt = finishedAt;
      }
      const r = await detectDocsFresh(REPO, depsFor(d));
      expect(r.result).toBe("fail");
      expect(r.reason).toContain("unparseable finishedAt");
    });
  }
});

describe("no-critical-security-findings", () => {
  test("fails with an open critical finding", async () => {
    const r = await detectNoCriticalSecurityFindings(REPO, depsFor(baseData()));
    expect(r.result).toBe("fail");
  });
  test("passes when only non-critical findings are open", async () => {
    const d = baseData();
    d.findings = d.findings.filter((f) => f.detail?.severity !== "critical");
    expect(
      (await detectNoCriticalSecurityFindings(REPO, depsFor(d))).result,
    ).toBe("pass");
  });
  test("fails when the security patrol never ran", async () => {
    const d = baseData();
    d.runs = d.runs.filter((x) => x.cronId !== "security-patrol");
    expect(
      (await detectNoCriticalSecurityFindings(REPO, depsFor(d))).result,
    ).toBe("fail");
  });
});

describe("test-suite-speed-budget", () => {
  const latest = (d: ReturnType<typeof baseData>) =>
    d.runs.find((r) => r.cronId === "test-readiness") as CronRun;
  test("passes at budget, fails one second over", async () => {
    const d = baseData();
    const run = latest(d);
    run.metrics.suite_wall_seconds = 900;
    expect((await detectTestSuiteSpeedBudget(REPO, depsFor(d))).result).toBe(
      "pass",
    );
    run.metrics.suite_wall_seconds = 901;
    expect((await detectTestSuiteSpeedBudget(REPO, depsFor(d))).result).toBe(
      "fail",
    );
  });
  test("fails with the not-recorded reason when the metric is absent", async () => {
    const d = baseData();
    latest(d).metrics = {};
    const r = await detectTestSuiteSpeedBudget(REPO, depsFor(d));
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("has not recorded this yet");
  });
});

for (const [name, fn, metric] of [
  [
    "suite-passes-clean-checkout",
    detectSuitePassesCleanCheckout,
    "clean_checkout_pass",
  ],
  ["coverage-at-gate-target", detectCoverageAtGateTarget, "coverage_gate_pass"],
] as const) {
  describe(name, () => {
    const setup = (v?: number) => {
      const d = baseData();
      const run = d.runs.find((r) => r.cronId === "test-readiness") as CronRun;
      if (v === undefined) delete run.metrics[metric];
      else run.metrics[metric] = v;
      return d;
    };
    test("passes on 1", async () => {
      expect((await fn(REPO, depsFor(setup(1)))).result).toBe("pass");
    });
    test("fails on 0", async () => {
      expect((await fn(REPO, depsFor(setup(0)))).result).toBe("fail");
    });
    test("fails with the not-recorded reason when absent", async () => {
      const r = await fn(REPO, depsFor(setup()));
      expect(r.result).toBe("fail");
      expect(r.reason).toContain("has not recorded this yet");
    });
  });
}

describe("no-high-entropy-findings", () => {
  test("passes at zero, fails above, fails without a run", async () => {
    const d = baseData();
    expect((await detectNoHighEntropyFindings(REPO, depsFor(d))).result).toBe(
      "pass",
    );
    const run = d.runs.find((r) => r.cronId === "entropy-patrol") as CronRun;
    run.metrics.high = 2;
    expect((await detectNoHighEntropyFindings(REPO, depsFor(d))).result).toBe(
      "fail",
    );
    d.runs = d.runs.filter((r) => r.cronId !== "entropy-patrol");
    expect((await detectNoHighEntropyFindings(REPO, depsFor(d))).result).toBe(
      "fail",
    );
  });
});

describe("no-stale-duplication-pattern coverage", () => {
  const run = (d: Data) => detectNoStaleDuplicationPattern(REPO, depsFor(d));
  const noReady = (): Data => {
    const d = baseData();
    d.findings = d.findings.filter((f) => f.cronId !== "duplication-patrol");
    return d;
  };
  const latest = (d: Data) =>
    d.runs.find((r) => r.cronId === "duplication-patrol") as CronRun;

  test("passes with complete coverage and no ready pattern", async () => {
    expect((await run(noReady())).result).toBe("pass");
  });
  test("fails with no ready pattern when a partition is uncovered", async () => {
    const d = noReady();
    latest(d).metrics.partitions_total = 3;
    const r = await run(d);
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("1 of 3 partition(s) not covered");
  });
  test("fails with no ready pattern when the run records no partition data", async () => {
    const d = noReady();
    latest(d).metrics = {};
    delete latest(d).machineState;
    const r = await run(d);
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("no partition count");
  });
});

describe("no-stale-duplication-pattern 30-day boundary", () => {
  // fixture pattern ready since 2026-10-29T05:00:00Z, coverage complete
  test("passes at exactly 30 days", async () => {
    const r = await detectNoStaleDuplicationPattern(
      REPO,
      depsFor(baseData(), at("2026-11-28T05:00:00.000Z")),
    );
    expect(r.result).toBe("pass");
  });
  test("fails one ms past 30 days", async () => {
    const r = await detectNoStaleDuplicationPattern(
      REPO,
      depsFor(baseData(), at("2026-11-28T05:00:00.001Z")),
    );
    expect(r.result).toBe("fail");
  });
  for (const bad of ["", "not-a-date"]) {
    test(`counts an unparseable readySince (${JSON.stringify(bad)}) as stale`, async () => {
      const d = baseData();
      for (const f of d.findings) {
        if (f.cronId !== "duplication-patrol") continue;
        f.firstSeen = bad;
        f.history = f.history.map((h) => ({ ...h, at: bad }));
      }
      // At exactly 30 days the well-formed fixture passes; only the bad date fails it.
      const r = await detectNoStaleDuplicationPattern(
        REPO,
        depsFor(d, at("2026-11-28T05:00:00.000Z")),
      );
      expect(r.result).toBe("fail");
      expect(r.reason).toContain("ready_to_propose");
    });
  }
});

describe("unreachable sources", () => {
  test("every detector is unknown with a reason instead of throwing", async () => {
    const results = await runApiDetectors(
      REPO,
      depsFor(baseData(), at(NOW), true),
    );
    expect(results.length).toBe(detectorCheckIds.length);
    for (const r of results) {
      expect(r.result).toBe("unknown");
      expect(r.reason).toContain("unreachable");
    }
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));
    expect(byId["docs-fresh"]?.result).toBe("unknown");
  });
});

describe("self-maintaining", () => {
  const run = (d: Data, cronId = "security-patrol", clock = at(NOW)) =>
    detectSelfMaintaining(cronId, REPO, depsFor(d, clock));

  test("passes when the cron is on, in scope, healthy and nothing is stale", async () => {
    const r = await run(baseData());
    expect(r.id).toBe("security-patrol-self-maintaining");
    expect(r.result).toBe("pass");
  });

  test("fails with a distinct reason when the cron is disabled", async () => {
    const d = baseData();
    d.crons = d.crons.map((c) =>
      c.id === "security-patrol" ? { ...c, enabled: false } : c,
    );
    const r = await run(d);
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("disabled");
  });

  test("fails with a distinct reason when the repo is outside its scope", async () => {
    const d = baseData();
    d.crons = d.crons.map((c) =>
      c.id === "security-patrol" ? { ...c, repos: ["acme/other"] } : c,
    );
    const r = await run(d);
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("outside the scope");
  });

  test("fails with a distinct reason when the newest run failed", async () => {
    const d = baseData();
    d.runs.push({
      cronId: "security-patrol",
      repo: REPO,
      startedAt: "2026-11-27T06:00:00.000Z",
      finishedAt: "2026-11-27T06:01:00.000Z",
      outcome: "failed",
      metrics: {},
    });
    const r = await run(d);
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("run failed");
  });

  test("fails with a distinct reason on an open task older than 30 days", async () => {
    const r = await run(baseData(), "entropy-patrol");
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("task(s)");
  });

  test("a merged task never counts as open", async () => {
    const d = baseData();
    d.tasks = d.tasks.filter((t) => t.id === "SEC-0.9");
    expect((await run(d)).result).toBe("pass");
  });

  test("fails with a distinct reason on an open finding older than 30 days", async () => {
    const r = await run(
      baseData(),
      "security-patrol",
      at("2026-12-15T00:00:00.000Z"),
    );
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("finding(s)");
  });

  test("a task exactly 30 days old still passes; one ms more fails", async () => {
    const d = baseData();
    d.tasks = [
      {
        id: "T",
        status: "pending",
        createdAt: "2026-10-29T00:00:00.000Z",
        originRef: "security-patrol",
        repo: REPO,
      } as CronTask,
    ];
    expect((await run(d)).result).toBe("pass");
    expect(
      (await run(d, "security-patrol", at("2026-11-28T00:00:00.001Z"))).result,
    ).toBe("fail");
  });

  test("an unreachable source yields unknown, not fail", async () => {
    const deps = depsFor(baseData());
    deps.taskStore.newestRun = async () => {
      throw new Error("ECONNREFUSED");
    };
    expect(
      (await detectSelfMaintaining("security-patrol", REPO, deps)).result,
    ).toBe("unknown");
  });

  test("runApiDetectors includes one self-maintaining result per owner cron", async () => {
    const ids = (await runApiDetectors(REPO, depsFor(baseData()))).map(
      (r) => r.id,
    );
    for (const c of OWNER_CRON_IDS)
      expect(ids).toContain(`${c}-self-maintaining`);
  });
});

describe("untriaged-error detectors (error-patrol, 8-day-old untriaged fixture)", () => {
  // err-old first seen 2026-11-20 -> 8 days at NOW; err-linked has a task.
  test("fails 7d and 2d for an 8-day-old finding with no task", async () => {
    const d = depsFor(baseData());
    expect((await detectNoUntriagedError7d(REPO, d)).result).toBe("fail");
    expect((await detectNoUntriagedError2d(REPO, d)).result).toBe("fail");
  });
  test("passes once the finding has a linked task", async () => {
    const data = baseData();
    for (const f of data.findings) {
      if (f.fingerprint === "err-old") f.taskId = "clx-fix-2";
    }
    const d = depsFor(data);
    expect((await detectNoUntriagedError7d(REPO, d)).result).toBe("pass");
    expect((await detectNoUntriagedError2d(REPO, d)).result).toBe("pass");
  });
  test("7d boundary is exclusive at exactly 7 days; 2d already fails", async () => {
    const d = depsFor(baseData(), at("2026-11-27T00:00:00.000Z"));
    expect((await detectNoUntriagedError7d(REPO, d)).result).toBe("pass");
    expect((await detectNoUntriagedError2d(REPO, d)).result).toBe("fail");
  });
  test("fails when no error-patrol run is recorded", async () => {
    const data = baseData();
    data.runs = data.runs.filter((r) => r.cronId !== "error-patrol");
    const r = await detectNoUntriagedError7d(REPO, depsFor(data));
    expect(r.result).toBe("fail");
    expect(r.reason).toContain("no error-patrol run");
  });
  test("is unknown when the store is unreachable", async () => {
    const r = await detectNoUntriagedError2d(
      REPO,
      depsFor(baseData(), at(NOW), true),
    );
    expect(r.result).toBe("unknown");
  });
});

describe("no-high-security-finding-stale 30-day boundary", () => {
  // sec-1 (high) first seen 2026-11-10T06:00Z; sec-2 is critical (ignored).
  test("fails at 31 days", async () => {
    const r = await detectNoHighSecurityFindingStale(
      REPO,
      depsFor(baseData(), at("2026-12-11T06:00:00.000Z")),
    );
    expect(r.result).toBe("fail");
  });
  test("passes at 29 days and at exactly 30", async () => {
    for (const iso of [
      "2026-12-09T06:00:00.000Z",
      "2026-12-10T06:00:00.000Z",
    ]) {
      const r = await detectNoHighSecurityFindingStale(
        REPO,
        depsFor(baseData(), at(iso)),
      );
      expect(r.result).toBe("pass");
    }
  });
  test("ignores old non-high findings", async () => {
    const r = await detectNoHighSecurityFindingStale(
      REPO,
      depsFor(baseData(), at("2027-06-01T00:00:00.000Z")),
    );
    // sec-1 (high) is long stale by then, so drop it to isolate the critical one
    expect(r.result).toBe("fail");
    const data = baseData();
    data.findings = data.findings.filter((f) => f.fingerprint !== "sec-1");
    const r2 = await detectNoHighSecurityFindingStale(
      REPO,
      depsFor(data, at("2027-06-01T00:00:00.000Z")),
    );
    expect(r2.result).toBe("pass");
  });
});

describe("server-side finding filters (request shape)", () => {
  type Query = Parameters<
    ReturnType<typeof depsFor>["taskStore"]["listFindings"]
  >[0];
  const spy = (now: string) => {
    const deps = depsFor(baseData(), at(now));
    const queries: Query[] = [];
    const inner = deps.taskStore.listFindings;
    deps.taskStore.listFindings = async (q) => {
      queries.push(q);
      return inner(q);
    };
    return { deps, queries };
  };
  test("critical check asks the server for severity=critical", async () => {
    const { deps, queries } = spy(NOW);
    await detectNoCriticalSecurityFindings(REPO, deps);
    expect(queries).toEqual([
      {
        cronId: "security-patrol",
        repo: REPO,
        status: "open",
        severity: "critical",
      },
    ]);
  });
  test("stale-high check sends severity=high and a 30-day olderThan cutoff", async () => {
    const { deps, queries } = spy("2026-12-10T06:00:00.000Z");
    await detectNoHighSecurityFindingStale(REPO, deps);
    expect(queries[0]).toMatchObject({
      severity: "high",
      olderThan: "2026-11-10T06:00:00.000Z",
    });
  });
  test("untriaged-error check sends an olderThan cutoff", async () => {
    const { deps, queries } = spy("2026-12-10T00:00:00.000Z");
    await detectNoUntriagedError7d(REPO, deps);
    expect(queries[0]?.olderThan).toBe("2026-12-03T00:00:00.000Z");
  });
});

describe("safety net: task store that ignores severity/olderThan", () => {
  // A pre-#6708 store drops unknown query params, so every open finding comes
  // back. The client-side predicates must still produce the same verdicts.
  const ignoring = (d: Data, clock: Clock): DetectorDeps => {
    const deps = depsFor(d, clock);
    const inner = deps.taskStore.listFindings;
    deps.taskStore.listFindings = (q) =>
      inner({ cronId: q.cronId, repo: q.repo, status: q.status });
    return deps;
  };
  const clocks = [NOW, "2026-12-10T06:00:00.000Z", "2027-02-01T00:00:00.000Z"];
  test("detectors match a filter-honouring store", async () => {
    for (const iso of clocks) {
      const d = baseData();
      const run = async (deps: DetectorDeps) =>
        Promise.all([
          detectNoCriticalSecurityFindings(REPO, deps),
          detectNoHighSecurityFindingStale(REPO, deps),
          detectNoUntriagedError2d(REPO, deps),
          detectNoUntriagedError7d(REPO, deps),
          detectSelfMaintaining("security-patrol", REPO, deps),
          detectSelfMaintaining("error-patrol", REPO, deps),
        ]);
      expect(await run(ignoring(d, at(iso)))).toEqual(
        await run(depsFor(d, at(iso))),
      );
    }
  });
  test("fresh open high finding does not fail stale-high on an ignoring store", async () => {
    const d = baseData();
    d.findings = [
      {
        ...d.findings[0],
        cronId: "security-patrol",
        repo: REPO,
        status: "open",
        detail: { severity: "high" },
        firstSeen: NOW,
      },
    ];
    const r = await detectNoHighSecurityFindingStale(
      REPO,
      ignoring(d, at(NOW)),
    );
    expect(r.result).toBe("pass");
  });
  test("non-critical open finding does not fail critical check on an ignoring store", async () => {
    const d = baseData();
    d.findings = [
      {
        ...d.findings[0],
        cronId: "security-patrol",
        repo: REPO,
        status: "open",
        detail: { severity: "low" },
      },
    ];
    const r = await detectNoCriticalSecurityFindings(
      REPO,
      ignoring(d, at(NOW)),
    );
    expect(r.result).toBe("pass");
  });
});
