/**
 * metrics/src/providers/task-store-provider.adherence.integration.test.ts
 * Integration (metrics-quality-tab 5.8): TaskStoreProvider.adherenceSummary
 * over the recorded admin client double, including the failing admin call.
 */

import { describe, expect, test } from "bun:test";
import type {
  AdherenceSummary,
  AdminMetricsClient,
} from "../lib/admin-metrics-client.ts";
import { AdminMetricsClientError } from "../lib/admin-metrics-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import {
  accountOnly,
  OWN_SCOPE,
  QUALITY_EXPORT_COLUMNS,
} from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";
import {
  FaultingCronAdminMetricsClient,
  RecordedAdminMetricsClient,
} from "./task-store-recorded.ts";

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
const SUMMARY: AdherenceSummary = {
  from: null,
  to: null,
  accountId: null,
  commands: [
    {
      command: "dev-task",
      runs: 4,
      adherentRuns: 3,
      steps: [
        {
          stepNumber: "5",
          title: "Dispatch",
          proofKind: "apiCall",
          followed: 3,
          skipped: 1,
          skippedWithReason: 0,
          skippedNoReason: 1,
          skippedNoReasonGiven: 0,
          skippedNotRecorded: 1,
          skippedWithReasonBySource: {},
          unmeasured: 0,
        },
      ],
    },
  ],
};

function make(admin: ConstructorParameters<typeof TaskStoreProvider>[1]) {
  return new TaskStoreProvider(
    // biome-ignore lint/suspicious/noExplicitAny: task store unused by adherenceSummary
    {} as any,
    admin,
    FixedClock("2026-11-18T12:00:00.000Z"),
  );
}

describe("TaskStoreProvider.adherenceSummary", () => {
  test("returns the admin summary for the range", async () => {
    const p = make(new RecordedAdminMetricsClient(CRON, SUMMARY));
    expect(await p.adherenceSummary(OWN_SCOPE, "7d")).toEqual(SUMMARY);
  });

  test("each account gets its own cached summary from one provider", async () => {
    const calls: Array<string | undefined> = [];
    const admin: AdminMetricsClient = {
      cronRunTokenStats: async () => CRON,
      adherenceSummary: async (params) => {
        calls.push(params.accountId);
        return { ...SUMMARY, accountId: params.accountId ?? null };
      },
    };
    const p = make(admin);
    const all = await p.adherenceSummary(accountOnly(null), "7d");
    const acct9 = await p.adherenceSummary(accountOnly("acct-9"), "7d");
    expect(all.accountId).toBeNull();
    expect(acct9.accountId).toBe("acct-9");
    expect(calls).toEqual([undefined, "acct-9"]);
  });

  test("an admin failure propagates so the route can answer not available", async () => {
    const p = make(new FaultingCronAdminMetricsClient());
    await expect(p.adherenceSummary(OWN_SCOPE, "7d")).rejects.toBeInstanceOf(
      AdminMetricsClientError,
    );
  });
});

describe("TaskStoreProvider adherence export", () => {
  async function exportRows(summary: AdherenceSummary) {
    const p = make(new RecordedAdminMetricsClient(CRON, summary));
    const rows: unknown[][] = [];
    for await (const row of p.exportRows(
      OWN_SCOPE,
      "quality/adherence",
      "7d",
    )) {
      rows.push(row);
    }
    return rows;
  }

  const BEFORE = ["dev-task", "Dispatch", "apiCall", 3, 1, 0, 1, 0, null];

  test("appends the no-reason split after the existing columns", async () => {
    expect(QUALITY_EXPORT_COLUMNS["quality/adherence"]).toEqual([
      "command",
      "step",
      "proof_kind",
      "followed",
      "skipped",
      "skipped_with_reason",
      "skipped_no_reason",
      "unmeasured",
      "plugin_version",
      "skipped_no_reason_given",
      "skipped_not_recorded",
    ]);
    expect(await exportRows(SUMMARY)).toEqual([[...BEFORE, 0, 1]]);
  });

  test("leaves the new cells empty for an older admin response", async () => {
    const [command] = SUMMARY.commands;
    const older: AdherenceSummary = {
      ...SUMMARY,
      commands: [
        {
          ...command,
          steps: command.steps.map(
            ({ skippedNoReasonGiven, skippedNotRecorded, ...step }) => step,
          ),
        },
      ],
    };
    expect(await exportRows(older)).toEqual([
      [...BEFORE, undefined, undefined],
    ]);
  });
});

