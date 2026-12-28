/**
 * metrics/src/providers/task-store-provider.account-merge.unit.test.ts
 * Unit (account-consistency-4.3): with all accounts selected, a repo that has
 * data in two accounts is one row, and readiness counts and the percentage are
 * recomputed from the merged rows; one account is passed through untouched.
 */

import { describe, expect, test } from "bun:test";
import type {
  CoverageSnapshotRecord,
  ReadinessSummaryRecord,
} from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import { accountOnly, OWN_SCOPE } from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";
import {
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./task-store-recorded.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };
const NOW = "2026-06-10T12:00:00.000Z";

type Snap = CoverageSnapshotRecord & { accountId: string };
const snap = (
  accountId: string,
  repo: string,
  measuredAt: string,
  linesPct: number,
): Snap => ({
  accountId,
  repo,
  commitSha: `${accountId}-${repo}-${measuredAt}`,
  linesPct,
  branchesPct: null,
  functionsPct: null,
  measuredAt,
});

function provider(coverage: Snap[] = [], readiness?: ReadinessSummaryRecord) {
  return new TaskStoreProvider(
    new RecordedTaskStoreClient([], [], coverage, [], [], readiness),
    new RecordedAdminMetricsClient({
      totals: ZERO,
      byAgent: [],
      byCron: [],
      byModel: [],
      daily: [],
      byCronModel: [],
      byPhase: [],
    }),
    FixedClock(NOW),
  );
}

describe("coverage", () => {
  const snaps = [
    snap("acc-a", "org/shared", "2026-06-09T00:00:00.000Z", 80),
    snap("acc-b", "org/shared", "2026-06-10T00:00:00.000Z", 60),
    snap("acc-a", "org/only-a", "2026-06-09T00:00:00.000Z", 90),
  ];
  const repoRows = (t: { results: unknown[][] }) =>
    t.results.filter((r) => r[0] === "repo");

  test("all accounts: a repo in two accounts is one row, the newest", async () => {
    const t = await provider(snaps).query({
      ...OWN_SCOPE,
      kind: "coverage",
      range: "7d",
      account: null,
    });
    const rows = repoRows(t);
    expect(rows.map((r) => r[1])).toEqual(["org/only-a", "org/shared"]);
    expect(rows[1][4]).toBe(60);
  });

  test("all accounts: the delta compares snapshots of the latest row's account", async () => {
    const t = await provider([
      snap("acc-a", "org/shared", "2026-06-09T00:00:00.000Z", 70),
      snap("acc-b", "org/shared", "2026-06-08T00:00:00.000Z", 20),
      snap("acc-b", "org/shared", "2026-06-10T00:00:00.000Z", 25),
    ]).query({ ...OWN_SCOPE, kind: "coverage", range: "7d", account: null });
    const rows = repoRows(t);
    expect(rows[0][4]).toBe(25);
    // vs acc-b's own previous (20), not acc-a's newer 70.
    expect(rows[0][7]).toBe(5);
  });

  test("one account: only that account's snapshots", async () => {
    const t = await provider(snaps).query({
      ...OWN_SCOPE,
      kind: "coverage",
      range: "7d",
      account: "acc-a",
    });
    const rows = repoRows(t);
    expect(rows.map((r) => [r[1], r[4]])).toEqual([
      ["org/only-a", 90],
      ["org/shared", 80],
    ]);
  });
});

describe("readiness", () => {
  const repo = (
    name: string,
    level: number,
    scoredAt: string,
    stale = false,
    rescorePending = false,
  ) => ({
    repo: name,
    level,
    failingChecks: [],
    scoredAt,
    stale,
    catalogueVersion: rescorePending ? 2 : 3,
    rescorePending,
    cronLevels: null,
    levelChange: 1,
    anyOwnerRunning: true,
    crons: [
      {
        cron: "docs-freshness",
        level,
        levelChange: 1,
        cronOff: null,
        failingAtNextLevel: false,
        openTasks: 1,
        waitingTasks: 0,
        session: `docs-freshness-${name}`,
      },
    ],
  });
  const summary = (
    repos: ReturnType<typeof repo>[],
  ): ReadinessSummaryRecord => ({
    changeWindowDays: 30,
    percentAtOrAboveFloor: 50,
    repoCount: repos.length,
    staleCount: 0,
    rescorePendingCount: 0,
    levelDistribution: { "1": 1, "3": 1 },
    repos,
    trend: [],
  });

  test("all accounts: duplicate repos merge and the ratio is recomputed from the merged counts", async () => {
    const merged = await provider(
      [],
      summary([
        repo("org/a", 1, "2026-06-08T00:00:00.000Z"),
        repo("org/a", 4, "2026-06-09T00:00:00.000Z"),
        repo("org/b", 2, "2026-06-09T00:00:00.000Z"),
      ]),
    ).readiness(accountOnly(null));
    expect(merged.repos.map((r) => [r.repo, r.level])).toEqual([
      ["org/a", 4],
      ["org/b", 2],
    ]);
    // The newest row's per-repo status fields survive the merge.
    expect(merged.repos[0]?.crons[0]?.session).toBe("docs-freshness-org/a");
    expect(merged.repos[0]?.levelChange).toBe(1);
    expect(merged.changeWindowDays).toBe(30);
    expect(merged.repoCount).toBe(2);
    expect(merged.percentAtOrAboveFloor).toBe(50);
    expect(merged.levelDistribution).toEqual({
      "1": 0,
      "3": 0,
      "2": 1,
      "4": 1,
    });
  });

  test("all accounts: rescorePendingCount is recounted from the merged rows", async () => {
    const s = summary([
      repo("org/a", 1, "2026-06-08T00:00:00.000Z", true, true),
      repo("org/a", 2, "2026-06-09T00:00:00.000Z", true, true),
      repo("org/b", 2, "2026-06-09T00:00:00.000Z", true, false),
    ]);
    s.rescorePendingCount = 2;
    const merged = await provider([], s).readiness(accountOnly(null));
    expect(merged.repos).toHaveLength(2);
    expect(merged.rescorePendingCount).toBe(1);
  });

  test("a summary with no duplicate repo is returned as is", async () => {
    const s = summary([repo("org/a", 1, "2026-06-08T00:00:00.000Z")]);
    expect(await provider([], s).readiness(accountOnly(null))).toEqual(s);
  });

  test("one account: never merged", async () => {
    const s = summary([
      repo("org/a", 1, "2026-06-08T00:00:00.000Z"),
      repo("org/a", 4, "2026-06-09T00:00:00.000Z"),
    ]);
    expect(await provider([], s).readiness(accountOnly("acc-a"))).toEqual(s);
  });
});
