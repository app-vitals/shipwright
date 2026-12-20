/**
 * metrics/src/providers/task-store-provider.operations-summary.integration.test.ts
 * Integration (metrics-operations-tab-5.1): the Operations headline fields on
 * the summary, computed by TaskStoreProvider over recorded task-store data.
 * Covers the range-independent 7-day figure, Shipwright share counts,
 * merge-to-deployed (null when no task has both timestamps), cron tasks
 * created (equal to the system-crons table sum), the waiting count from the
 * sessions waiting list, no-coverage repos, and account/public scoping.
 */

import { describe, expect, test } from "bun:test";
import type {
  CoverageSnapshotRecord,
  PrRecord,
  SystemCronRecord,
  TaskRecord,
  WaitingSessionRecord,
} from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import type { QueryDateRange } from "../metrics-provider.ts";
import { OWN_SCOPE } from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./task-store-recorded.ts";

const NOW = "2026-06-10T12:00:00.000Z";
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };
const STATS = {
  totals: ZERO,
  byAgent: [],
  byCron: [],
  byModel: [],
  daily: [],
  byCronModel: [],
  byPhase: [],
};

const pr = (
  n: number,
  repo: string,
  origin: PrRecord["origin"],
  mergedAt: string | null,
  accountId = "acc-a",
): PrRecord & { accountId: string } => ({
  id: `pr-${n}`,
  repo,
  prNumber: n,
  reviewState: "approved",
  state: mergedAt ? "merged" : "open",
  origin,
  createdAt: "2026-05-01T00:00:00.000Z",
  mergedAt,
  accountId,
});

const PRS = [
  // inside the 7-day window
  pr(1, "org/alpha", "shipwright", "2026-06-09T10:00:00.000Z"),
  pr(2, "org/gamma", "human", "2026-06-08T10:00:00.000Z"),
  // 30-day window only
  pr(3, "org/beta", "shipwright", "2026-05-26T10:00:00.000Z"),
  pr(4, "org/alpha", "dependency_bot", "2026-05-20T10:00:00.000Z"),
  // open: never counted as merged
  pr(5, "org/delta", "shipwright", null),
  // other account
  pr(6, "org/other", "shipwright", "2026-06-09T09:00:00.000Z", "acc-b"),
];

const task = (
  id: string,
  mergedAt: string | null,
  deployedAt: string | null,
  accountId = "acc-a",
): TaskRecord & { accountId: string } => ({
  id,
  status: deployedAt ? "deployed" : "merged",
  repo: "org/alpha",
  pr: null,
  mergedAt,
  deployedAt,
  createdAt: "2026-06-01T00:00:00.000Z",
  accountId,
});

const TASKS = [
  task("T-1", "2026-06-09T10:00:00.000Z", "2026-06-09T16:00:00.000Z"), // 6h
  task("T-2", "2026-06-08T10:00:00.000Z", "2026-06-08T12:00:00.000Z"), // 2h
  task("T-3", "2026-06-07T10:00:00.000Z", null), // merged, never deployed
  task("T-4", "2026-06-09T10:00:00.000Z", "2026-06-09T11:00:00.000Z", "acc-b"),
];

const COVERAGE: Array<CoverageSnapshotRecord & { accountId: string }> = [
  {
    repo: "org/alpha",
    commitSha: "a1",
    measuredAt: "2026-06-05T00:00:00.000Z",
    linesPct: 80,
    branchesPct: null,
    functionsPct: null,
    accountId: "acc-a",
  },
];

const CRONS: Array<SystemCronRecord & { accountId: string }> = [
  {
    id: "test-readiness",
    name: "Test readiness",
    enabled: true,
    schedule: "0 7 * * *",
    accountId: "acc-a",
  },
  {
    id: "test-readiness",
    name: "Test readiness",
    enabled: true,
    schedule: "0 7 * * *",
    accountId: "acc-b",
  },
];

