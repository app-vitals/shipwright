/**
 * metrics/src/dashboard-session-gate.smoke.test.ts
 * Smoke tests for the cookie-only gate on the authenticated dashboard shell.
 *
 * A Bearer header never opens /dashboard or /dashboard/*: those routes require
 * a valid admin_session cookie. The /metrics/* JSON endpoints keep their own
 * bearer auth, and the /public/* surface stays unauthenticated.
 *
 * Drives the apps via app.request() — no real server, no mock.module().
 */

import { describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import {
  createMetricsApp,
  createPublicMetricsApp,
  type MetricsDeps,
} from "./api.ts";
import { parseApiKeys } from "./lib/api-auth.ts";
import { SESSION_COOKIE } from "./lib/session-middleware.ts";
import {
  makeAccountsClientMock,
  makeConsoleSessionsFake,
} from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import type { HogQLResult } from "./types.ts";

const SECRET = "dashboard-session-gate-secret-32-bytes";
const JUNK_BEARER = "Bearer sk_junk_not_a_real_key";
const API_KEY = "sk_gate_admin_key";

const noopAccountsClient = makeAccountsClientMock(async () => []);

const emptyResult: HogQLResult = {
  columns: [],
  results: [],
  types: [],
  hasMore: false,
  limit: 100,
};
const emptyProvider: MetricsProvider = { query: async () => emptyResult };

function buildAuthApp() {
  const deps: MetricsDeps = {
    provider: emptyProvider,
    sessionSecret: SECRET,
    consoleSessions: makeConsoleSessionsFake(),
  };
  return createMetricsApp(
    parseApiKeys(`admin:${API_KEY}:*`),
    noopAccountsClient,
    deps,
  );
}

async function sessionCookie(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const token = await sign(
    {
      userId: "user-123",
      email: "test@example.com",
      name: "Test User",
      iat: now,
      exp: now + 3600,
    },
    SECRET,
    "HS256",
  );
  return `${SESSION_COOKIE}=${token}`;
}

describe("dashboard shell — cookie-only gate", () => {
  for (const path of ["/dashboard", "/dashboard/", "/dashboard/app.js"]) {
    test(`${path} with a junk bearer and no cookie → redirect to login`, async () => {
      const res = await buildAuthApp().request(path, {
        headers: { Authorization: JUNK_BEARER },
      });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toContain("/admin/login?returnTo=");
      expect(await res.text()).not.toContain("<!DOCTYPE html>");
    });
  }

  test("/dashboard with no credentials → redirect to login", async () => {
    const res = await buildAuthApp().request("/dashboard");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/admin/login?returnTo=");
  });

  test("/dashboard with a valid cookie → 200 shell", async () => {
    const res = await buildAuthApp().request("/dashboard", {
      headers: { Cookie: await sessionCookie() },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<!DOCTYPE html>");
  });

  test("/metrics/summary still accepts its own bearer auth (untouched)", async () => {
    const res = await buildAuthApp().request("/metrics/summary?preset=7d", {
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    expect(res.status).toBe(200);
  });
});

describe("public surface — no cookie, no bearer", () => {
  // Mirrors server.ts: the public sub-app is mounted at "/" on the same app
  // as the authenticated surface.
  function buildMountedApp() {
    const app = buildAuthApp();
    app.route("/", createPublicMetricsApp(emptyProvider));
    return app;
  }

  for (const path of [
    "/public/metrics/summary",
    "/public/metrics/features",
    "/public/dashboard",
    "/public/dashboard/app.js",
  ]) {
    test(`${path} → 200 with no cookie and no bearer`, async () => {
      const res = await buildMountedApp().request(path);
      expect(res.status).toBe(200);
    });
  }
});
