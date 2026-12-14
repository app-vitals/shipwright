/**
 * metrics/src/providers/task-store-provider.plan.integration.test.ts
 * Integration (metrics-quality-tab-5.10): TaskStoreProvider.backToThePlan()
 * over recorded tasks, PRs and plan documents. The joins and counting rules
 * (shared PRs, no-PR tasks, the ten-task threshold, unstamped plans) run
 * against the recorded double; no mock.module(), no globals.
 */

import { describe, expect, test } from "bun:test";
import type {
  PlanDocumentRecord,
  PlanTaskRecord,
  PrRecord,
  TaskRecord,
  VerdictPrRecord,
} from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./task-store-recorded.ts";

const CLOCK = FixedClock("2026-06-10T12:00:00.000Z");
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };
const IN_RANGE = "2026-06-08T10:00:00.000Z";
const OLD = "2026-04-01T10:00:00.000Z";

type Task = TaskRecord & PlanTaskRecord & { accountId?: string };
type Pr = PrRecord & VerdictPrRecord & { accountId?: string };

const task = (id: string, extra: Partial<Task> = {}): Task => ({
  id,
  status: "merged",
  repo: "org/alpha",
  completedAt: IN_RANGE,
  createdAt: IN_RANGE,
  ...extra,
});

const PERFECT = {
  verdictOutcome: "perfect",
  verdictCommits: "pass",
  verdictCi: "pass",
  verdictReview: "pass",
} as const;
const MISSED = {
  verdictOutcome: "missed",
  verdictCommits: "miss",
  verdictCi: "pass",
  verdictReview: "unknown",
} as const;

const pr = (n: number, v: Partial<Pr>, extra: Partial<Pr> = {}): Pr => ({
  repo: "org/alpha",
  prNumber: n,
  createdAt: IN_RANGE,
  mergedAt: IN_RANGE,
  ...v,
  ...extra,
});

const doc = (id: string, extra: Partial<PlanDocumentRecord> = {}) =>
  ({
    id,
    session: `sess-${id}`,
    kind: "plan",
    ...extra,
  }) as PlanDocumentRecord & { accountId?: string };

function makeProvider(
  tasks: Task[],
  prs: Pr[],
  documents: Array<PlanDocumentRecord & { accountId?: string }>,
  account?: string,
) {
  const client = new CallCountingTaskStoreClient(
    new RecordedTaskStoreClient(
      tasks,
      prs,
      [],
      [],
      [],
      undefined,
      true,
      undefined,
      [],
      2,
      documents,
    ),
  );
  const admin = new RecordedAdminMetricsClient({
    totals: ZERO,
    byAgent: [],
    byCron: [],
    byModel: [],
    daily: [],
    byCronModel: [],
    byPhase: [],
  });
  return {
    client,
    provider: new TaskStoreProvider(
      client,
      admin,
      CLOCK,
      undefined,
      60_000,
      account,
    ),
  };
}

const planTasks = (planId: string, n: number, extra: Partial<Task> = {}) =>
  Array.from({ length: n }, (_, i) =>
    task(`${planId}-${i}`, { planDocumentId: planId, ...extra }),
  );

describe("backToThePlan() grouping by planned complexity and model", () => {
  const tasks = [
    task("A", { complexity: 2, model: "sonnet", repo: "org/alpha", pr: 1 }),
    // shares PR 1 with A: takes the same verdict
    task("B", { complexity: 2, model: "sonnet", repo: "org/alpha", pr: 1 }),
    task("C", { complexity: 2, model: "opus", repo: "org/alpha", pr: 2 }),
    // no PR: counted as a task, in no rate
    task("D", { complexity: 2, model: "sonnet", pr: null }),
    // blank verdict: counted as a task, in no rate
    task("E", { complexity: 3, model: "opus", pr: 3 }),
    // no planned complexity or model
    task("F", { complexity: null, model: null, pr: 1 }),
    // outside the range
    task("G", { complexity: 2, model: "sonnet", pr: 1, completedAt: OLD }),
  ];
  const prs = [
    pr(1, PERFECT),
    pr(2, MISSED),
    pr(3, { verdictOutcome: "blank", verdictCommits: "unknown" }),
    // same number in another repo must not leak into org/alpha's PR 1
    pr(1, MISSED, { repo: "org/beta" }),
  ];

  test("two tasks sharing a PR each take its verdict; no-PR and blank tasks are in no rate", async () => {
    const { provider } = makeProvider(tasks, prs, []);
    const res = await provider.backToThePlan("7d");

    const c2 = res.byComplexity.find((g) => g.key === "2");
    expect(c2).toEqual({
      key: "2",
      tasks: 4, // A, B, C, D
      commits: { pass: 2, known: 3 },
      ci: { pass: 3, known: 3 },
      review: { pass: 2, known: 2 },
      overall: { pass: 2, known: 3 },
    });
    const c3 = res.byComplexity.find((g) => g.key === "3");
    expect(c3?.tasks).toBe(1);
    expect(c3?.overall).toEqual({ pass: 0, known: 0 });
    expect(res.byComplexity.map((g) => g.key)).toEqual(["2", "3", null]);

    const sonnet = res.byModel.find((g) => g.key === "sonnet");
    expect(sonnet?.tasks).toBe(3); // A, B, D (G is out of range)
    expect(sonnet?.overall).toEqual({ pass: 2, known: 2 });
    expect(res.byModel.map((g) => g.key)).toEqual(["opus", "sonnet", null]);
  });

  test("reads tasks with its own field list and documents unpaged", async () => {
    const { provider, client } = makeProvider(tasks, prs, []);
    const res = await provider.backToThePlan("7d");
    expect(client.count("listPlanTasks")).toBe(1);
    expect(client.count("listVerdictPrs")).toBe(1);
    expect(client.count("listPlanDocuments")).toBe(1);
    expect(client.count("listTasks")).toBe(0);
    expect(res.from < res.to).toBe(true);
    expect(res.meta.accountId).toBeNull();
  });
});

