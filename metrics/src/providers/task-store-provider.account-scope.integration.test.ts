/**
 * metrics/src/providers/task-store-provider.account-scope.integration.test.ts
 * Integration (account-consistency-4.3): TaskStoreProvider scoping by account
 * over the real HttpTaskStoreClient against the task-store stand-in dealt
 * across two accounts. A single account puts `accountId` on every task-store
 * and platform read; all accounts send none and return the union, with ratios
 * recomputed from the summed counts. Repos present in two accounts merge into
 * one row.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type StandIn,
  startTaskStoreStandIn,
} from "../fixtures/task-store-standin.ts";
import type {
  AdminMetricsClient,
  CronRunTokenStats,
} from "../lib/admin-metrics-client.ts";
import {
  type FetchLike,
  HttpTaskStoreClient,
} from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import type { MetricTable } from "../metrics-provider.ts";
import { accountOnly, OWN_SCOPE } from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";

const ANCHOR = "2026-06-10T12:00:00.000Z";
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };

let standIn: StandIn;

beforeAll(() => {
  standIn = startTaskStoreStandIn({
    anchor: ANCHOR,
    accounts: ["acc-a", "acc-b"],
  });
});
afterAll(() => standIn.stop());

function capturingAdmin() {
  const calls: Array<{ method: string; params: unknown }> = [];
  const client: AdminMetricsClient = {
    adherenceSummary: async () => {
      throw new Error("adherence summary is not read here");
    },
    cronRunTokenStats: async (params) => {
      calls.push({ method: "cronRunTokenStats", params });
      return {
        totals: ZERO,
        byAgent: [],
        byCron: [],
        byModel: [],
        daily: [],
        byCronModel: [],
        byPhase: [],
      } satisfies CronRunTokenStats;
    },
  };
  return { client, calls };
}

function build(account?: string) {
  const admin = capturingAdmin();
  const provider = new TaskStoreProvider(
    new HttpTaskStoreClient(standIn.url, standIn.token),
    admin.client,
    FixedClock(ANCHOR),
    undefined,
    0,
    account,
  );
  return { provider, admin };
}

const row = (t: MetricTable) =>
  Object.fromEntries(t.columns.map((c, i) => [c, t.results[0][i]]));

describe("single account", () => {
  test("every task and PR page request carries accountId", async () => {
    const { provider } = build();
    standIn.resetRequestCounts();
    await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: "30d",
      account: "acc-a",
    });
    const queries = standIn.requestQueries();
    expect(queries.length).toBeGreaterThanOrEqual(2);
    for (const q of queries) {
      expect(new URLSearchParams(q).get("accountId")).toBe("acc-a");
    }
  });

  test("only that account's rows are counted", async () => {
    const { provider } = build();
    const a = row(
      await provider.query({
        ...OWN_SCOPE,
        kind: "summary",
        range: "30d",
        account: "acc-a",
      }),
    );
    const all = row(
      await provider.query({
        ...OWN_SCOPE,
        kind: "summary",
        range: "30d",
        account: null,
      }),
    );
    expect(Number(a.tasks_completed)).toBeGreaterThan(0);
    expect(Number(a.tasks_completed)).toBeLessThan(Number(all.tasks_completed));
  });

  test("platform cron-run stats read passes accountId", async () => {
    const { provider, admin } = build();
    await provider.query({
      ...OWN_SCOPE,
      kind: "prOutcomes",
      range: "7d",
      account: "acc-b",
    });
    const sent = admin.calls.map((c) => c.params as { accountId?: string });
    expect(admin.calls.map((c) => c.method).sort()).toEqual([
      "cronRunTokenStats",
    ]);
    for (const p of sent) expect(p.accountId).toBe("acc-b");
  });

  test("the constructor account scopes queries that name none", async () => {
    const { provider, admin } = build("acc-a");
    await provider.query({ ...OWN_SCOPE, kind: "prOutcomes", range: "7d" });
    for (const c of admin.calls) {
      expect((c.params as { accountId?: string }).accountId).toBe("acc-a");
    }
  });
});

describe("all accounts", () => {
  test("no request carries accountId, on task-store or platform reads", async () => {
    const { provider, admin } = build();
    standIn.resetRequestCounts();
    await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: "30d",
      account: null,
    });
    await provider.query({
      ...OWN_SCOPE,
      kind: "prOutcomes",
      range: "30d",
      account: null,
    });
    for (const q of standIn.requestQueries()) {
      expect(new URLSearchParams(q).has("accountId")).toBe(false);
    }
    for (const c of admin.calls) {
      expect((c.params as object) && "accountId" in (c.params as object)).toBe(
        false,
      );
    }
  });

  test("counts are the sum of the accounts and ratios are recomputed from the sums", async () => {
    const { provider } = build();
    const q = (account: string | null) =>
      provider
        .query({ ...OWN_SCOPE, kind: "summary", range: "30d", account })
        .then(row);
    const [a, b, all] = await Promise.all([q("acc-a"), q("acc-b"), q(null)]);
    for (const k of [
      "tasks_completed",
      "tasks_blocked",
      "ci_gates_total",
      "ci_first_pass",
      "clean_first_review_total",
      "clean_first_review_clean",
    ]) {
      expect(Number(all[k])).toBe(Number(a[k]) + Number(b[k]));
    }
    // The ratio inputs are sums, so the rate derived from them differs from
    // the mean of the per-account rates whenever the totals are unequal.
    const rate = (r: Record<string, unknown>) =>
      Number(r.ci_first_pass) / Number(r.ci_gates_total);
    const fromSums =
      (Number(a.ci_first_pass) + Number(b.ci_first_pass)) /
      (Number(a.ci_gates_total) + Number(b.ci_gates_total));
    expect(rate(all)).toBeCloseTo(fromSums, 10);
  });

  test("a repo in two accounts yields one merged-PRs row per bucket", async () => {
    const { provider } = build();
    const merged = (account: string | null) =>
      provider.query({
        ...OWN_SCOPE,
        kind: "mergedPrsByRepo",
        range: "30d",
        groupBy: "week",
        account,
      });
    const all = await merged(null);
    const keys = all.results.map((r) => `${r[0]}|${r[1]}|${r[2]}`);
    expect(new Set(keys).size).toBe(keys.length);
    const total = (t: MetricTable) =>
      t.results.reduce((n, r) => n + Number(r[3]), 0);
    expect(total(all)).toBe(
      total(await merged("acc-a")) + total(await merged("acc-b")),
    );
  });
});

describe("other reads carry the scope on the wire", () => {
  function recordingFetch() {
    const urls: string[] = [];
    const fetchImpl: FetchLike = async (input) => {
      urls.push(input);
      const path = new URL(input).pathname;
      const body = path.startsWith("/coverage-snapshots")
        ? { snapshots: [] }
        : path === "/system-crons"
          ? { systemCrons: [] }
          : path === "/readiness/summary"
            ? {
                percentAtOrAboveFloor: null,
                repoCount: 0,
                staleCount: 0,
                levelDistribution: {},
                repos: [],
                trend: [],
              }
            : { tasks: [], prs: [], nextCursor: null };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(body),
        json: async () => body,
      };
    };
    const provider = new TaskStoreProvider(
      new HttpTaskStoreClient("http://ts", "k", fetchImpl),
      capturingAdmin().client,
      FixedClock(ANCHOR),
      undefined,
      0,
    );
    return { provider, urls };
  }
  const accountIds = (urls: string[]) =>
    urls.map((u) => new URL(u).searchParams.get("accountId"));

  test("coverage, readiness and system crons send accountId for one account", async () => {
    const { provider, urls } = recordingFetch();
    await provider.query({
      ...OWN_SCOPE,
      kind: "coverage",
      range: "7d",
      account: "acc-a",
    });
    await provider.readiness(accountOnly("acc-a"));
    await provider.systemCrons(accountOnly("acc-a"), "7d");
    expect(urls.length).toBeGreaterThanOrEqual(3);
    expect(accountIds(urls).every((a) => a === "acc-a")).toBe(true);
  });

  test("and none for all accounts", async () => {
    const { provider, urls } = recordingFetch();
    await provider.query({
      ...OWN_SCOPE,
      kind: "coverage",
      range: "7d",
      account: null,
    });
    await provider.readiness(accountOnly(null));
    await provider.systemCrons(accountOnly(null), "7d");
    expect(urls.length).toBeGreaterThanOrEqual(3);
    expect(accountIds(urls).every((a) => a === null)).toBe(true);
  });
});