describe("TaskStoreProvider skipped-steps export", () => {
  type Params = Parameters<
    NonNullable<AdminMetricsClient["adherenceSkippedSteps"]>
  >[0];

  /** An admin double serving `total` dev-task rows, `pageSize` at a time. */
  function pagedAdmin(total: number, pageSize: number, truncatedAt?: number) {
    const calls: Params[] = [];
    const admin: AdminMetricsClient = {
      cronRunTokenStats: async () => CRON,
      adherenceSummary: async () => SUMMARY,
      adherenceSkippedSteps: async (p) => {
        calls.push(p);
        const count = p.command === "dev-task" ? total : 0;
        const offset = p.offset ?? 0;
        const rows = Array.from(
          { length: Math.max(0, Math.min(pageSize, count - offset)) },
          (_, i) => ({
            command: "dev-task",
            runId: `run-${offset + i}`,
            startedAt: "2026-11-17T10:00:00.000Z",
            repo: "org/repo",
            prNumber: 7,
            stepNumber: "6",
            title: "Simplify",
            status: "skipped" as const,
            reason: "not recorded",
            reasonSource: null,
          }),
        );
        const end = offset + rows.length;
        return {
          from: p.from ?? null,
          to: p.to ?? null,
          accountId: p.accountId ?? null,
          command: null,
          repo: null,
          agent: null,
          total: count,
          limit: p.limit ?? 100,
          offset,
          nextOffset: end < count ? end : null,
          rows,
          ...(offset === truncatedAt ? { truncated: true as const } : {}),
        };
      },
    };
    return { admin, calls };
  }

  const read = async (provider: TaskStoreProvider, account: string) => {
    const rows = [];
    for await (const row of provider.exportRows(
      accountOnly(account),
      "quality/adherence-skipped",
      { from: "2026-11-17", to: "2026-11-17" },
    ))
      rows.push(row);
    return rows;
  };

  test("follows nextOffset and returns every row, in the export columns", async () => {
    const { admin, calls } = pagedAdmin(5, 2);
    const rows = await read(make(admin), "acct-1");
    expect(rows.map((r) => r[1])).toEqual([
      "run-0",
      "run-1",
      "run-2",
      "run-3",
      "run-4",
    ]);
    expect(rows[0]).toEqual([
      "dev-task",
      "run-0",
      "2026-11-17T10:00:00.000Z",
      "org/repo",
      7,
      "6",
      "Simplify",
      "not recorded",
      "",
    ]);
    expect(rows[0]).toHaveLength(
      QUALITY_EXPORT_COLUMNS["quality/adherence-skipped"].length,
    );
    expect(calls.map((c) => [c.command, c.offset])).toEqual([
      ["dev-task", 0],
      ["dev-task", 2],
      ["dev-task", 4],
      ["review", 0],
      ["patch", 0],
    ]);
    for (const c of calls) {
      expect(c).toMatchObject({
        accountId: "acct-1",
        limit: 1000,
        from: "2026-11-17T08:00:00.000Z",
        to: "2026-11-18T07:59:59.999Z",
      });
    }
  });

  test("reads fresh on every export", async () => {
    const { admin, calls } = pagedAdmin(1, 2);
    const provider = make(admin);
    await read(provider, "acct-1");
    await read(provider, "acct-1");
    expect(calls).toHaveLength(6);
  });

  test("a truncated page fails the export rather than emitting partial rows", async () => {
    const { admin } = pagedAdmin(5, 2, 2);
    const seen: unknown[] = [];
    const run = async () => {
      for await (const row of make(admin).exportRows(
        accountOnly("acct-1"),
        "quality/adherence-skipped",
        "7d",
      ))
        seen.push(row);
    };
    await expect(run()).rejects.toThrow("truncated");
    expect(seen).toHaveLength(2);
  });
});