const cronTask = (
  id: string,
  status: TaskRecord["status"],
  prNumber: number | null,
  accountId = "acc-a",
): TaskRecord & { accountId: string } => ({
  id: `SC-test-readiness-${id}`,
  status,
  repo: "org/alpha",
  pr: prNumber,
  source: "system-cron",
  originKind: "cron",
  originRef: "test-readiness",
  createdAt: "2026-06-09T05:00:00.000Z",
  accountId,
});

const CRON_TASKS = [
  cronTask("a", "merged", 1),
  cronTask("b", "pending", null),
  cronTask("c", "cancelled", null),
  cronTask("d", "merged", 6, "acc-b"),
];

const WAITING: Array<WaitingSessionRecord & { accountId: string }> = [
  {
    id: "s1",
    state: "waiting",
    accountId: "acc-a",
    waitingTasks: [
      { id: "W-1", kind: "hitl", title: "Rotate key" },
      { id: "W-2", kind: "blocked", title: "Blocked" },
    ],
  },
  {
    id: "s2",
    state: "waiting",
    accountId: "acc-a",
    waitingTasks: [{ id: "W-3", kind: "pr_blocked", title: "PR" }],
  },
  {
    id: "s3",
    state: "waiting",
    accountId: "acc-b",
    waitingTasks: [{ id: "W-9", kind: "hitl", title: "Other account" }],
  },
];

function build(opts?: {
  repo?: string;
  account?: string;
  tasks?: TaskRecord[];
  waiting?: WaitingSessionRecord[];
}) {
  const store = new CallCountingTaskStoreClient(
    new RecordedTaskStoreClient(
      opts?.tasks ?? TASKS,
      PRS,
      COVERAGE,
      CRONS,
      CRON_TASKS,
      undefined,
      true,
      undefined,
      opts?.waiting ?? WAITING,
    ),
  );
  const provider = new TaskStoreProvider(
    store,
    new RecordedAdminMetricsClient(STATS),
    FixedClock(NOW),
    opts?.repo,
    60_000,
    opts?.account,
  );
  return { store, provider };
}

async function summary(
  provider: TaskStoreProvider,
  range: QueryDateRange = "30d",
): Promise<Record<string, unknown>> {
  const t = await provider.query({ ...OWN_SCOPE, kind: "summary", range });
  return Object.fromEntries(t.columns.map((c, i) => [c, t.results[0][i]]));
}

describe("operations summary — merged PRs and 7-day count", () => {
  test("the 7-day count does not change with the selected range", async () => {
    const { provider } = build({ account: "acc-a" });
    const a = await summary(provider, "30d");
    const b = await summary(build({ account: "acc-a" }).provider, "7d");
    const c = await summary(build({ account: "acc-a" }).provider, "today");
    expect(a.shipwright_prs_merged_7d).toBe(1);
    expect(b.shipwright_prs_merged_7d).toBe(1);
    expect(c.shipwright_prs_merged_7d).toBe(1);
    // ...while the in-range count does follow the range.
    expect(a.shipwright_prs_merged).toBe(2);
    expect(b.shipwright_prs_merged).toBe(1);
    expect(c.shipwright_prs_merged).toBe(0);
  });

  test("the 7-day figure costs one extra windowed PR read, none when the range is 7d", async () => {
    const wide = build({ account: "acc-a" });
    await summary(wide.provider, "30d");
    expect(wide.store.count("listPrs")).toBe(2);
    const same = build({ account: "acc-a" });
    await summary(same.provider, "7d");
    expect(same.store.count("listPrs")).toBe(1);
  });
});

describe("operations summary — Shipwright share", () => {
  test("returns merged Shipwright PRs and all merged PRs in range", async () => {
    const s = await summary(build({ account: "acc-a" }).provider, "30d");
    // merged in 30d for acc-a: #1 (sw), #2 (human), #3 (sw), #4 (bot)
    expect(s.shipwright_prs_merged).toBe(2);
    expect(s.merged_prs_total).toBe(4);
  });

  test("open PRs and other accounts are excluded", async () => {
    const s = await summary(build({ account: "acc-b" }).provider, "30d");
    expect(s.shipwright_prs_merged).toBe(1);
    expect(s.merged_prs_total).toBe(1);
  });
});

