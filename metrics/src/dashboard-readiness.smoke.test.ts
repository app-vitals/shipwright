/**
 * metrics/src/dashboard-readiness.smoke.test.ts
 * Smoke (RDY-5.1): in a real headless browser (launchBrowser), the dashboard's
 * "Readiness by repo" section renders a level bar per repo, highest first,
 * expanding to one status row per owning cron, from the fixture summary, and the public dashboard omits it. Skipped when
 * Chromium is unavailable. Fixture provider DI only; no mock.module().
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { launchBrowser } from "@app-vitals/agent-runtime/browser";
import { sign } from "hono/jwt";
import { createMetricsApp } from "./api.ts";
import { createFixtureTaskStoreProvider } from "./fixtures/task-store-fixtures.ts";
import { SESSION_COOKIE } from "./lib/session-middleware.ts";
import {
  makeAccountsClientMock,
  makeConsoleSessionsFake,
} from "./lib/test-helpers.ts";

type Browser = Awaited<ReturnType<typeof launchBrowser>>;

let browser: Browser | null = null;
let server: ReturnType<typeof Bun.serve> | null = null;

beforeAll(async () => {
  try {
    browser = await launchBrowser();
  } catch (err) {
    console.warn("[readiness smoke] Chromium unavailable, skipping", err);
    return;
  }
  const app = createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    {
      provider: createFixtureTaskStoreProvider(),
      sessionSecret: "",
      dashboardDevAuth: true,
    },
  );
  server = Bun.serve({ port: 0, fetch: app.fetch });
}, 30_000);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

describe("dashboard readiness section", () => {
  test("renders a bar per repo, highest level first, and expands to cron rows", async () => {
    if (!browser || !server) return;
    const page = await browser.newPage();
    try {
      await page.goto(`http://localhost:${server.port}/dashboard`, {
        waitUntil: "networkidle",
      });
      await page.waitForSelector('#readiness-list [data-repo="org/beta"]');
      const repos = await page
        .locator("#readiness-list .readiness-repo")
        .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.repo));
      expect(repos).toEqual(["org/alpha", "org/beta", "org/gamma"]);
      expect(await page.locator("#readiness-headline").count()).toBe(0);
      expect(await page.locator("#readiness-trend-chart").count()).toBe(0);
      const beta = page.locator('#readiness-list [data-repo="org/beta"]');
      await beta.locator(".readiness-repo-toggle").click();
      expect(
        await beta
          .locator('[data-cron="test-readiness"] [data-status]')
          .innerText(),
      ).toBe("Waiting on you");
    } finally {
      await page.close();
    }
  }, 30_000);

  test("public dashboard omits the section and never fetches /metrics/readiness", async () => {
    if (!browser || !server) return;
    const page = await browser.newPage();
    const seen: string[] = [];
    page.on("request", (r) => seen.push(r.url()));
    try {
      await page.goto(`http://localhost:${server.port}/public/dashboard`, {
        waitUntil: "networkidle",
      });
      expect(await page.locator("#readiness-section").count()).toBe(0);
      expect(seen.some((u) => u.includes("readiness"))).toBe(false);
    } finally {
      await page.close();
    }
  }, 30_000);
});

describe("dashboard viewer role flag (RDY-15.2)", () => {
  const SECRET = "dashboard-readiness-secret-32-bytes!!";

  async function pageFor(isAdmin: boolean): Promise<string> {
    const app = createMetricsApp(
      new Map(),
      makeAccountsClientMock(async () => []),
      {
        provider: createFixtureTaskStoreProvider(),
        sessionSecret: SECRET,
        consoleSessions: makeConsoleSessionsFake(),
      },
    );
    const now = Math.floor(Date.now() / 1000);
    const token = await sign(
      {
        userId: "user-1",
        email: "u@example.com",
        name: "U",
        isAdmin,
        iat: now,
        exp: now + 3600,
      },
      SECRET,
      "HS256",
    );
    const res = await app.request("/dashboard", {
      headers: { Cookie: `${SESSION_COOKIE}=${token}` },
    });
    expect(res.status).toBe(200);
    return res.text();
  }

  test("admin viewer: window.__IS_ADMIN__ is true", async () => {
    expect(await pageFor(true)).toContain("window.__IS_ADMIN__ = true;");
  });

  test("member viewer: window.__IS_ADMIN__ is false", async () => {
    expect(await pageFor(false)).toContain("window.__IS_ADMIN__ = false;");
  });
});
