/**
 * metrics/src/api.console-session.integration.test.ts
 * Dashboard and metrics API session cookies are confirmed with the console
 * (GET /admin/session.json) on every request.
 *
 * Drives the real HttpConsoleSessionClient with an injected fetch standing in
 * for the console; the last block boots server.ts against a loopback console.
 */

import { describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import { createMetricsApp, type MetricsDeps } from "./api.ts";
import { parseApiKeys } from "./lib/api-auth.ts";
import { unconfiguredConsoleSessions } from "./lib/console-session.ts";
import { HttpConsoleSessionClient } from "./lib/console-session-client.ts";
import {
  freePort,
  makeAccountsClientMock,
  waitHealthy,
} from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import type { HogQLResult } from "./types.ts";

const SECRET = "console-session-test-secret-32-bytes";
const API_KEY = "sk_console_session_admin";
const CONSOLE_URL = "http://console.test";

const emptyResult: HogQLResult = {
  columns: [],
  results: [],
  types: [],
  hasMore: false,
  limit: 100,
};
const provider: MetricsProvider = { query: async () => emptyResult };
const accounts = {
  ...makeAccountsClientMock(async () => []),
  lookupPrincipal: async (id: string) => ({
    id,
    accountId: "acc-a",
    role: "owner" as const,
  }),
};

const DASHBOARD_PATHS = ["/dashboard", "/dashboard/", "/dashboard/app.js"];
const API_PATHS = ["/metrics/summary?preset=7d", "/metrics/me"];

interface ConsoleCall {
  url: string;
  init: RequestInit;
}

/** A console stand-in: records each request and answers with `respond`. */
function fakeConsole(
  respond: () => Response | Promise<Response>,
  baseUrl = CONSOLE_URL,
) {
  const calls: ConsoleCall[] = [];
  const client = new HttpConsoleSessionClient(baseUrl, async (url, init) => {
    calls.push({ url, init: init ?? {} });
    return respond();
  });
  return { client, calls };
}

const answers = (status: number) => () =>
  new Response(null, {
    status,
    headers: status >= 300 && status < 400 ? { location: "/admin/login" } : {},
  });
const unreachable = () => {
  throw new Error("connect ECONNREFUSED");
};

function buildApp(deps: Partial<MetricsDeps> = {}) {
  return createMetricsApp(
    parseApiKeys(`admin:${API_KEY}:*,scoped:sk_scoped:repo`),
    accounts,
    { provider, sessionSecret: SECRET, ...deps },
  );
}

async function sessionToken(secret = SECRET): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return sign(
    { userId: "user-1", email: "a@example.com", iat: now, exp: now + 3600 },
    secret,
    "HS256",
  );
}

async function cookie(): Promise<{ Cookie: string }> {
  return { Cookie: `admin_session=${await sessionToken()}` };
}