describe("operations summary — merge to deployed", () => {
  test("means only tasks with both timestamps and returns their count", async () => {
    const s = await summary(build({ account: "acc-a" }).provider, "30d");
    expect(s.avg_merge_to_deployed_hours).toBe(4);
    expect(s.merge_to_deployed_tasks).toBe(2);
  });

  test("is null, not zero, when no task has both timestamps", async () => {
    const { provider } = build({
      account: "acc-a",
      tasks: [task("T-3", "2026-06-07T10:00:00.000Z", null)],
    });
    const s = await summary(provider, "30d");
    expect(s.avg_merge_to_deployed_hours).toBeNull();
    expect(s.merge_to_deployed_tasks).toBe(0);
  });
});

describe("operations summary — cron tasks", () => {
  test("tasks created equals the system-crons table sum for the same range and account", async () => {
    for (const account of ["acc-a", "acc-b"]) {
      const { provider } = build({ account });
      const s = await summary(provider, "30d");
      const table = await provider.systemCrons(OWN_SCOPE, "30d");
      const sumCreated = table.crons.reduce(
        (n, c) => n + c.tasksCreated.count,
        0,
      );
      const sumShipped = table.crons.reduce(
        (n, c) => n + c.buckets.shipped.count,
        0,
      );
      expect(s.cron_tasks_created).toBe(sumCreated);
      expect(s.cron_tasks_shipped).toBe(sumShipped);
    }
    const a = await summary(build({ account: "acc-a" }).provider, "30d");
    expect(a.cron_tasks_created).toBe(3);
    expect(a.cron_tasks_shipped).toBe(1);
  });

  test("a public (repo-scoped) provider carries no fleet-wide cron figure", async () => {
    const s = await summary(build({ repo: "org/alpha" }).provider, "30d");
    expect(s.cron_tasks_created).toBeNull();
    expect(s.cron_tasks_shipped).toBeNull();
  });
});

describe("operations summary — waiting on a person", () => {
  test("equals the waiting tasks on the sessions waiting list for the account", async () => {
    const a = await summary(build({ account: "acc-a" }).provider);
    expect(a.waiting_on_person).toBe(3);
    const b = await summary(build({ account: "acc-b" }).provider);
    expect(b.waiting_on_person).toBe(1);
  });

  test("is zero with no waiting sessions and null for the public provider", async () => {
    const none = await summary(
      build({ account: "acc-a", waiting: [] }).provider,
    );
    expect(none.waiting_on_person).toBe(0);
    const pub = await summary(build({ repo: "org/alpha" }).provider);
    expect(pub.waiting_on_person).toBeNull();
  });

  test("the sessions read is cached across summaries", async () => {
    const { store, provider } = build({ account: "acc-a" });
    await summary(provider, "30d");
    await summary(provider, "7d");
    expect(store.count("listWaitingSessions")).toBe(1);
  });
});

describe("operations summary — repos with no coverage", () => {
  test("lists repos that merged PRs in range and have no snapshot", async () => {
    const s30 = await summary(build({ account: "acc-a" }).provider, "30d");
    // alpha has a snapshot; beta and gamma merged PRs and have none.
    expect(s30.no_coverage_repos).toEqual(["org/beta", "org/gamma"]);
    const s7 = await summary(build({ account: "acc-a" }).provider, "7d");
    expect(s7.no_coverage_repos).toEqual(["org/gamma"]);
  });

  test("a repo with a snapshot is never listed, and open-PR repos are ignored", async () => {
    const s = await summary(build({ account: "acc-a" }).provider, "30d");
    expect(s.no_coverage_repos).not.toContain("org/alpha");
    expect(s.no_coverage_repos).not.toContain("org/delta");
  });
});
