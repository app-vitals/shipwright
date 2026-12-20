/**
 * metrics/src/providers/task-store-provider.scope.unit.test.ts
 * Unit: the required Scope argument of every MetricsProvider method reaches
 * the upstream reads unchanged: account only, account plus repos, and the
 * named scopes (accountOnly, OWN_SCOPE) for reads that carry no repo filter.
 */

import { describe, expect, test } from "bun:test";
import type {
  AdminMetricsClient,
  RunsSummary,
} from "../lib/admin-metrics-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import { accountOnly, OWN_SCOPE, scopeOf } from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };
const GROUP = { runs: 1, costUsd: 1, tokens: ZERO, durationMs: 1000 };
const SUMMARY: RunsSummary = {
  from: null,
  to: null,
  accountId: null,
  totals: GROUP,
  byCommand: [],
  byAgent: [],
  byDay: [],
};

/** Records the params of each perfect-PR (account + repos) read. */
function prReads() {
  const seen: Array<{ accountId?: string; repo?: unknown }> = [];
  const taskStore = {
    listQualityPrs: async (params: { accountId?: string; repo?: unknown }) => {
      seen.push({ accountId: params.accountId, repo: params.repo });
      return [];
    },
  };
  return { seen, taskStore };
}

/** Records the params of each runs-summary (account only) admin read. */
function adminReads() {
  const seen: Array<{ accountId?: string }> = [];
  const admin = {
    runsSummary: async (params: { accountId?: string }) => {
      seen.push({ accountId: params.accountId });
      return SUMMARY;
    },
  } as unknown as AdminMetricsClient;
  return { seen, admin };
}

const CLOCK = FixedClock("2026-11-18T12:00:00.000Z");

describe("scope helpers", () => {
  test("OWN_SCOPE keeps the provider's own account and repos", () => {
    expect(OWN_SCOPE).toEqual({ account: undefined, repos: undefined });
  });

  test("accountOnly names a read with no repo filter", () => {
    expect(accountOnly("acc-a")).toEqual({
      account: "acc-a",
      repos: undefined,
    });
    expect(accountOnly(null)).toEqual({ account: null, repos: undefined });
  });

  test("scopeOf carries both the account and the repo filter", () => {
    expect(scopeOf("acc-a", ["org/x"])).toEqual({
      account: "acc-a",
      repos: ["org/x"],
    });
  });
});

describe("TaskStoreProvider scope pass-through", () => {
  test("a scope argument is required on every method (compile-time)", () => {
    const provider = new TaskStoreProvider({} as never, {} as never, CLOCK);
    // @ts-expect-error scope is required
    void (() => provider.perfectPr("7d"));
    // @ts-expect-error scope is required
    void (() => provider.runsSummary("7d"));
    // @ts-expect-error scope is required
    void (() => provider.readinessCatalogue());
    expect(true).toBe(true);
  });

  test("account only: the account is sent and no repo narrows the read", async () => {
    const { seen, taskStore } = prReads();
    const provider = new TaskStoreProvider(
      taskStore as never,
      {} as never,
      CLOCK,
    );
    await provider.perfectPr(accountOnly("acc-a"), "7d");
    expect(seen).toEqual([{ accountId: "acc-a", repo: undefined }]);
  });

  test("account plus repos: both reach the store read", async () => {
    const { seen, taskStore } = prReads();
    const provider = new TaskStoreProvider(
      taskStore as never,
      {} as never,
      CLOCK,
    );
    await provider.perfectPr(scopeOf("acc-a", ["org/x"]), "7d");
    expect(seen).toHaveLength(1);
    expect(seen[0].accountId).toBe("acc-a");
    expect(seen[0].repo).toBeDefined();
    expect(JSON.stringify(seen[0].repo)).toContain("org/x");
  });

  test("all accounts (null) sends no account to the store", async () => {
    const { seen, taskStore } = prReads();
    const provider = new TaskStoreProvider(
      taskStore as never,
      {} as never,
      CLOCK,
      undefined,
      60_000,
      "acc-own",
    );
    await provider.perfectPr(accountOnly(null), "7d");
    expect(seen).toEqual([{ accountId: undefined, repo: undefined }]);
  });

  test("OWN_SCOPE keeps the account the provider was built for", async () => {
    const { seen, taskStore } = prReads();
    const provider = new TaskStoreProvider(
      taskStore as never,
      {} as never,
      CLOCK,
      undefined,
      60_000,
      "acc-own",
    );
    await provider.perfectPr(OWN_SCOPE, "7d");
    expect(seen).toEqual([{ accountId: "acc-own", repo: undefined }]);
  });

  test("an intentionally repo-less read ignores a repo filter and sends the account", async () => {
    const { seen, admin } = adminReads();
    const provider = new TaskStoreProvider({} as never, admin, CLOCK);
    await provider.runsSummary(accountOnly("acc-a"), "7d");
    await provider.runsSummary(scopeOf("acc-b", ["org/x"]), "7d");
    expect(seen).toEqual([{ accountId: "acc-a" }, { accountId: "acc-b" }]);
  });

  test("the unscoped readiness catalogue takes a named scope", async () => {
    const catalogue = { checks: [] };
    const provider = new TaskStoreProvider(
      { getReadinessCatalogue: async () => catalogue } as never,
      {} as never,
      CLOCK,
    );
    expect(await provider.readinessCatalogue(OWN_SCOPE)).toBe(
      catalogue as never,
    );
  });
});
