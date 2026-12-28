/**
 * metrics/src/providers/task-store-provider.page-load.integration.test.ts
 * Integration: one dashboard page load through TaskStoreProvider over a
 * call-counting recorded task-store double. Every metric kind the dashboard
 * requests for one window must cost exactly one task list read and one PR list
 * read; a second load inside the TTL must issue no task-store read at all
 * (nothing bypasses the cache). Also covers the public provider's separate
 * scope, the subset derivation for merged PRs, and the reads that used to go
 * straight to the client (system crons, the zero-PR warning, PR outcomes).
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { CronRunTokenStats } from "../lib/admin-metrics-client.ts";
import type {
  CoverageSnapshotRecord,
  PrRecord,
  SystemCronRecord,
  TaskRecord,
} from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import type { MetricQuery, QueryDateRange } from "../metrics-provider.ts";
import { OWN_SCOPE } from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./task-store-recorded.ts";

const NOW = "2026-06-10T12:00:00.000Z";
const RANGE: QueryDateRange = "7d";

const TASKS: TaskRecord[] = [
  {
    id: "AB-1.1",
    status: "merged",
    repo: "org/alpha",
    pr: 1,
    startedAt: "2026-06-05T08:00:00.000Z",
    completedAt: "2026-06-05T12:00:00.000Z",
    createdAt: "2026-06-05T07:00:00.000Z",
    ciFixAttempts: 0,
  },
  {
    id: "AB-1.2",
    status: "blocked",
    repo: "org/beta",
    startedAt: "2026-06-06T08:00:00.000Z",
    createdAt: "2026-06-06T07:00:00.000Z",
  },
];

const PRS: PrRecord[] = [
  {
    id: "pr-1",
    repo: "org/alpha",
    prNumber: 1,
    reviewState: "approved",
    state: "merged",
    origin: "shipwright",
    createdAt: "2026-06-05T10:00:00.000Z",
    mergedAt: "2026-06-05T12:00:00.000Z",
    commitCount: 3,
    reviewCycles: 1,
    patchCycles: 0,
  },
  {
    id: "pr-2",
    repo: "org/beta",
    prNumber: 2,
    reviewState: "pending",
    state: "open",
    origin: "human",
    createdAt: "2026-06-07T10:00:00.000Z",
    mergedAt: null,
  },
  {
    id: "pr-3",
    repo: "org/beta",
    prNumber: 3,
    reviewState: "posted",
    state: "merged",
    origin: "dependency_bot",
    createdAt: "2026-06-08T10:00:00.000Z",
    mergedAt: "2026-06-08T11:00:00.000Z",
  },
  // Reviewed Shipwright merge in the other repo (clean-first-review scoping).
  {
    id: "pr-4",
    repo: "org/beta",
    prNumber: 4,
    reviewState: "approved",
    state: "merged",
    origin: "shipwright",
    createdAt: "2026-06-08T12:00:00.000Z",
    mergedAt: "2026-06-08T13:00:00.000Z",
    reviewCycles: 2,
    patchCycles: 1,
  },
];

const COVERAGE: CoverageSnapshotRecord[] = [
  {
    repo: "org/alpha",
    commitSha: "a1",
    measuredAt: "2026-06-05T00:00:00.000Z",
    linesPct: 80,
    branchesPct: null,
    functionsPct: null,
  },
  {
    repo: "org/alpha",
    commitSha: "a2",
    measuredAt: "2026-06-08T00:00:00.000Z",
    linesPct: 82,
    branchesPct: null,
    functionsPct: null,
  },
];

const SYSTEM_CRONS: SystemCronRecord[] = [
  {
    id: "test-readiness",
    name: "Test readiness",
    enabled: true,
    schedule: "0 7 * * *",
    accountId: "acct-1",
  },
];

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };
const CRON_STATS: CronRunTokenStats = {
  totals: ZERO,
  byAgent: [],
  byCron: [],
  byModel: [],
  daily: [],
  byCronModel: [],
  byPhase: [],
  baselines: [
    {
      contextFingerprint: "fp-a",
      baselineModel: "m",
      phase: "dev-task",
      runs: 1,
      avgContextTokens: 1,
      minContextTokens: 1,
      maxContextTokens: 1,
      avgTurns: null,
      avgToolCalls: null,
      firstSeen: "2026-06-01T00:00:00.000Z",
      lastSeen: "2026-06-09T00:00:00.000Z",
    },
  ],
};
/** Every MetricQuery kind the dashboard requests on one page load. */
const DASHBOARD_KINDS: MetricQuery[] = [
  { ...OWN_SCOPE, kind: "summary", range: RANGE },
  { ...OWN_SCOPE, kind: "trends", range: RANGE, groupBy: "day" },
  { ...OWN_SCOPE, kind: "featuresTasks", range: RANGE },
  { ...OWN_SCOPE, kind: "featuresCi", range: RANGE },
  { ...OWN_SCOPE, kind: "mergedPrsByRepo", range: RANGE, groupBy: "day" },
  { ...OWN_SCOPE, kind: "coverage", range: RANGE },
];

