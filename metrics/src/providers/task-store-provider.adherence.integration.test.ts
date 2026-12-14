/**
 * metrics/src/providers/task-store-provider.adherence.integration.test.ts
 * Integration (metrics-quality-tab 5.8): TaskStoreProvider.adherenceSummary
 * over the recorded admin client double, including the failing admin call.
 */

import { describe, expect, test } from "bun:test";
import type { AdherenceSummary } from "../lib/admin-metrics-client.ts";
import { AdminMetricsClientError } from "../lib/admin-metrics-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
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
    expect(await p.adherenceSummary("7d")).toEqual(SUMMARY);
  });

  test("an admin failure propagates so the route can answer not available", async () => {
    const p = make(new FaultingCronAdminMetricsClient());
    await expect(p.adherenceSummary("7d")).rejects.toBeInstanceOf(
      AdminMetricsClientError,
    );
  });
});
