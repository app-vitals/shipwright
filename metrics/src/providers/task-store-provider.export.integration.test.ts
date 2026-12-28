/**
 * Integration (metrics-operations-tab-6.2): TaskStoreProvider.exportRows over
 * the recorded task-store double — paging, fresh reads and every group's rows.
 */

import { describe, expect, test } from "bun:test";
import {
  ACC_A,
  ACC_B,
  twoAccountDataset,
} from "../fixtures/two-account-fixtures.ts";
import type { AdminMetricsClient } from "../lib/admin-metrics-client.ts";
import type { CsvCell } from "../lib/csv.ts";
import type { CoverageSnapshotRecord } from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import {
  accountOnly,
  type ExportGroup,
  QUALITY_EXPORT_COLUMNS,
} from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedTaskStoreClient,
} from "./task-store-recorded.ts";

const ANCHOR = "2026-06-10T12:00:00.000Z";
const DATA = twoAccountDataset(ANCHOR);
const admin = {} as AdminMetricsClient;

const COVERAGE: CoverageSnapshotRecord[] = [
  {
    repo: "org/shared",
    commitSha: "abc",
    linesPct: 50,
    branchesPct: null,
    functionsPct: 100,
    measuredAt: "2026-06-09T00:00:00.000Z",
    linesCovered: 5,
    linesTotal: 10,
    branchesCovered: null,
    branchesTotal: null,
    functionsCovered: 2,
    functionsTotal: 2,
    accountId: ACC_A,
  } as CoverageSnapshotRecord,
];

function build(pageSize = 2) {
  const counting = new CallCountingTaskStoreClient(
    new RecordedTaskStoreClient(
      DATA.tasks,
      DATA.prs,
      COVERAGE,
      DATA.systemCrons,
      DATA.cronTasks,
      {
        changeWindowDays: 30,
        percentAtOrAboveFloor: null,
        repoCount: 2,
        staleCount: 0,
        levelDistribution: {},
        trend: [],
        repos: [
          {
            repo: "org/a",
            level: 1,
            failingChecks: [
              { id: "c1", level: 2, owner: "own-1" },
              { id: "c2", level: 2, owner: "own-2" },
            ],
          },
          { repo: "org/b", level: 5, failingChecks: [] },
        ],
      } as never,
      true,
      undefined,
      [],
      pageSize,
    ),
  );
  return {
    counting,
    provider: new TaskStoreProvider(
      counting,
      admin,
      FixedClock(ANCHOR),
      undefined,
      60_000,
    ),
  };
}

async function collect(it: AsyncIterable<CsvCell[]>) {
  const out: CsvCell[][] = [];
  for await (const r of it) out.push(r);
  return out;
}

