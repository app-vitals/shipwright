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
import type { ExportGroup } from "../metrics-provider.ts";
import { FixedClock } from "../lib/test-helpers.ts";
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
    const rows = await collect(provider.exportRows("headline", "7d", ACC_B));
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
    await collect(provider.exportRows("system-crons", "7d", ACC_A));
    await collect(provider.exportRows("system-crons", "7d", ACC_A));
    expect(counting.count("exportTaskPages")).toBe(2);
    expect(counting.count("listPrsUpdatedSince")).toBe(2);
  });

  test("system crons reuse the bucket outcome and key on the cron id", async () => {
    const { provider } = build();
    const rows = await collect(
      provider.exportRows("system-crons", "7d", ACC_B),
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
    const rows = await collect(provider.exportRows("coverage", "7d", ACC_A));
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
    expect(await collect(provider.exportRows("coverage", "7d", ACC_B))).toEqual(
      [],
    );
  });

  test("readiness is one line per failing check, or one with the level", async () => {
    const { provider } = build();
    const rows = await collect(provider.exportRows("readiness", "7d", ACC_A));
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
    for (const g of groups) await collect(provider.exportRows(g, "7d", null));
  });
});
