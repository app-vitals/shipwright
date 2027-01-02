/**
 * lib/session-middleware.unit.test.ts
 * Unit tests for createSessionMiddleware(): the admin_session cookie gate that
 * guards the browser dashboard shell.
 *
 * A bearer header never substitutes for the cookie on these routes — the
 * middleware only looks at the session cookie.
 */

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import {
  createSessionMiddleware,
  SESSION_COOKIE,
} from "./session-middleware.ts";
import { makeConsoleSessionsFake } from "./test-helpers.ts";

const SECRET = "session-mw-test-secret-32-bytes-min";
const LOGIN_PREFIX = "/admin/login?returnTo=";

function buildApp(
  secret: string = SECRET,
  consoleSessions = makeConsoleSessionsFake(),
) {
  const app = new Hono();
  // `/dashboard/*` also matches `/dashboard`.
  app.use("/dashboard/*", createSessionMiddleware(secret, consoleSessions));
  app.get("/dashboard", (c) => c.text("SHELL"));
  app.get("/dashboard/app.js", (c) => c.text("ASSET"));
  return app;
}

async function sessionCookie(
  overrides: Record<string, unknown> = {},
  secret: string = SECRET,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    userId: "user-123",
    email: "test@example.com",
    iat: now,
    exp: now + 3600,
    ...overrides,
  };
  return sign(payload, secret, "HS256");
}

function expectLoginRedirect(res: Response, path: string) {
  expect(res.status).toBe(302);
  const location = res.headers.get("location") ?? "";
  expect(location).toBe(`${LOGIN_PREFIX}${encodeURIComponent(path)}`);
}

describe("createSessionMiddleware — cookie required", () => {
  test("missing cookie → 302 to login with returnTo", async () => {
    const res = await buildApp().request("/dashboard");
    expectLoginRedirect(res, "/dashboard");
  });

  test("missing cookie on a sub-asset → 302 to login with returnTo", async () => {
    const res = await buildApp().request("/dashboard/app.js");
    expectLoginRedirect(res, "/dashboard/app.js");
  });

  test("junk Bearer header with no cookie → 302 to login (no bypass)", async () => {
    const app = buildApp();
    for (const path of ["/dashboard", "/dashboard/app.js"]) {
      const res = await app.request(path, {
        headers: { Authorization: "Bearer sk_junk_not_a_session" },
      });
      expectLoginRedirect(res, path);
    }
  });

  test("valid Bearer-like JWT in Authorization with no cookie → 302 to login", async () => {
    const token = await sessionCookie();
    const res = await buildApp().request("/dashboard", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expectLoginRedirect(res, "/dashboard");
  });

  test("junk Bearer header with an invalid cookie → 302 to login", async () => {
    const res = await buildApp().request("/dashboard", {
      headers: {
        Authorization: "Bearer sk_junk",
        Cookie: `${SESSION_COOKIE}=not-a-jwt`,
      },
    });
    expectLoginRedirect(res, "/dashboard");
  });

  test("expired cookie → 302 to login", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await sessionCookie({ iat: now - 7200, exp: now - 3600 });
    const res = await buildApp().request("/dashboard", {
      headers: { Cookie: `${SESSION_COOKIE}=${token}` },
    });
    expectLoginRedirect(res, "/dashboard");
  });

  test("cookie signed with a different secret → 302 to login", async () => {
    const token = await sessionCookie({}, "some-other-secret-entirely-wrong");
    const res = await buildApp().request("/dashboard", {
      headers: { Cookie: `${SESSION_COOKIE}=${token}` },
    });
    expectLoginRedirect(res, "/dashboard");
  });

  test("missing userId in an otherwise valid cookie → 302 to login", async () => {
    const token = await sessionCookie({ userId: undefined });
    const res = await buildApp().request("/dashboard", {
      headers: { Cookie: `${SESSION_COOKIE}=${token}` },
    });
    expectLoginRedirect(res, "/dashboard");
  });

  test("missing secret → 500, not a redirect", async () => {
    const res = await buildApp("").request("/dashboard", {
      headers: { Authorization: "Bearer sk_junk" },
    });
    expect(res.status).toBe(500);
  });
});

describe("createSessionMiddleware — valid cookie", () => {
  test("valid cookie → shell served and session set on context", async () => {
    const app = new Hono<{
      Variables: { session: { userId: string; email: string; name: string } };
    }>();
    app.use(
      "/dashboard",
      createSessionMiddleware(SECRET, makeConsoleSessionsFake()),
    );
    app.get("/dashboard", (c) => c.json(c.get("session")));
    const token = await sessionCookie({ name: "Dana" });
    const res = await app.request("/dashboard", {
      headers: { Cookie: `${SESSION_COOKIE}=${token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      userId: "user-123",
      email: "test@example.com",
      name: "Dana",
    });
  });

  test("valid cookie → sub-asset served", async () => {
    const token = await sessionCookie();
    const res = await buildApp().request("/dashboard/app.js", {
      headers: { Cookie: `${SESSION_COOKIE}=${token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ASSET");
  });

  test("valid cookie plus junk Bearer → shell served (cookie is what counts)", async () => {
    const token = await sessionCookie();
    const res = await buildApp().request("/dashboard", {
      headers: {
        Authorization: "Bearer sk_junk",
        Cookie: `${SESSION_COOKIE}=${token}`,
      },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("SHELL");
  });
});

describe("createSessionMiddleware — console confirmation", () => {
  async function request(status: "live" | "refused" | "unavailable") {
    const consoleSessions = makeConsoleSessionsFake(status);
    const token = await sessionCookie();
    const res = await buildApp(SECRET, consoleSessions).request("/dashboard", {
      headers: { Cookie: `${SESSION_COOKIE}=${token}` },
    });
    return { res, token, calls: consoleSessions.calls };
  }

  test("live → shell served after one check of the cookie token", async () => {
    const { res, token, calls } = await request("live");
    expect(res.status).toBe(200);
    expect(calls).toEqual([token]);
  });

  test("refused → 302 to login with returnTo", async () => {
    expectLoginRedirect((await request("refused")).res, "/dashboard");
  });

  test("unavailable → 503 text", async () => {
    const { res } = await request("unavailable");
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("text/plain");
  });

  test("no cookie → no check", async () => {
    const consoleSessions = makeConsoleSessionsFake();
    await buildApp(SECRET, consoleSessions).request("/dashboard");
    expect(consoleSessions.calls).toEqual([]);
  });
});
