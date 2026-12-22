/**
 * metrics/src/api.perfect-pr-reads.smoke.test.ts
 * Smoke: the perfect-pr route over a real provider on a recording fixture
 * client: one paged read serves every grouping, no account spans two
 * accounts, and a failing read answers 502 with a plain message.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp } from "./api.ts";
import { FixedClock, makeAccountsClientMock } from "./lib/test-helpers.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./providers/task-store-recorded.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };
const row = (id: string, n: number, accountId: string, repo: string) => ({
  id,
  prNumber: n,
  repo,
  accountId,
  origin: "shipwright",
  state: "merged",
  createdAt: "2026-05-01T00:00:00.000Z",
  mergedAt: "2026-06-05T08:00:00.000Z",
  verdictOutcome: "perfect",
  verdictCommits: "pass",
  verdictCi: "pass",
  verdictReview: "pass",
  title: `PR ${n}`,
  verdictMissedParts: [],
});
const prs = [row("p1", 1, "a1", "org/alpha"), row("p2", 2, "a2", "org/beta")];

function setup(failing = false) {
  const inner = new RecordedTaskStoreClient([], prs as never);
  const store = new CallCountingTaskStoreClient(
    failing
      ? (Object.assign(Object.create(inner), {
          listQualityPrs: async () => {
            throw new Error("task store unavailable");
          },
        }) as typeof inner)
      : inner,
  );
  const provider = new TaskStoreProvider(
    store,
    new RecordedAdminMetricsClient({
      totals: ZERO,
      byAgent: [],
      byCron: [],
      byModel: [],
      daily: [],
      byCronModel: [],
      byPhase: [],
    } as never),
    FixedClock("2026-06-10T12:00:00.000Z"),
    undefined,
    60_000,
  );
  const app = createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    {
      provider,
      sessionSecret: "",
      dashboardDevAuth: true,
      qualityTabEnabled: true,
    },
  );
  return { store, app };
}

describe("GET /metrics/quality/perfect-pr reads", () => {
  test("three calls for one window and no account cause one /prs read", async () => {
    const { store, app } = setup();
    const q = "/metrics/quality/perfect-pr?preset=30d";
    await app.request(`${q}&groupBy=week&includeMissed=true`);
    await app.request(`${q}&groupBy=repo`);
    await app.request(`${q}&groupBy=account`);
    expect(store.count("listQualityPrs")).toBe(1);
  });

  test("no account with fixtures in two accounts: 200 with by-account groups", async () => {
    const { app } = setup();
    const res = await app.request(
      "/metrics/quality/perfect-pr?preset=30d&groupBy=account",
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.groups.map((g: { key: string }) => g.key)).toEqual([
      "a1",
      "a2",
    ]);
    expect(body.headline).toMatchObject({ perfect: 2, missed: 0 });
  });

  test("a failing task-store read answers 502 with a plain message", async () => {
    const { app } = setup(true);
    const res = await app.request("/metrics/quality/perfect-pr?preset=30d");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: "perfect-PR figures not available",
    });
  });
});
