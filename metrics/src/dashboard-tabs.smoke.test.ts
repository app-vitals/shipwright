/**
 * metrics/src/dashboard-tabs.smoke.test.ts
 * Smoke: /dashboard tab and range handling. Missing, unknown or unavailable
 * tabs render Operations with no tab bar; the range comes from the URL.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";
import { createFixtureTaskStoreProvider } from "./fixtures/task-store-fixtures.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";

function makeApp(qualityTabEnabled?: boolean) {
  return createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    {
      provider: createFixtureTaskStoreProvider(),
      sessionSecret: "",
      dashboardDevAuth: true,
      qualityTabEnabled,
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

describe("/dashboard Quality tab switch", () => {
  test("off: ?tab=quality renders Operations with no tab bar", async () => {
    const res = await makeApp(false).request("/dashboard?tab=quality");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('id="kpi-tasks"');
    expect(body).not.toContain('class="tab-bar"');
    expect(body).not.toContain('id="quality-tab"');
  });

  test("off: Quality routes answer 404", async () => {
    const app = makeApp(false);
    for (const path of [
      "/metrics/quality/status",
      "/metrics/quality/anything",
    ]) {
      expect((await app.request(path)).status).toBe(404);
    }
  });

  test("on: the bar has exactly two links and Operations is the default", async () => {
    const body = await (await makeApp(true).request("/dashboard")).text();
    const bar = /<nav class="tab-bar"[^>]*>(.*?)<\/nav>/s.exec(body)?.[1] ?? "";
    expect([...bar.matchAll(/<a /g)]).toHaveLength(2);
    expect(body).toContain('id="kpi-tasks"');
  });

  test("on: ?tab=quality renders Quality content and no Operations sections", async () => {
    const res = await makeApp(true).request("/dashboard?tab=quality");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('id="quality-tab"');
    expect(body).not.toContain('id="kpi-tasks"');
    expect(body).toContain('id="pipeline-quality-section"');
    expect(body).toContain('id="features-section"');
    expect(body).toContain('id="trends-chart"');
    expect(body).not.toContain('id="cfr-rate"');
    expect(body).not.toContain('id="ci-first"');
    expect(body).toContain('window.__ACTIVE_TAB__ = "quality"');
  });

  for (const on of [false, true]) {
    test(`switch ${on ? "on" : "off"}: Operations renders none of the quality sections`, async () => {
      const body = await (await makeApp(on).request("/dashboard")).text();
      expect(body).toContain('id="kpi-tasks"');
      expect(body).not.toContain('id="pipeline-quality-section"');
      expect(body).not.toContain('id="features-section"');
      expect(body).not.toContain('id="trends-chart"');
    });
  }

  test("on: the Quality guard route is served", async () => {
    const res = await makeApp(true).request("/metrics/quality/status");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true });
  });

  test("public dashboard never shows a tab bar, switch on or off", async () => {
    for (const on of [false, true]) {
      const app = createPublicMetricsApp(
        createFixtureTaskStoreProvider(),
        "",
        undefined,
        undefined,
        on,
      );
      const body = await (
        await app.request("/public/dashboard?tab=quality")
      ).text();
      expect(body).not.toContain('class="tab-bar"');
      expect(body).not.toContain('id="quality-tab"');
    }
  });
});
