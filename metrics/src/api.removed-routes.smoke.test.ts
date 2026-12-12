/**
 * metrics/src/api.removed-routes.smoke.test.ts
 * Smoke: the token-usage, queue and cost-efficiency routes are gone on both surfaces, the
 * retained PR outcomes route still answers, and the metrics service never
 * calls the chat token usage endpoint.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";
import { createFixtureTaskStoreProvider } from "./fixtures/task-store-fixtures.ts";
import type { AdminMetricsClient } from "./lib/admin-metrics-client.ts";
import { HttpAdminMetricsClient } from "./lib/admin-metrics-client.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";
import {
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./providers/task-store-recorded.ts";

const emptyProvider: MetricsProvider = {
  query: async () => ({
    columns: [],
    results: [],
    types: [],
    hasMore: false,
    limit: 100,
  }),
};

const signedIn = () =>
  createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    {
      provider: createFixtureTaskStoreProvider(),
      sessionSecret: "",
      dashboardDevAuth: true,
    },
  );

describe("removed routes answer 404", () => {
  for (const path of [
    "/metrics/tokens",
    "/metrics/queue",
    "/metrics/cost-efficiency",
  ]) {
    test(`signed-in GET ${path} -> 404`, async () => {
      const res = await signedIn().request(`${path}?preset=7d`);
      expect(res.status).toBe(404);
    });
  }
  for (const path of [
    "/public/metrics/tokens",
    "/public/metrics/queue",
    "/public/metrics/cost-efficiency",
  ]) {
    test(`public GET ${path} -> 404`, async () => {
      const res = await createPublicMetricsApp(emptyProvider).request(path);
      expect(res.status).toBe(404);
    });
  }
});

describe("retained routes", () => {
  test("GET /metrics/pr-outcomes still answers 200", async () => {
    const res = await signedIn().request("/metrics/pr-outcomes?preset=7d");
    expect(res.status).toBe(200);
  });
});

describe("no chat token usage request", () => {
  test("HttpAdminMetricsClient has no chat token method", () => {
    const client = new HttpAdminMetricsClient("http://admin", "k");
    expect("chatTokenStats" in client).toBe(false);
  });

  test("provider reads and removed routes never reach the chat endpoint", async () => {
    const methods: string[] = [];
    const recorded = new RecordedAdminMetricsClient({
      totals: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 },
      byAgent: [],
      byCron: [],
      byModel: [],
      daily: [],
      byCronModel: [],
      byPhase: [],
    });
    const admin = new Proxy(recorded, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          methods.push(String(prop));
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as AdminMetricsClient;
    const provider = new TaskStoreProvider(
      new RecordedTaskStoreClient([], [], [], [], [], {} as never),
      admin,
    );
    const app = createMetricsApp(
      new Map(),
      makeAccountsClientMock(async () => []),
      { provider, sessionSecret: "", dashboardDevAuth: true },
    );
    for (const path of [
      "/metrics/tokens",
      "/metrics/queue",
      "/metrics/cost-efficiency",
      "/metrics/pr-outcomes",
      "/metrics/summary",
    ]) {
      await app.request(`${path}?preset=7d`);
    }
    await app.request("/dashboard");
    expect(methods).not.toContain("chatTokenStats");
    expect(methods).toContain("cronRunTokenStats");
  });
});