describe("console confirms the session", () => {
  for (const path of [...DASHBOARD_PATHS, ...API_PATHS]) {
    test(`${path}: asks the console exactly once`, async () => {
      const { client, calls } = fakeConsole(answers(200));
      const res = await buildApp({ consoleSessions: client }).request(path, {
        headers: await cookie(),
      });
      // `/dashboard/` has no route; it is still gated before the 404.
      expect(res.status).toBe(path === "/dashboard/" ? 404 : 200);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(`${CONSOLE_URL}/admin/session.json`);
    });
  }

  test("forwards only the admin_session cookie, without following redirects", async () => {
    const { client, calls } = fakeConsole(answers(200));
    const token = await sessionToken();
    await buildApp({ consoleSessions: client }).request("/metrics/me", {
      headers: {
        Cookie: `other=1; admin_session=${token}; shipwright_account=all`,
        Authorization: "Bearer not-a-key",
        "X-Forwarded-For": "10.0.0.1",
      },
    });
    const init = calls[0]?.init;
    expect(init?.headers).toEqual({
      cookie: `admin_session=${token}`,
      accept: "application/json",
    });
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  test("keeps the base path of the console URL", async () => {
    const { client, calls } = fakeConsole(
      answers(200),
      "http://console.test/sw//",
    );
    expect(await client.check("t")).toBe("live");
    expect(calls[0]?.url).toBe("http://console.test/sw/admin/session.json");
  });

  test("asks again on every request", async () => {
    const { client, calls } = fakeConsole(answers(200));
    const app = buildApp({ consoleSessions: client });
    const headers = await cookie();
    await app.request("/metrics/me", { headers });
    await app.request("/metrics/me", { headers });
    expect(calls).toHaveLength(2);
  });

  test("is not asked about a cookie that fails the signature check", async () => {
    const { client, calls } = fakeConsole(answers(200));
    const app = buildApp({ consoleSessions: client });
    const headers = {
      Cookie: `admin_session=${await sessionToken("another-secret-entirely-32-bytes")}`,
    };
    expect((await app.request("/dashboard", { headers })).status).toBe(302);
    expect((await app.request("/metrics/me", { headers })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});

describe("console does not accept the session", () => {
  for (const status of [401, 403, 302, 307]) {
    for (const path of DASHBOARD_PATHS) {
      test(`${path}: console ${status} → login redirect`, async () => {
        const { client } = fakeConsole(answers(status));
        const res = await buildApp({ consoleSessions: client }).request(path, {
          headers: await cookie(),
        });
        expect(res.status).toBe(302);
        expect(res.headers.get("location")).toBe(
          `/admin/login?returnTo=${encodeURIComponent(path)}`,
        );
      });
    }
    for (const path of API_PATHS) {
      test(`${path}: console ${status} → 401`, async () => {
        const { client } = fakeConsole(answers(status));
        const res = await buildApp({ consoleSessions: client }).request(path, {
          headers: await cookie(),
        });
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: "Unauthorized" });
      });
    }
  }
});

describe("console cannot answer", () => {
  const cases = {
    unreachable,
    "500": answers(500),
    "404": answers(404),
    "204": answers(204),
  };
  for (const [name, respond] of Object.entries(cases)) {
    for (const path of DASHBOARD_PATHS) {
      test(`${path}: ${name} → 503`, async () => {
        const { client } = fakeConsole(respond);
        const res = await buildApp({ consoleSessions: client }).request(path, {
          headers: await cookie(),
        });
        expect(res.status).toBe(503);
      });
    }
    for (const path of API_PATHS) {
      test(`${path}: ${name} → 503 JSON`, async () => {
        const { client } = fakeConsole(respond);
        const res = await buildApp({ consoleSessions: client }).request(path, {
          headers: await cookie(),
        });
        expect(res.status).toBe(503);
        expect(((await res.json()) as { error: string }).error).toBeTruthy();
      });
    }
  }

  test("a console that never answers times out as unavailable", async () => {
    const client = new HttpConsoleSessionClient(
      CONSOLE_URL,
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        }),
      10,
    );
    expect(await client.check("t")).toBe("unavailable");
  });

  test("with no console client configured → 503", async () => {
    expect(await unconfiguredConsoleSessions.check("t")).toBe("unavailable");
    const app = buildApp();
    const headers = await cookie();
    expect((await app.request("/dashboard", { headers })).status).toBe(503);
    expect((await app.request("/metrics/me", { headers })).status).toBe(503);
  });

  test("the warning does not include the session token", async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const { client } = fakeConsole(() => {
        throw new Error("failed for secret-token-value");
      });
      await client.check("secret-token-value");
    } finally {
      console.warn = original;
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("secret-token-value");
  });
});

describe("requests that do not involve the console", () => {
  for (const path of API_PATHS) {
    test(`${path}: API key works while the console is unreachable`, async () => {
      const { client, calls } = fakeConsole(unreachable);
      const res = await buildApp({ consoleSessions: client }).request(path, {
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          ...(await cookie()),
        },
      });
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(0);
    });
  }

  for (const [mode, deps] of Object.entries({
    "offline mode": { offlineMode: true },
    "dev auth": { dashboardDevAuth: true },
  })) {
    test(`${mode}: the dashboard makes no console call`, async () => {
      const { client, calls } = fakeConsole(unreachable);
      const app = buildApp({ consoleSessions: client, ...deps });
      for (const path of ["/dashboard", "/dashboard/app.js"]) {
        const res = await app.request(path, { headers: await cookie() });
        expect(res.status).toBe(200);
      }
      expect(calls).toHaveLength(0);
    });
  }

  test("dev auth: the metrics API makes no console call", async () => {
    const { client, calls } = fakeConsole(unreachable);
    const app = buildApp({ consoleSessions: client, dashboardDevAuth: true });
    const res = await app.request("/metrics/me", { headers: await cookie() });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(0);
  });
});

describe("server.ts in task-store mode", () => {
  test("confirms sessions at METRICS_ADMIN_URL", async () => {
    const seen: string[] = [];
    const consoleServer = Bun.serve({
      port: 0,
      fetch: (req) => {
        seen.push(new URL(req.url).pathname);
        return Response.json({ signedIn: true });
      },
    });
    const port = freePort();
    const proc = Bun.spawn([process.execPath, `${import.meta.dir}/server.ts`], {
      env: {
        PATH: process.env.PATH ?? "",
        METRICS_API_PORT: String(port),
        METRICS_ADMIN_URL: `http://localhost:${consoleServer.port}`,
        METRICS_TASK_STORE_URL: "http://localhost:1",
        SHIPWRIGHT_SESSION_SECRET: SECRET,
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      await waitHealthy(port);
      const res = await fetch(`http://localhost:${port}/dashboard/app.js`, {
        headers: await cookie(),
        redirect: "manual",
      });
      expect(res.status).toBe(200);
      expect(seen).toContain("/admin/session.json");
    } finally {
      proc.kill();
      await proc.exited;
      consoleServer.stop(true);
    }
  });
});