describe("TaskStoreProvider.exportRows", () => {
  test("a multi-page task export holds every completed task exactly once", async () => {
    const { provider, counting } = build(1);
    const rows = await collect(
      provider.exportRows(accountOnly(ACC_B), "headline", "7d"),
    );
    const ids = rows.map((r) => r[0]);
    expect(ids.sort()).toEqual(
      [
        "SC-cron-b-20260610T000000Z-o-n",
        "SC-cron-b-20260610T060000Z-o-n",
        "SC-cron-shared-20260610T020000Z-o-n",
        "SC-cron-shared-20260610T030000Z-o-n",
        "TA-2.1",
        "TA-2.2",
        "TA-2.3",
      ].sort(),
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(counting.count("exportTaskPages")).toBe(1);
  });

  test("reads bypass the cache: a repeat export re-reads the store", async () => {
    const { provider, counting } = build();
    await collect(
      provider.exportRows(accountOnly(ACC_A), "system-crons", "7d"),
    );
    await collect(
      provider.exportRows(accountOnly(ACC_A), "system-crons", "7d"),
    );
    expect(counting.count("exportTaskPages")).toBe(2);
    expect(counting.count("listPrsUpdatedSince")).toBe(2);
  });

  test("system crons reuse the bucket outcome and key on the cron id", async () => {
    const { provider } = build();
    const rows = await collect(
      provider.exportRows(accountOnly(ACC_B), "system-crons", "7d"),
    );
    expect(rows.map((r) => [r[0], r[2]]).sort()).toEqual([
      ["cron-b", "shipped"],
      ["cron-b", "shipped"],
      ["cron-shared", "shipped"],
      ["cron-shared", "shipped"],
    ]);
  });

  test("coverage rows carry covered and total counts", async () => {
    const { provider } = build();
    const rows = await collect(
      provider.exportRows(accountOnly(ACC_A), "coverage", "7d"),
    );
    expect(rows).toEqual([
      [
        "org/shared",
        "abc",
        5,
        10,
        null,
        null,
        2,
        2,
        "2026-06-09T00:00:00.000Z",
      ],
    ]);
    expect(
      await collect(provider.exportRows(accountOnly(ACC_B), "coverage", "7d")),
    ).toEqual([]);
  });

  test("readiness is one line per failing check, or one with the level", async () => {
    const { provider } = build();
    const rows = await collect(
      provider.exportRows(accountOnly(ACC_A), "readiness", "7d"),
    );
    expect(rows).toEqual([
      ["org/a", 1, "c1", "own-1"],
      ["org/a", 1, "c2", "own-2"],
      ["org/b", 5, undefined, undefined],
    ]);
  });

  test("every group answers", async () => {
    const { provider } = build();
    const groups: ExportGroup[] = [
      "merged-prs",
      "headline",
      "system-crons",
      "coverage",
      "readiness",
    ];
    for (const g of groups)
      await collect(provider.exportRows(accountOnly(null), g, "7d"));
  });
});

// ─── Quality export: perfect PR (metrics-quality-tab-6.1) ───────────────────

function qpr(n: number, extra: Record<string, unknown> = {}) {
  return {
    id: `q${n}`,
    accountId: ACC_A,
    repo: "org/shared",
    prNumber: n,
    state: "merged",
    origin: "shipwright",
    title: `PR ${n}`,
    createdAt: "2026-06-08T00:00:00.000Z",
    mergedAt: `2026-06-09T0${n}:00:00.000Z`,
    commitsAtOpen: 3,
    commitsAtMerge: 3,
    reviewCycles: 1,
    patchCycles: 0,
    verdictOutcome: "perfect",
    verdictCommits: "pass",
    verdictCi: "pass",
    verdictReview: "pass",
    verdictMissedParts: [],
    verdictEvaluatedAt: "2026-06-09T09:00:00.000Z",
    ...extra,
  };
}

function buildQuality(pageSize: number) {
  const prs = [
    qpr(1),
    qpr(2, {
      verdictOutcome: "missed",
      verdictCi: "miss",
      verdictMissedParts: ["ci"],
    }),
    qpr(3),
    qpr(4),
    qpr(5),
    qpr(6, { origin: "human" }),
    qpr(7, { mergedAt: "2026-01-01T00:00:00.000Z" }),
    qpr(8, { accountId: ACC_B }),
    qpr(9, { verdictOutcome: null, mergedAt: "2026-06-09T00:00:00.000Z" }),
  ];
  const tasks = [
    {
      id: "T-1",
      repo: "org/shared",
      pr: 1,
      accountId: ACC_A,
      ciFixAttempts: 0,
    },
    {
      id: "T-2",
      repo: "org/shared",
      pr: 2,
      accountId: ACC_A,
      ciFixAttempts: 2,
    },
    {
      id: "T-2b",
      repo: "org/shared",
      pr: 2,
      accountId: ACC_A,
      ciFixAttempts: 1,
    },
  ];
  const counting = new CallCountingTaskStoreClient(
    new RecordedTaskStoreClient(
      tasks as never,
      prs as never,
      [],
      [],
      [],
      undefined,
      true,
      undefined,
      [],
      pageSize,
    ),
  );
  return {
    counting,
    provider: new TaskStoreProvider(
      counting,
      admin,
      FixedClock(ANCHOR),
      undefined,
      60_000,
    ),
  };
}

describe("TaskStoreProvider.exportRows quality/perfect-pr", () => {
  test("a multi-page read holds every Shipwright PR in range exactly once", async () => {
    const { provider, counting } = buildQuality(2);
    const rows = await collect(
      provider.exportRows(accountOnly(ACC_A), "quality/perfect-pr", "30d"),
    );
    const numbers = rows.map((r) => r[1]);
    expect(numbers.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(counting.count("exportPrPages")).toBe(1);
  });

  test("rows follow the documented columns", async () => {
    const { provider } = buildQuality(2);
    const rows = await collect(
      provider.exportRows(accountOnly(ACC_A), "quality/perfect-pr", "30d"),
    );
    const cols = QUALITY_EXPORT_COLUMNS["quality/perfect-pr"];
    const missed = rows.find((r) => r[1] === 2) as CsvCell[];
    expect(missed).toHaveLength(cols.length);
    const by = (c: string) => missed[cols.indexOf(c)];
    expect(by("repo")).toBe("org/shared");
    expect(by("title")).toBe("PR 2");
    expect(by("commits_at_open")).toBe(3);
    expect(by("ci_fix_attempts")).toBe(3);
    expect(by("outcome")).toBe("missed");
    expect(by("parts_missed")).toBe("ci");
    expect(by("tasks")).toBe("T-2;T-2b");
  });

  test("entry_point comes from the PR's first task: plan and spec reads prd, plan alone plan-session, no origin unknown", async () => {
    const prs = [qpr(1), qpr(2), qpr(3), qpr(4)];
    const tasks = [
      {
        id: "T-1",
        repo: "org/shared",
        pr: 1,
        accountId: ACC_A,
        planDocumentId: "plan-1",
        specDocumentId: "spec-1",
      },
      // second task on PR 1 does not change the answer: first task wins
      {
        id: "T-1b",
        repo: "org/shared",
        pr: 1,
        accountId: ACC_A,
        originKind: "cron",
      },
      {
        id: "T-2",
        repo: "org/shared",
        pr: 2,
        accountId: ACC_A,
        planDocumentId: "plan-1",
      },
      { id: "T-3", repo: "org/shared", pr: 3, accountId: ACC_A },
      {
        id: "T-4",
        repo: "org/shared",
        pr: 4,
        accountId: ACC_A,
        originKind: "skill",
      },
    ];
    const counting = new CallCountingTaskStoreClient(
      new RecordedTaskStoreClient(
        tasks as never,
        prs as never,
        [],
        [],
        [],
        undefined,
        true,
        undefined,
        [],
        2,
      ),
    );
    const provider = new TaskStoreProvider(
      counting,
      admin,
      FixedClock(ANCHOR),
      undefined,
      60_000,
    );
    const rows = await collect(
      provider.exportRows(accountOnly(ACC_A), "quality/perfect-pr", "30d"),
    );
    const col =
      QUALITY_EXPORT_COLUMNS["quality/perfect-pr"].indexOf("entry_point");
    expect(col).toBeGreaterThan(-1);
    const byPr = Object.fromEntries(rows.map((r) => [r[1], r[col]]));
    expect(byPr).toEqual({
      1: "prd",
      2: "plan-session",
      3: "unknown",
      4: "skill",
    });
  });

  test("reads bypass the cache: a repeat export re-reads the store", async () => {
    const { provider, counting } = buildQuality(2);
    await collect(
      provider.exportRows(accountOnly(ACC_A), "quality/perfect-pr", "30d"),
    );
    await collect(
      provider.exportRows(accountOnly(ACC_A), "quality/perfect-pr", "30d"),
    );
    expect(counting.count("exportPrPages")).toBe(2);
  });
});

// ─── Quality export: back to the plan ───────────────────────────────────────

describe("TaskStoreProvider.exportRows quality/plan", () => {
  test("every task on a PR takes the starting point of the PR's first task", async () => {
    const at = { createdAt: "2026-06-08T00:00:00.000Z" };
    const tasks = [
      {
        id: "P-1",
        repo: "org/shared",
        pr: 1,
        accountId: ACC_A,
        planDocumentId: "plan-1",
        specDocumentId: "spec-1",
        ...at,
      },
      // a cron task on the same PR reads prd too, not its own "cron"
      {
        id: "P-1b",
        repo: "org/shared",
        pr: 1,
        accountId: ACC_A,
        originKind: "cron",
        ...at,
      },
    ];
    const provider = new TaskStoreProvider(
      new RecordedTaskStoreClient(
        tasks as never,
        [qpr(1)] as never,
        [],
        [],
        [],
        undefined,
        true,
        undefined,
        [],
        1,
      ),
      admin,
      FixedClock(ANCHOR),
      undefined,
      60_000,
    );
    const rows = await collect(
      provider.exportRows(accountOnly(ACC_A), "quality/plan", "30d"),
    );
    const cols = QUALITY_EXPORT_COLUMNS["quality/plan"];
    const id = cols.indexOf("id");
    const entry = cols.indexOf("entry_point");
    expect(entry).toBeGreaterThan(-1);
    expect(Object.fromEntries(rows.map((r) => [r[id], r[entry]]))).toEqual({
      "P-1": "prd",
      "P-1b": "prd",
    });
  });
});

// ─── Quality export: reviewers (metrics-quality-tab-6.4) ─────────────────────

function rf(n: number, extra: Record<string, unknown> = {}) {
  return {
    id: `f${n}`,
    accountId: ACC_A,
    prRecordId: `q${n % 2 === 0 ? 2 : 1}`,
    repo: "org/shared",
    passKey: "commit:abc",
    reviewers: ["a", "b"],
    verification: "verified",
    posted: n % 2 === 0,
    file: null,
    line: null,
    title: `Finding ${n}`,
    severity: "important",
    category: "security",
    confidence: 85,
    criteriaCoverage: "no_task",
    threadId: "PRRT_1",
    outcome: "fixed",
    createdAt: `2026-06-09T0${n}:00:00.000Z`,
    ...extra,
  };
}

// A finding stored before severity, category and confidence existed: the keys
// are absent from the store's record.
function rfLegacy(n: number) {
  const row: Record<string, unknown> = { ...rf(n) };
  delete row.severity;
  delete row.category;
  delete row.confidence;
  delete row.criteriaCoverage;
  delete row.threadId;
  delete row.outcome;
  return row;
}

function buildReviewers(pageSize: number) {
  const prs = [qpr(1), qpr(2)];
  const findings = [
    rf(1),
    rf(2),
    rfLegacy(3),
    rf(4),
    rf(5),
    rf(6, { createdAt: "2026-01-01T00:00:00.000Z" }),
    rf(7, { accountId: ACC_B }),
    rf(8, { prRecordId: "unknown" }),
  ];
  const counting = new CallCountingTaskStoreClient(
    new RecordedTaskStoreClient(
      [],
      prs as never,
      [],
      [],
      [],
      undefined,
      true,
      undefined,
      [],
      pageSize,
      [],
      undefined,
      [],
      [],
      undefined,
      findings as never,
    ),
  );
  return {
    counting,
    provider: new TaskStoreProvider(
      counting,
      admin,
      FixedClock(ANCHOR),
      undefined,
      60_000,
    ),
  };
}

describe("TaskStoreProvider.exportRows quality/reviewers", () => {
  test("a multi-page read holds every in-range finding of the account exactly once", async () => {
    const { provider, counting } = buildReviewers(2);
    const rows = await collect(
      provider.exportRows(accountOnly(ACC_A), "quality/reviewers", "30d"),
    );
    expect(rows.map((r) => r[8]).sort()).toEqual([
      "Finding 1",
      "Finding 2",
      "Finding 3",
      "Finding 4",
      "Finding 5",
      "Finding 8",
    ]);
    expect(counting.count("exportReviewFindingPages")).toBe(1);
  });

  test("rows follow the documented columns, resolving the PR number", async () => {
    const { provider } = buildReviewers(2);
    const rows = await collect(
      provider.exportRows(accountOnly(ACC_A), "quality/reviewers", "30d"),
    );
    const cols = QUALITY_EXPORT_COLUMNS["quality/reviewers"];
    const row = rows.find((r) => r[8] === "Finding 2") as CsvCell[];
    expect(row).toHaveLength(cols.length);
    const by = (c: string) => row[cols.indexOf(c)];
    expect(by("repo")).toBe("org/shared");
    expect(by("pr_number")).toBe(2);
    expect(by("pass")).toBe("commit:abc");
    expect(by("reviewers")).toBe("a;b");
    expect(by("verification")).toBe("verified");
    expect(by("posted")).toBe(true);
    expect(by("file")).toBeNull();
    expect(by("severity")).toBe("important");
    expect(by("category")).toBe("security");
    expect(by("confidence")).toBe(85);
    expect(by("criteria_coverage")).toBe("no_task");
    expect(by("thread_id")).toBe("PRRT_1");
    expect(by("outcome")).toBe("fixed");
    const orphan = rows.find((r) => r[8] === "Finding 8") as CsvCell[];
    expect(orphan[1]).toBeUndefined();
  });

  test("a finding stored before the new fields exports blank severity, category and confidence", async () => {
    const { provider } = buildReviewers(2);
    const rows = await collect(
      provider.exportRows(accountOnly(ACC_A), "quality/reviewers", "30d"),
    );
    const cols = QUALITY_EXPORT_COLUMNS["quality/reviewers"];
    const row = rows.find((r) => r[8] === "Finding 3") as CsvCell[];
    expect(row).toHaveLength(cols.length);
    expect(row.slice(cols.indexOf("severity"))).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  test("the new columns follow title in the documented order", () => {
    const cols = QUALITY_EXPORT_COLUMNS["quality/reviewers"];
    expect(cols.slice(cols.indexOf("title"))).toEqual([
      "title",
      "severity",
      "category",
      "confidence",
      "criteria_coverage",
      "plugin_version",
      "thread_id",
      "outcome",
    ]);
  });

  test("reads bypass the cache: a repeat export re-reads the store", async () => {
    const { provider, counting } = buildReviewers(2);
    await collect(
      provider.exportRows(accountOnly(ACC_A), "quality/reviewers", "30d"),
    );
    await collect(
      provider.exportRows(accountOnly(ACC_A), "quality/reviewers", "30d"),
    );
    expect(counting.count("exportReviewFindingPages")).toBe(2);
  });
});
