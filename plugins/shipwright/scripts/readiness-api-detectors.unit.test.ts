/**
 * Unit tests for readiness-api-detectors.ts — pure helpers, catalogue wiring,
 * and the run-record detectors against injected doubles and an injected Clock.
 */
import { describe, expect, test } from "bun:test";
import {
  AccessError,
  type CronRun,
  type CronRunOutcome,
  type DetectorDeps,
  daysBetween,
  detectNoStaleDuplicationPattern,
  detectorCheckIds,
  detectPatrolCoverage,
  detectPatternBaselinesShrinking,
  OWNER_CRON_IDS,
  type PatrolFinding,
  readySince,
} from "./readiness-api-detectors.ts";
import {
  BASELINE_TREND_RUNS,
  CRON_DATA_CHECK_IDS,
  PATROL_COVERAGE_DAYS,
  READINESS_CATALOGUE,
  STALE_DUPLICATION_DAYS,
} from "./readiness-catalogue.ts";

const REPO = "acme/widgets";
const NOW = "2026-11-28T00:00:00.000Z";
const DAY_MS = 86_400_000;

/** ISO time `ms` before NOW. */
const before = (ms: number): string =>
  new Date(Date.parse(NOW) - ms).toISOString();

const unused = async (): Promise<never> => {
  throw new Error("not used by this detector");
};

function depsWith(taskStore: Partial<DetectorDeps["taskStore"]>): DetectorDeps {
  return {
    clock: { now: () => new Date(NOW) },
    github: {
      getDefaultBranch: unused,
      getBranch: unused,
      getBranchRules: unused,
    },
    taskStore: {
      latestRun: unused,
      newestRun: unused,
      recentRuns: unused,
      listFindings: unused,
      listCronTasks: unused,
      ...taskStore,
    },
    systemCrons: { list: unused },
  };
}

const cronRun = (
  cronId: string,
  metrics: Record<string, number>,
  extra: Partial<CronRun> = {},
): CronRun => ({
  cronId,
  repo: REPO,
  startedAt: before(DAY_MS),
  finishedAt: before(DAY_MS),
  outcome: "ok",
  metrics,
  ...extra,
});

describe("detector ids", () => {
  test("every detector check id exists in the RDY-1.1 catalogue", () => {
    const ids = new Set(READINESS_CATALOGUE.map((c) => c.id));
    expect(detectorCheckIds.length).toBe(13 + OWNER_CRON_IDS.length);
    for (const id of detectorCheckIds) expect(ids.has(id)).toBe(true);
  });

  test("owner crons are the seeded system-cron ids on the ladder", () => {
    expect([...OWNER_CRON_IDS]).toEqual([
      "docs-freshness",
      "test-readiness",
      "entropy-patrol",
      "security-patrol",
      "environments",
      "error-patrol",
      "duplication-patrol",
    ]);
  });
});

describe("daysBetween", () => {
  test("exactly 30 days is 30; one ms more is over", () => {
    const to = new Date("2026-11-28T00:00:00.000Z");
    expect(daysBetween("2026-10-29T00:00:00.000Z", to)).toBe(30);
    expect(daysBetween("2026-10-28T23:59:59.999Z", to)).toBeGreaterThan(30);
  });
  test("an empty or malformed date yields NaN", () => {
    const to = new Date("2026-11-28T00:00:00.000Z");
    expect(daysBetween("", to)).toBeNaN();
    expect(daysBetween("not-a-date", to)).toBeNaN();
  });
});