function setup(repo?: string, tasks = TASKS, prs = PRS) {
  const clock = FixedClock(NOW);
  const store = new CallCountingTaskStoreClient(
    new RecordedTaskStoreClient(tasks, prs, COVERAGE, SYSTEM_CRONS),
  );
  const provider = new TaskStoreProvider(
    store,
    new RecordedAdminMetricsClient(CRON_STATS),
    clock,
    repo,
  );
  return { clock, store, provider };
}

const pageLoad = (provider: TaskStoreProvider) =>
  Promise.all(DASHBOARD_KINDS.map((q) => provider.query(q)));

describe("TaskStoreProvider page load — one read per query shape", () => {
  test("every dashboard metric kind for one window costs one task list read and one PR list read", async () => {
    const { store, provider } = setup();
    await pageLoad(provider);
    expect(store.count("listTasks")).toBe(1);
    expect(store.count("listPrs")).toBe(1);
  });

  test("the operations headline adds one 7-day PR read only when the range is wider, and one read each for sessions and coverage", async () => {
    const { store, provider } = setup();
    await pageLoad(provider);
    expect(store.count("listWaitingSessions")).toBe(1);
    expect(store.count("listLatestCoverage")).toBe(1);

    const wide = setup();
    await wide.provider.query({ ...OWN_SCOPE, kind: "summary", range: "30d" });
    expect(wide.store.count("listTasks")).toBe(1);
    // The window read plus the independent last-7-days read.
    expect(wide.store.count("listPrs")).toBe(2);
    expect(wide.store.count("listWaitingSessions")).toBe(1);
  });

  test("the task read requests the deploy-time column", async () => {
    const { store, provider } = setup();
    await provider.query({ ...OWN_SCOPE, kind: "summary", range: RANGE });
    // The recorded double projects to TASK_RECORD_FIELDS; deployedAt must survive.
    const rows = await new RecordedTaskStoreClient(
      [{ ...TASKS[0], deployedAt: "2026-06-05T20:00:00.000Z" }],
      [],
    ).listTasks({});
    expect(rows[0].deployedAt).toBe("2026-06-05T20:00:00.000Z");
    expect(store.count("listTasks")).toBe(1);
  });

  test("the same holds when the dashboard requests kinds one after another", async () => {
    const { store, provider } = setup();
    for (const q of DASHBOARD_KINDS) await provider.query(q);
    expect(store.count("listTasks")).toBe(1);
    expect(store.count("listPrs")).toBe(1);
  });

  test("a second page load inside the TTL issues no task-store read at all", async () => {
    const { store, provider } = setup();
    await pageLoad(provider);
    await provider.readiness(OWN_SCOPE);
    await provider.systemCrons(OWN_SCOPE, RANGE);
    const before = store.calls.length;

    await pageLoad(provider);
    await provider.readiness(OWN_SCOPE);
    await provider.systemCrons(OWN_SCOPE, RANGE);
    expect(store.calls.length).toBe(before);
  });

  test("a different window gets its own read", async () => {
    const { store, provider } = setup();
    await provider.query({ ...OWN_SCOPE, kind: "summary", range: "7d" });
    await provider.query({ ...OWN_SCOPE, kind: "summary", range: "30d" });
    expect(store.count("listTasks")).toBe(2);
    expect(store.count("listPrs")).toBe(2);
  });

  test("reads are refetched once the TTL has passed", async () => {
    const { clock, store, provider } = setup();
    await provider.query({ ...OWN_SCOPE, kind: "summary", range: RANGE });
    clock.advance(60_001);
    await provider.query({ ...OWN_SCOPE, kind: "summary", range: RANGE });
    expect(store.count("listTasks")).toBe(2);
  });
});

