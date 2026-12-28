/**
 * metrics/src/providers/task-store-provider.runs-summary.integration.test.ts
 * Integration: TaskStoreProvider.runsSummary over the recorded admin client
 * double — window and account scope passed to the admin read, per-account
 * caching, and the failing admin call.
 */

import { describe, expect, test } from "bun:test";
import type {
  AdminMetricsClient,
  RunsSummary,
} from "../lib/admin-metrics-client.ts";
import { AdminMetricsClientError } from "../lib/admin-metrics-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import { accountOnly, OWN_SCOPE } from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";
import { FaultingCronAdminMetricsClient } from "./task-store-recorded.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };
const CRON = {
  totals: ZERO,
  byAgent: [],
  byCron: [],
  byModel: [],
  daily: [],
  byCronModel: [],
  byPhase: [],
};
const GROUP = { runs: 1, costUsd: 1, tokens: ZERO, durationMs: 1000 };
const SUMMARY: RunsSummary = {
  from: null,
  to: null,
  accountId: null,
  totals: GROUP,
  byCommand: [{ command: "shipwright-review", ...GROUP }],
  byAgent: [],
  byDay: [],
};

function make(admin: ConstructorParameters<typeof TaskStoreProvider>[1]) {
  return new TaskStoreProvider(
    // biome-ignore lint/suspicious/noExplicitAny: task store unused by runsSummary
    {} as any,
    admin,
    FixedClock("2026-11-18T12:00:00.000Z"),
  );
}

describe("TaskStoreProvider.runsSummary", () => {
  test("returns the admin summary, reading the resolved window", async () => {
    const seen: unknown[] = [];
    const admin: AdminMetricsClient = {
      cronRunTokenStats: async () => CRON,
      adherenceSummary: async () => {
        throw new Error("not read here");
      },
      runsSummary: async (params) => {
        seen.push(params);
        return SUMMARY;
      },
    };
    const got = await make(admin).runsSummary(OWN_SCOPE, "7d");
    expect(got).toEqual(SUMMARY);
    const win = seen[0] as { from: string; to: string };
    expect(Date.parse(win.to) - Date.parse(win.from)).toBeGreaterThan(
      6 * 86_400_000,
    );
  });

  test("each account gets its own cached summary from one provider", async () => {
    const calls: Array<string | undefined> = [];
    const admin: AdminMetricsClient = {
      cronRunTokenStats: async () => CRON,
      adherenceSummary: async () => {
        throw new Error("not read here");
      },
      runsSummary: async (params) => {
        calls.push(params.accountId);
        return { ...SUMMARY, accountId: params.accountId ?? null };
      },
    };
    const p = make(admin);
    const all = await p.runsSummary(accountOnly(null), "7d");
    const acct9 = await p.runsSummary(accountOnly("acct-9"), "7d");
    await p.runsSummary(accountOnly("acct-9"), "7d");
    expect(all.accountId).toBeNull();
    expect(acct9.accountId).toBe("acct-9");
    expect(calls).toEqual([undefined, "acct-9"]);
  });

  test("a client without the read is a typed 501-style error", async () => {
    const admin: AdminMetricsClient = {
      cronRunTokenStats: async () => CRON,
      adherenceSummary: async () => {
        throw new Error("not read here");
      },
    };
    await expect(
      make(admin).runsSummary(OWN_SCOPE, "7d"),
    ).rejects.toBeInstanceOf(AdminMetricsClientError);
  });

  test("an admin failure propagates so the route can answer not available", async () => {
    const p = make(new FaultingCronAdminMetricsClient());
    await expect(p.runsSummary(OWN_SCOPE, "7d")).rejects.toBeInstanceOf(
      AdminMetricsClientError,
    );
  });
});