describe("backToThePlan() plans", () => {
  test("a plan with nine tasks is omitted, one with ten is listed", async () => {
    const { provider } = makeProvider(
      [...planTasks("p9", 9), ...planTasks("p10", 10)],
      [],
      [doc("p9"), doc("p10")],
    );
    const res = await provider.backToThePlan("7d");
    expect(res.plans.map((p) => p.planDocumentId)).toEqual(["p10"]);
    expect(res.plans[0].tasks).toBe(10);
  });

  test("tasks outside the range do not count toward the ten", async () => {
    const { provider } = makeProvider(
      [
        ...planTasks("p", 9),
        task("old", { planDocumentId: "p", completedAt: OLD }),
      ],
      [],
      [doc("p")],
    );
    expect((await provider.backToThePlan("7d")).plans).toEqual([]);
  });

  test("lists the stamp, and a plan document with no stamp as unstamped", async () => {
    const { provider } = makeProvider(
      [...planTasks("st", 10), ...planTasks("un", 10)],
      [],
      [
        doc("st", {
          pluginVersion: "1.4.0",
          model: "claude-x",
          ranBy: "person",
        }),
        doc("un"),
      ],
    );
    const { plans } = await provider.backToThePlan("7d");
    expect(plans.find((p) => p.planDocumentId === "st")).toMatchObject({
      session: "sess-st",
      pluginVersion: "1.4.0",
      model: "claude-x",
      ranBy: "person",
      stamped: true,
    });
    expect(plans.find((p) => p.planDocumentId === "un")).toMatchObject({
      session: "sess-un",
      pluginVersion: null,
      stamped: false,
    });
  });

  test("share perfect is pass out of known over the plan's tasks", async () => {
    const tasks = [
      ...planTasks("pl", 4, { pr: 1 }),
      ...planTasks("pl2", 6, { pr: 2 }),
    ].map((t, i) => ({ ...t, planDocumentId: "pl", id: `T${i}` }));
    const { provider } = makeProvider(
      [...tasks, task("none", { planDocumentId: "pl", pr: null })],
      [pr(1, PERFECT), pr(2, MISSED)],
      [doc("pl")],
    );
    const { plans } = await provider.backToThePlan("7d");
    expect(plans).toHaveLength(1);
    expect(plans[0].tasks).toBe(11);
    expect(plans[0].perfect).toEqual({ pass: 4, known: 10 });
  });
});

describe("backToThePlan() account scope", () => {
  test("an account-scoped provider reads and counts only that account", async () => {
    const tasks = [
      ...planTasks("pa", 10, { accountId: "acc-a" }),
      ...planTasks("pb", 10, { accountId: "acc-b" }),
    ];
    const docs = [
      doc("pa", { accountId: "acc-a" } as Partial<PlanDocumentRecord>),
      doc("pb", { accountId: "acc-b" } as Partial<PlanDocumentRecord>),
    ];
    const { provider } = makeProvider(tasks, [], docs);
    const all = await provider.backToThePlan("7d");
    expect(all.plans).toHaveLength(2);
    const one = await provider.backToThePlan("7d", "acc-a");
    expect(one.plans.map((p) => p.planDocumentId)).toEqual(["pa"]);
    expect(one.meta.accountId).toBe("acc-a");
  });
});
