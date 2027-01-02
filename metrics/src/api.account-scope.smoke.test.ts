/**
 * metrics/src/api.account-scope.smoke.test.ts
 * Smoke (account-consistency-4.1): every /metrics/* route validates the
 * optional `accountId` query param against the caller's allowed accounts
 * (400 unknown, 403 outside the set, 200 otherwise) and echoes it in meta.
 * Data is not filtered by it yet (4.3).
 */

import { describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import { createMetricsApp } from "./api.ts";
import type { PrincipalRecord } from "./lib/accounts-client.ts";
import {
  makeAccountsClientMock,
  makeConsoleSessionsFake,
} from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";

const SECRET = "test-session-secret-at-least-32-chars!!";
const BEARER = "sk_test_all";
const ROUTES = [
  "summary",
  "trends",
  "features",
  "merged-prs",
  "coverage",
  "pr-outcomes",
  "system-crons",
  "readiness",
] as const;

const provider: MetricsProvider = {
  query: async () => ({ columns: [], results: [], types: [] }),
  systemCrons: async () => ({
    from: "2026-06-01T00:00:00.000Z",
    to: "2026-06-08T00:00:00.000Z",
    crons: [],
    meta: {
      generatedAt: "2026-06-08T00:00:00.000Z",
      repoCount: 0,
      accountId: null,
    },
  }),
  readiness: async () =>
    ({
      percentAtLevel3Plus: 0,
      repos: [],
      trend: [],
    }) as never,
};

function buildApp(
  lookup: (id: string) => Promise<PrincipalRecord | null> = async () => null,
) {
  const accounts = {
    ...makeAccountsClientMock(async () => []),
    lookupPrincipal: lookup,
    listAccounts: async () => [
      { id: "acc-a", name: "A" },
      { id: "acc-b", name: "B" },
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

async function cookie(extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await sign(
    {
      userId: "u1",
      email: "u@example.com",
      iat: now,
      exp: now + 3600,
      ...extra,
    },
    SECRET,
    "HS256",
  );
  return { Cookie: `admin_session=${jwt}` };
}

const bearer = { Authorization: `Bearer ${BEARER}` };

async function get(
  app: ReturnType<typeof buildApp>,
  route: string,
  headers: Record<string, string>,
  query = "",
) {
  // merged-prs requires groupBy; add it so the route reaches its handler.
  const extra = route === "merged-prs" ? "groupBy=week" : "";
  const qs = [query.replace(/^\?/, ""), extra].filter(Boolean).join("&");
  const res = await app.request(`/metrics/${route}${qs ? `?${qs}` : ""}`, {
    headers,
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

function echoed(body: Record<string, unknown>): unknown {
  const meta = body.meta as { accountId?: unknown } | undefined;
  return meta?.accountId;
}

describe("bearer caller (all accounts)", () => {
  for (const route of ROUTES) {
    test(`${route}: absent 200, known 200, unknown 400`, async () => {
      const app = buildApp();
      const none = await get(app, route, bearer);
      expect(none.status).toBe(200);
      const known = await get(app, route, bearer, "?accountId=acc-b");
      expect(known.status).toBe(200);
      const unknown = await get(app, route, bearer, "?accountId=nope");
      expect(unknown.status).toBe(400);
    });
  }

  test("echoes the selected account (or null) in meta", async () => {
    const app = buildApp();
    expect(echoed((await get(app, "summary", bearer)).body)).toBeNull();
    expect(
      echoed((await get(app, "summary", bearer, "?accountId=acc-a")).body),
    ).toBe("acc-a");
    expect(
      echoed((await get(app, "readiness", bearer, "?accountId=acc-a")).body),
    ).toBe("acc-a");
  });
});

describe("pinned session (owner / member)", () => {
  for (const role of ["owner", "member"] as const) {
    for (const route of ROUTES) {
      test(`${role} ${route}: own 200, absent 200, other 403`, async () => {
        const app = buildApp(async (id) => ({ id, accountId: "acc-a", role }));
        const h = await cookie();
        expect((await get(app, route, h)).status).toBe(200);
        expect((await get(app, route, h, "?accountId=acc-a")).status).toBe(200);
        expect((await get(app, route, h, "?accountId=acc-b")).status).toBe(403);
      });
    }
  }

  test("absent accountId is pinned to the caller's account in meta", async () => {
    const app = buildApp(async (id) => ({
      id,
      accountId: "acc-a",
      role: "member",
    }));
    expect(echoed((await get(app, "summary", await cookie())).body)).toBe(
      "acc-a",
    );
  });
});

describe("platform admin session", () => {
  for (const route of ROUTES) {
    test(`${route}: any known account 200, unknown 400`, async () => {
      const app = buildApp(async () => {
        throw new Error("admin must not need a lookup");
      });
      const h = await cookie({ isAdmin: true });
      expect((await get(app, route, h, "?accountId=acc-b")).status).toBe(200);
      expect((await get(app, route, h, "?accountId=nope")).status).toBe(400);
    });
  }
});

describe("quality/stages reaches the provider with the scoped account", () => {
  function buildStagesApp(
    lookup: (id: string) => Promise<PrincipalRecord | null> = async () => null,
  ) {
    const seen: (string | null | undefined)[] = [];
    const accounts = {
      ...makeAccountsClientMock(async () => []),
      lookupPrincipal: lookup,
      listAccounts: async () => [
        { id: "acc-a", name: "A" },
        { id: "acc-b", name: "B" },
      ],
    };
    const app = createMetricsApp(
      new Map([[BEARER, { name: "svc", scope: "*" }]]),
      accounts,
      {
        provider: {
          ...provider,
          stages: async (scope) => {
            seen.push(scope.account);
            return {
              from: "2026-06-01T00:00:00.000Z",
              to: "2026-06-08T00:00:00.000Z",
              stages: {},
              meta: { generatedAt: "2026-06-08T00:00:00.000Z" },
            } as never;
          },
        },
        sessionSecret: SECRET,
        consoleSessions: makeConsoleSessionsFake(),
        qualityTabEnabled: true,
      },
    );
    return { app, seen };
  }

  test("bearer ?accountId=acc-b reaches the provider as acc-b", async () => {
    const { app, seen } = buildStagesApp();
    const r = await get(app, "quality/stages", bearer, "?accountId=acc-b");
    expect(r.status).toBe(200);
    expect(seen).toEqual(["acc-b"]);
  });

  test("pinned acc-a member is scoped to acc-a; naming acc-b is 403", async () => {
    const { app, seen } = buildStagesApp(async (id) => ({
      id,
      accountId: "acc-a",
      role: "member",
    }));
    const h = await cookie();
    expect((await get(app, "quality/stages", h)).status).toBe(200);
    expect(
      (await get(app, "quality/stages", h, "?accountId=acc-a")).status,
    ).toBe(200);
    expect(
      (await get(app, "quality/stages", h, "?accountId=acc-b")).status,
    ).toBe(403);
    expect(seen).toEqual(["acc-a", "acc-a"]);
  });
});

describe("no access", () => {
  test("failed lookup is 403, never all", async () => {
    const app = buildApp(async () => {
      throw new Error("platform down");
    });
    expect((await get(app, "summary", await cookie())).status).toBe(403);
  });

  test("user without an account is 403", async () => {
    const app = buildApp(async (id) => ({ id, accountId: null, role: null }));
    expect((await get(app, "summary", await cookie())).status).toBe(403);
  });
});

describe("dashboard navbar account selector visibility", () => {
  async function page(app: ReturnType<typeof buildApp>, extra = {}) {
    const res = await app.request("/dashboard", {
      headers: await cookie(extra),
    });
    return res.text();
  }

  test("platform admin session gets the navbar selector with every account", async () => {
    const html = await page(buildApp(), { isAdmin: true });
    const slot = html.slice(html.indexOf("vos-toolbar-slot"));
    expect(slot).toContain('id="account-select"');
    expect(slot).toContain('<option value="acc-a">A</option>');
    expect(slot).toContain('<option value="acc-b">B</option>');
    expect(html).not.toContain("account-picker");
  });

  test("pinned owner / member sessions get no selector", async () => {
    const app = buildApp(async (id) => ({
      id,
      accountId: "acc-a",
      role: "owner",
    }));
    expect(await page(app)).not.toContain("account-select");
  });
});

describe("selector cookie defaulting (platform admin)", () => {
  async function withAccountCookie(value: string, claims = { isAdmin: true }) {
    const h = await cookie(claims);
    return { Cookie: `${h.Cookie}; shipwright_account=${value}` };
  }

  async function dashboardAccount(
    headers: Record<string, string>,
    qs = "",
  ): Promise<string | undefined> {
    const res = await buildApp().request(`/dashboard${qs}`, { headers });
    const html = await res.text();
    return /id="dashboard-account" data-account="([^"]*)"/.exec(html)?.[1];
  }

  test("/dashboard defaults to the cookie account and marks it resolved", async () => {
    const h = await withAccountCookie("acc-b");
    expect(await dashboardAccount(h)).toBe("acc-b");
    const html = await (
      await buildApp().request("/dashboard", { headers: h })
    ).text();
    expect(html).toContain('data-resolved-account="acc-b"');
  });

  test("/dashboard: cookie 'all' and unknown cookie values mean all", async () => {
    expect(await dashboardAccount(await withAccountCookie("all"))).toBe("all");
    expect(await dashboardAccount(await withAccountCookie("nope"))).toBe("all");
  });

  test("/dashboard: explicit ?account= and ?accountId= override the cookie", async () => {
    const h = await withAccountCookie("acc-b");
    expect(await dashboardAccount(h, "?account=acc-a")).toBe("acc-a");
    expect(await dashboardAccount(h, "?accountId=acc-a")).toBe("acc-a");
    expect(await dashboardAccount(h, "?account=all")).toBe("all");
  });

  test("/dashboard: non-admin sessions ignore the cookie", async () => {
    const app = buildApp(async (id) => ({
      id,
      accountId: "acc-a",
      role: "owner",
    }));
    const h = await withAccountCookie("acc-b", {} as never);
    const html = await (await app.request("/dashboard", { headers: h })).text();
    expect(html).not.toContain("dashboard-account");
  });

  for (const route of ROUTES) {
    test(`${route}: explicit param overrides cookie; unknown is 400`, async () => {
      const app = buildApp();
      const h = await withAccountCookie("acc-b");
      expect((await get(app, route, h)).status).toBe(200);
      expect((await get(app, route, h, "?account=acc-a")).status).toBe(200);
      expect((await get(app, route, h, "?accountId=acc-a")).status).toBe(200);
      expect((await get(app, route, h, "?account=nope")).status).toBe(400);
      expect((await get(app, route, h, "?accountId=nope")).status).toBe(400);
    });
  }

  test("API: cookie default applies, explicit param overrides it", async () => {
    const app = buildApp();
    const h = await withAccountCookie("acc-b");
    for (const route of ["summary", "readiness"]) {
      expect(echoed((await get(app, route, h)).body)).toBe("acc-b");
      expect(echoed((await get(app, route, h, "?account=acc-a")).body)).toBe(
        "acc-a",
      );
      expect(echoed((await get(app, route, h, "?accountId=acc-a")).body)).toBe(
        "acc-a",
      );
    }
  });

  test("API: explicit accountId=all (what the dashboard sends for 'All accounts') beats the cookie", async () => {
    const app = buildApp();
    const h = await withAccountCookie("acc-b");
    // `/dashboard?account=all` with the cookie set renders an "all" marker…
    expect(await dashboardAccount(h, "?account=all")).toBe("all");
    // …and the API calls it then makes carry accountId=all, which must not
    // fall back to the cookie account.
    for (const route of ROUTES) {
      const r = await get(app, route, h, "?accountId=all");
      expect(r.status).toBe(200);
    }
    for (const route of ["summary", "readiness"]) {
      expect(
        echoed((await get(app, route, h, "?accountId=all")).body) ?? null,
      ).toBeNull();
    }
  });

  test("API: pinned owner sending accountId=all stays on their own account", async () => {
    const app = buildApp(async (id) => ({
      id,
      accountId: "acc-a",
      role: "owner",
    }));
    const h = await withAccountCookie("acc-b", {} as never);
    const r = await get(app, "summary", h, "?accountId=all");
    expect(r.status).toBe(200);
    expect(echoed(r.body)).toBe("acc-a");
  });

  test("API: cookie 'all' / unknown cookie is ignored silently", async () => {
    const app = buildApp();
    for (const v of ["all", "nope"]) {
      const r = await get(app, "summary", await withAccountCookie(v));
      expect(r.status).toBe(200);
      expect(echoed(r.body) ?? null).toBeNull();
    }
  });

  test("API: bearer callers never inherit the cookie", async () => {
    const r = await get(buildApp(), "summary", {
      ...bearer,
      Cookie: "shipwright_account=acc-b",
    });
    expect(echoed(r.body) ?? null).toBeNull();
  });

  test("API: pinned owner with another account's cookie is unaffected", async () => {
    const app = buildApp(async (id) => ({
      id,
      accountId: "acc-a",
      role: "owner",
    }));
    const h = await withAccountCookie("acc-b", {} as never);
    expect(echoed((await get(app, "summary", h)).body)).toBe("acc-a");
  });
});
