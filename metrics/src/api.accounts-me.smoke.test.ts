/**
 * metrics/src/api.accounts-me.smoke.test.ts
 * Smoke: GET /metrics/accounts and GET /metrics/me through app.request().
 * An API key sees every account; an owner / member session only their own;
 * /metrics/me reports the caller's identity (or, for an API key, the user
 * named by `?userId=`); no credentials is 401.
 */

import { describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import { createMetricsApp } from "./api.ts";
import { createFixtureTaskStoreProvider } from "./fixtures/task-store-fixtures.ts";
import type { PrincipalRecord } from "./lib/accounts-client.ts";
import {
  makeAccountsClientMock,
  makeConsoleSessionsFake,
} from "./lib/test-helpers.ts";

const SECRET = "test-session-secret-at-least-32-chars!!";
const BEARER = "sk_test_all";
const ACC_A = "acc-a";
const ACC_B = "acc-b";

const provider = createFixtureTaskStoreProvider();

const PRINCIPALS: Record<string, PrincipalRecord> = {
  "owner-a": { id: "owner-a", accountId: ACC_A, role: "owner" },
  "member-b": {
    id: "member-b",
    accountId: ACC_B,
    role: "member",
    email: "member-b@example.com",
  },
  // Shaped like the real platform lookup: no isAdmin, no membership.
  "admin-1": { id: "admin-1", accountId: null, role: null },
  "no-account": { id: "no-account", accountId: null, role: null },
};

function buildApp() {
  const accounts = {
    ...makeAccountsClientMock(async () => []),
    lookupPrincipal: async (id: string) => PRINCIPALS[id] ?? null,
    listAccounts: async () => [
      { id: ACC_A, name: "Alpha" },
      { id: ACC_B, name: "Beta" },
    ],
  };
  return createMetricsApp(
    new Map([[BEARER, { name: "svc", scope: "*" }]]),
    accounts,
    {
      provider,
      sessionSecret: SECRET,
      consoleSessions: makeConsoleSessionsFake(),
    },
  );
}

async function cookie(userId: string, email: string, isAdmin = false) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await sign(
    { userId, email, isAdmin, iat: now, exp: now + 3600 },
    SECRET,
    "HS256",
  );
  return { Cookie: `admin_session=${jwt}` };
}
const bearer = { Authorization: `Bearer ${BEARER}` };

describe("GET /metrics/accounts", () => {
  test("API key sees every account", async () => {
    const res = await buildApp().request("/metrics/accounts", {
      headers: bearer,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accounts: [
        { id: ACC_A, name: "Alpha" },
        { id: ACC_B, name: "Beta" },
      ],
    });
  });

  test("an owner session sees only their own account", async () => {
    const res = await buildApp().request("/metrics/accounts", {
      headers: await cookie("owner-a", "owner@example.com"),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accounts: [{ id: ACC_A, name: "Alpha" }],
    });
  });

  test("a platform admin session sees every account", async () => {
    const res = await buildApp().request("/metrics/accounts", {
      headers: await cookie("admin-1", "admin@example.com", true),
    });
    expect(
      ((await res.json()) as { accounts: unknown[] }).accounts,
    ).toHaveLength(2);
  });

  test("a session user with no account is 403", async () => {
    const res = await buildApp().request("/metrics/accounts", {
      headers: await cookie("no-account", "x@example.com"),
    });
    expect(res.status).toBe(403);
  });

  test("no credentials is 401", async () => {
    const res = await buildApp().request("/metrics/accounts");
    expect(res.status).toBe(401);
  });
});

describe("GET /metrics/me", () => {
  test("a valid cookie returns email, admin flag and own accounts", async () => {
    const res = await buildApp().request("/metrics/me", {
      headers: await cookie("owner-a", "owner@example.com"),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId: "owner-a",
      email: "owner@example.com",
      isPlatformAdmin: false,
      accounts: [{ id: ACC_A, name: "Alpha" }],
    });
  });

  test("an admin cookie reports the admin flag and all accounts", async () => {
    const res = await buildApp().request("/metrics/me", {
      headers: await cookie("admin-1", "admin@example.com", true),
    });
    const body = (await res.json()) as {
      isPlatformAdmin: boolean;
      accounts: unknown[];
    };
    expect(body.isPlatformAdmin).toBe(true);
    expect(body.accounts).toHaveLength(2);
  });

  test("an API key with userId= reports that user", async () => {
    const res = await buildApp().request("/metrics/me?userId=member-b", {
      headers: bearer,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId: "member-b",
      email: "member-b@example.com",
      isPlatformAdmin: false,
      accounts: [{ id: ACC_B, name: "Beta" }],
    });
  });

  test("an API key with userId= resolves by membership only, so an admin has no accounts", async () => {
    // The platform lookup carries no admin flag: a platform admin looked up
    // by id is reported like any user without membership.
    const res = await buildApp().request("/metrics/me?userId=admin-1", {
      headers: bearer,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId: "admin-1",
      email: null,
      isPlatformAdmin: false,
      accounts: [],
    });
  });

  test("an API key with userId= for a user with no account has no accounts", async () => {
    const res = await buildApp().request("/metrics/me?userId=no-account", {
      headers: bearer,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accounts: unknown[] }).accounts).toEqual(
      [],
    );
  });

  test("an API key with an unknown userId is 404", async () => {
    const res = await buildApp().request("/metrics/me?userId=ghost", {
      headers: bearer,
    });
    expect(res.status).toBe(404);
  });

  test("an API key without userId reports no user and every account", async () => {
    const res = await buildApp().request("/metrics/me", { headers: bearer });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.userId).toBeNull();
    expect(body.email).toBeNull();
    expect(body.accounts).toHaveLength(2);
  });

  test("a session ignores userId= and reports itself", async () => {
    const res = await buildApp().request("/metrics/me?userId=member-b", {
      headers: await cookie("owner-a", "owner@example.com"),
    });
    expect(((await res.json()) as { userId: string }).userId).toBe("owner-a");
  });

  test("no credentials is 401", async () => {
    const res = await buildApp().request("/metrics/me");
    expect(res.status).toBe(401);
  });
});