describe("readySince", () => {
  const base: PatrolFinding = {
    cronId: "duplication-patrol",
    repo: "o/r",
    fingerprint: "f",
    status: "ready_to_propose",
    firstSeen: "2026-01-01T00:00:00.000Z",
    lastSeen: "2026-11-01T00:00:00.000Z",
    detail: null,
    history: [],
  };
  test("uses the start of the trailing ready streak", () => {
    const f = {
      ...base,
      history: [
        { at: "2026-02-01T00:00:00.000Z", status: "ready_to_propose" as const },
        { at: "2026-03-01T00:00:00.000Z", status: "tracking" as const },
        { at: "2026-10-01T00:00:00.000Z", status: "ready_to_propose" as const },
        { at: "2026-11-01T00:00:00.000Z", status: "ready_to_propose" as const },
      ],
    };
    expect(readySince(f)).toBe("2026-10-01T00:00:00.000Z");
  });
  test("falls back to firstSeen without history", () => {
    expect(readySince(base)).toBe(base.firstSeen);
  });
});

describe("pattern-baselines-shrinking", () => {
  /** One entropy run; `null` = no baseline metric. */
  const entropy = (
    total: number | null,
    outcome: CronRunOutcome = "ok",
  ): CronRun =>
    cronRun(
      "entropy-patrol",
      total === null ? {} : { patternBaselineTotal: total },
      { outcome },
    );
  /** `newestFirst` is the order the client returns. */
  const detect = (newestFirst: CronRun[]) =>
    detectPatternBaselinesShrinking(
      REPO,
      depsWith({ recentRuns: async () => newestFirst }),
    );
  const totals = (...newestFirst: number[]) =>
    detect(newestFirst.map((t) => entropy(t)));

  test("asks for the repo's recent entropy-patrol runs, enough to skip failures", async () => {
    const calls: [string, string, number][] = [];
    await detectPatternBaselinesShrinking(
      REPO,
      depsWith({
        recentRuns: async (cronId, repo, limit) => {
          calls.push([cronId, repo, limit]);
          return [];
        },
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.slice(0, 2)).toEqual(["entropy-patrol", REPO]);
    expect(calls[0]?.[2]).toBeGreaterThan(BASELINE_TREND_RUNS);
  });

  test("growth fails and states the numbers", async () => {
    const r = await totals(12, 10, 15);
    expect(r).toEqual({
      id: "pattern-baselines-shrinking",
      result: "fail",
      reason:
        "pattern baseline total grew to 12 from a low of 10 over the last 3 run(s)",
    });
  });

  test("a shrinking or flat baseline passes", async () => {
    expect((await totals(5, 8, 10)).result).toBe("pass");
    expect((await totals(7, 7, 7)).result).toBe("pass");
    // Spiked in between, but no higher than the window's minimum.
    expect((await totals(10, 15, 10)).result).toBe("pass");
  });

  test("a single recorded run passes", async () => {
    const r = await totals(42);
    expect(r.result).toBe("pass");
    expect(r.reason).toContain("42");
  });

  test("only the newest BASELINE_TREND_RUNS runs count", async () => {
    const flat = Array<number>(BASELINE_TREND_RUNS).fill(9);
    // The older, lower total is just outside the window.
    expect((await totals(...flat, 3)).result).toBe("pass");
    // One slot earlier it is inside the window.
    expect((await totals(...flat.slice(1), 3)).result).toBe("fail");
  });

  test("older runs without the metric do not take up window slots", async () => {
    const r = await detect([
      entropy(9),
      ...Array.from({ length: BASELINE_TREND_RUNS }, () => entropy(null)),
      entropy(3),
    ]);
    expect(r.result).toBe("fail");
  });

  test("failed runs are ignored", async () => {
    // A failed run with a low total is not a baseline, and a newer failed run
    // does not hide the newest successful one.
    const r = await detect([
      entropy(null, "failed"),
      entropy(10),
      entropy(1, "failed"),
      entropy(10, "no_op"),
    ]);
    expect(r.result).toBe("pass");
  });

  test("fails when no run is recorded", async () => {
    for (const runs of [[], [entropy(1, "failed")]]) {
      const r = await detect(runs);
      expect(r.result).toBe("fail");
      expect(r.reason).toBe("no entropy-patrol run recorded for this repo");
    }
  });

  test("fails when the newest run has no finite baseline total", async () => {
    for (const bad of [null, Number.NaN]) {
      const r = await detect([entropy(bad), entropy(5)]);
      expect(r.result).toBe("fail");
      expect(r.reason).toContain("no pattern baseline size");
    }
  });

  test("is unknown when the store is unreachable; access errors propagate", async () => {
    const failing = (e: Error) =>
      detectPatternBaselinesShrinking(
        REPO,
        depsWith({
          recentRuns: async () => {
            throw e;
          },
        }),
      );
    expect((await failing(new Error("ECONNREFUSED"))).result).toBe("unknown");
    await expect(
      failing(new AccessError("GET /cron-runs", 403)),
    ).rejects.toThrow(AccessError);
  });
});

describe("patrol-coverage", () => {
  const WINDOW_MS = PATROL_COVERAGE_DAYS * DAY_MS;
  const duplication = (total: number | undefined, coverage: unknown): CronRun =>
    cronRun(
      "duplication-patrol",
      total === undefined ? {} : { partitions_total: total },
      { machineState: { partition_coverage: coverage } },
    );
  const detect = (run: CronRun | null) =>
    detectPatrolCoverage(REPO, depsWith({ latestRun: async () => run }));

  test("asks for the repo's latest duplication-patrol run", async () => {
    const calls: [string, string][] = [];
    await detectPatrolCoverage(
      REPO,
      depsWith({
        latestRun: async (cronId, repo) => {
          calls.push([cronId, repo]);
          return null;
        },
      }),
    );
    expect(calls).toEqual([["duplication-patrol", REPO]]);
  });

  test("passes when every partition was covered within the window", async () => {
    const r = await detect(
      duplication(2, { api: before(DAY_MS), web: before(60 * DAY_MS) }),
    );
    expect(r.id).toBe("patrol-coverage");
    expect(r.result).toBe("pass");
    expect(r.reason).toContain("2 partition(s)");
  });

  test("an uncovered partition fails and states the numbers", async () => {
    const r = await detect(duplication(3, { api: before(DAY_MS) }));
    expect(r.result).toBe("fail");
    expect(r.reason).toBe(
      `2 of 3 partition(s) not covered in the last ${PATROL_COVERAGE_DAYS} days`,
    );
  });

  test("coverage exactly at the window passes; one ms older fails", async () => {
    expect(
      (await detect(duplication(1, { api: before(WINDOW_MS) }))).result,
    ).toBe("pass");
    expect(
      (await detect(duplication(1, { api: before(WINDOW_MS + 1) }))).result,
    ).toBe("fail");
  });

  test("an unparseable timestamp counts as not covered", async () => {
    for (const bad of ["", "not-a-date", 5, null]) {
      const r = await detect(duplication(2, { api: before(DAY_MS), web: bad }));
      expect(r.result).toBe("fail");
      expect(r.reason).toContain("1 of 2");
    }
  });

  test("fails when no run is recorded", async () => {
    const r = await detect(null);
    expect(r.result).toBe("fail");
    expect(r.reason).toBe("no duplication-patrol run recorded for this repo");
  });

  test("fails when the partition count is not recorded", async () => {
    for (const total of [undefined, 0, Number.NaN]) {
      const r = await detect(duplication(total, { api: before(DAY_MS) }));
      expect(r.result).toBe("fail");
      expect(r.reason).toContain("no partition count");
    }
  });

  test("fails when the coverage map is not recorded", async () => {
    for (const coverage of [undefined, null, "api", [before(DAY_MS)]]) {
      const r = await detect(duplication(1, coverage));
      expect(r.result).toBe("fail");
      expect(r.reason).toContain("no partition coverage");
    }
    const bare = cronRun("duplication-patrol", { partitions_total: 1 });
    for (const machineState of [undefined, null]) {
      const r = await detect({ ...bare, machineState });
      expect(r.result).toBe("fail");
      expect(r.reason).toContain("no partition coverage");
    }
  });
});

describe("no-stale-duplication-pattern", () => {
  const covered = { api: before(DAY_MS), web: before(DAY_MS) };
  const duplication = (coverage: unknown): CronRun =>
    cronRun(
      "duplication-patrol",
      { partitions_total: 2 },
      { machineState: { partition_coverage: coverage } },
    );
  const readyFor = (days: number): PatrolFinding => ({
    cronId: "duplication-patrol",
    repo: REPO,
    fingerprint: "f",
    status: "ready_to_propose",
    firstSeen: before(days * DAY_MS),
    lastSeen: before(DAY_MS),
    detail: null,
    history: [],
  });
  const detect = (run: CronRun | null, ready: PatrolFinding[] = []) =>
    detectNoStaleDuplicationPattern(
      REPO,
      depsWith({
        latestRun: async () => run,
        listFindings: async () => ready,
      }),
    );

  test("fails on incomplete coverage even with no ready pattern, and says why", async () => {
    expect(await detect(duplication({ api: before(DAY_MS) }))).toEqual({
      id: "no-stale-duplication-pattern",
      result: "fail",
      reason: `1 of 2 partition(s) not covered in the last ${PATROL_COVERAGE_DAYS} days`,
    });
  });

  test("fails when coverage is not recorded, with no ready pattern", async () => {
    for (const [run, why] of [
      [null, "no duplication-patrol run recorded"],
      [cronRun("duplication-patrol", {}), "no partition count"],
      [
        cronRun("duplication-patrol", { partitions_total: 1 }),
        "no partition coverage",
      ],
      [duplication({ api: "not-a-date", web: "" }), "2 of 2 partition(s)"],
    ] as const) {
      const r = await detect(run);
      expect(r.result).toBe("fail");
      expect(r.reason).toContain(why);
    }
  });

  test("passes with complete coverage and no ready pattern", async () => {
    expect((await detect(duplication(covered))).result).toBe("pass");
  });

  test("fails with complete coverage and a stale ready pattern", async () => {
    const r = await detect(duplication(covered), [
      readyFor(STALE_DUPLICATION_DAYS + 1),
    ]);
    expect(r.result).toBe("fail");
    expect(r.reason).toBe(
      `1 pattern(s) ready_to_propose for over ${STALE_DUPLICATION_DAYS} days`,
    );
  });

  test("reads the latest run once per call", async () => {
    const calls: [string, string][] = [];
    await detectNoStaleDuplicationPattern(
      REPO,
      depsWith({
        latestRun: async (cronId, repo) => {
          calls.push([cronId, repo]);
          return duplication(covered);
        },
        listFindings: async () => [],
      }),
    );
    expect(calls).toEqual([["duplication-patrol", REPO]]);
  });

  test("is unknown when either read is unreachable; access errors propagate", async () => {
    for (const source of ["latestRun", "listFindings"] as const) {
      const failing = (e: Error) =>
        detectNoStaleDuplicationPattern(
          REPO,
          depsWith({
            latestRun: async () => duplication(covered),
            [source]: async () => {
              throw e;
            },
          }),
        );
      expect((await failing(new Error("ECONNREFUSED"))).result).toBe("unknown");
      await expect(
        failing(new AccessError("GET /cron-runs", 403)),
      ).rejects.toThrow(AccessError);
    }
  });
});

describe("run-record checks and the cron-off rule", () => {
  test("both are cron-data checks with their published level and owner", () => {
    for (const [id, level, owner] of [
      ["pattern-baselines-shrinking", 4, "entropy-patrol"],
      ["patrol-coverage", 5, "duplication-patrol"],
    ] as const) {
      expect(CRON_DATA_CHECK_IDS.has(id)).toBe(true);
      expect(READINESS_CATALOGUE.find((c) => c.id === id)).toMatchObject({
        level,
        owner,
      });
    }
  });
});