describe("TaskStoreProvider merged PRs — derived from the window read", () => {
  test("mergedPrsByRepo issues no state-filtered read and matches a direct merged-state read", async () => {
    const { store, provider } = setup();
    const derived = await provider.query({
      ...OWN_SCOPE,
      kind: "mergedPrsByRepo",
      range: RANGE,
      groupBy: "day",
    });
    expect(store.count("listPrs")).toBe(1);
    const params = store.calls.find((c) => c.method === "listPrs")?.params as {
      state?: string;
    };
    expect(params.state).toBeUndefined();

    // The derived rows equal what the server-side state filter returns.
    const direct = await new RecordedTaskStoreClient([], PRS).listPrs({
      from: "2026-06-04T07:00:00.000Z",
      to: "2026-06-11T06:59:59.999Z",
      state: "merged",
    });
    const count = derived.results.reduce(
      (n, r) => n + Number(r[derived.columns.indexOf("count")]),
      0,
    );
    expect(count).toBe(direct.length);
    expect(direct.length).toBe(3);
  });

  test("day and week groupings share the same cached window read", async () => {
    const { store, provider } = setup();
    await provider.query({
      ...OWN_SCOPE,
      kind: "mergedPrsByRepo",
      range: RANGE,
      groupBy: "day",
    });
    await provider.query({
      ...OWN_SCOPE,
      kind: "mergedPrsByRepo",
      range: RANGE,
      groupBy: "week",
    });
    expect(store.count("listPrs")).toBe(1);
  });
});

describe("TaskStoreProvider scope isolation", () => {
  test("the public provider's scoped reads never collide with the authenticated provider's", async () => {
    const clock = FixedClock(NOW);
    const store = new CallCountingTaskStoreClient(
      new RecordedTaskStoreClient(TASKS, PRS),
    );
    const admin = new RecordedAdminMetricsClient(CRON_STATS);
    const authed = new TaskStoreProvider(store, admin, clock);
    const pub = new TaskStoreProvider(store, admin, clock, "org/alpha");

    const a = await authed.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: RANGE,
    });
    const p = await pub.query({ ...OWN_SCOPE, kind: "summary", range: RANGE });

    const taskReads = store.calls
      .filter((c) => c.method === "listTasks")
      .map((c) => (c.params as { repo?: string }).repo);
    expect(taskReads).toEqual([undefined, "org/alpha"]);

    const blocked = (t: typeof a) =>
      t.results[0][t.columns.indexOf("tasks_blocked")];
    expect(blocked(a)).toBe(1);
    expect(blocked(p)).toBe(0);
    const reviews = (t: typeof a) =>
      t.results[0][t.columns.indexOf("clean_first_review_total")];
    expect(reviews(a)).toBe(2);
    expect(reviews(p)).toBe(1);
  });
});

