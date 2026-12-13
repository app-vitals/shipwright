/**
 * metrics/src/dashboard-tabs.smoke.test.ts
 * Smoke: /dashboard tab and range handling. Missing, unknown or unavailable
 * tabs render Operations with no tab bar; the range comes from the URL.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp } from "./api.ts";
import { createFixtureTaskStoreProvider } from "./fixtures/task-store-fixtures.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";

function makeApp() {
  return createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    {
      provider: createFixtureTaskStoreProvider(),
      sessionSecret: "",
      dashboardDevAuth: true,
    },
  );
}

describe("/dashboard tab handling", () => {
  for (const path of [
    "/dashboard",
    "/dashboard?tab=unknown",
    "/dashboard?tab=operations",
    "/dashboard?tab=",
  ]) {
    test(`${path} renders Operations with no tab bar`, async () => {
      const res = await makeApp().request(path);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain('id="kpi-tasks"');
      expect(body).not.toContain('class="tab-bar"');
    });
  }

  test("range in the URL selects the active picker button", async () => {
    const body = await (await makeApp().request("/dashboard?range=30d")).text();
    expect(body).toMatch(/class="date-btn active" data-range="30d"/);
    expect(body).not.toMatch(/class="date-btn active" data-range="today"/);
  });

  test("an unknown range falls back to 1D", async () => {
    const body = await (
      await makeApp().request("/dashboard?range=bogus")
    ).text();
    expect(body).toMatch(/class="date-btn active" data-range="today"/);
  });
});