describe("TaskStoreProvider — reads that used to bypass the cache", () => {
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warn = spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  test("system-cron reads are cached and the zero-PR warning shares their PR read", async () => {
    // Completed task, no PR in window → summary fires the zero-PR warning.
    const { store, provider } = setup(undefined, TASKS, [
      { ...PRS[1], createdAt: "2026-01-01T00:00:00.000Z" },
    ]);
    await provider.query({ ...OWN_SCOPE, kind: "summary", range: RANGE });
    const first = await provider.systemCrons(OWN_SCOPE, RANGE);
    const second = await provider.systemCrons(OWN_SCOPE, RANGE);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(store.count("listPrsUpdatedSince")).toBe(1);
    expect(store.count("listSystemCrons")).toBe(1);
    expect(store.count("listCronTasks")).toBe(SYSTEM_CRONS.length);
    expect(second.crons).toEqual(first.crons);
  });

  test("system-cron metadata keeps reporting generation time on a cached read", async () => {
    const { clock, provider } = setup();
    const first = await provider.systemCrons(OWN_SCOPE, RANGE);
    clock.advance(5_000);
    const second = await provider.systemCrons(OWN_SCOPE, RANGE);
    expect(first.meta.generatedAt).toBe(NOW);
    expect(second.meta.generatedAt).toBe(
      new Date(Date.parse(NOW) + 5_000).toISOString(),
    );
  });

  test("PR outcomes read is cached under its own window key", async () => {
    const { store, provider } = setup();
    await provider.query({ ...OWN_SCOPE, kind: "summary", range: RANGE });
    await provider.query({ ...OWN_SCOPE, kind: "prOutcomes", range: RANGE });
    await provider.query({ ...OWN_SCOPE, kind: "prOutcomes", range: RANGE });
    // One window read for summary, one for the baselines window.
    expect(store.count("listPrs")).toBe(2);
  });

  test("coverage and readiness reads are cached", async () => {
    const { store, provider } = setup();
    await provider.query({ ...OWN_SCOPE, kind: "coverage", range: RANGE });
    await provider.query({ ...OWN_SCOPE, kind: "coverage", range: RANGE });
    await provider.readiness(OWN_SCOPE);
    await provider.readiness(OWN_SCOPE);
    expect(store.count("listLatestCoverage")).toBe(1);
    expect(store.count("listCoverageHistory")).toBe(2); // window + per-repo
    expect(store.count("getReadinessSummary")).toBe(1);
  });
});

describe("TaskStoreProvider — projected vs full records", () => {
  // Full-width rows carry columns the dashboard never reads; the projected
  // double strips them. Every metric kind must be identical either way.
  const withExtras = <T extends object>(rows: T[]): T[] =>
    rows.map((r, i) => ({
      ...r,
      title: `row ${i}`,
      hitl: false,
      description: "unprojected column",
      accountId: "acct-1",
    }));
  const build = (projected: boolean) => {
    const store = new RecordedTaskStoreClient(
      withExtras(TASKS),
      withExtras(PRS),
      COVERAGE,
      SYSTEM_CRONS,
      [],
      undefined,
      projected,
    );
    return new TaskStoreProvider(
      store,
      new RecordedAdminMetricsClient(CRON_STATS),
      FixedClock(NOW),
    );
  };

  test("the projecting double strips non-requested columns", async () => {
    const store = new RecordedTaskStoreClient(
      withExtras(TASKS),
      withExtras(PRS),
    );
    const [t] = await store.listTasks({});
    const [p] = await store.listPrs({});
    expect("title" in t).toBe(false);
    expect("description" in t).toBe(false);
    expect("accountId" in p).toBe(false);
    expect(t.id).toBe("AB-1.1");
  });

  test("every metric kind is identical from projected and full records", async () => {
    const full = build(false);
    const projected = build(true);
    const allKinds: MetricQuery[] = [
      ...DASHBOARD_KINDS,
      { ...OWN_SCOPE, kind: "prOutcomes", range: RANGE },
    ];
    // Every MetricQuery kind is covered (a new kind must be added above).
    const covered = new Set(allKinds.map((q) => q.kind));
    const source = await Bun.file(
      new URL("../metrics-provider.ts", import.meta.url),
    ).text();
    const declared = [...source.matchAll(/\{\s*kind:\s*"(\w+)"/g)].map(
      (m) => m[1],
    );
    for (const k of declared) expect(covered.has(k as never)).toBe(true);
    for (const q of allKinds) {
      const a = await full.query(q);
      const b = await projected.query(q);
      expect({ kind: q.kind, ...b }).toEqual({ kind: q.kind, ...a });
    }
    expect(await projected.systemCrons(OWN_SCOPE, RANGE)).toEqual(
      await full.systemCrons(OWN_SCOPE, RANGE),
    );
  });
});
