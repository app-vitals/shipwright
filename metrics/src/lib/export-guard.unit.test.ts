/**
 * lib/export-guard.unit.test.ts
 * Unit: the session-required export guard.
 */

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AuthEnv } from "./api-auth.ts";
import { createExportSessionGuard } from "./export-guard.ts";

function buildApp(
  opts: Parameters<typeof createExportSessionGuard>[0],
  auth: "none" | "bearer" | "session",
) {
  const app = new Hono<AuthEnv>();
  app.use("/export", async (c, next) => {
    if (auth !== "none") c.set("caller", { name: "k", scope: "*" });
    if (auth === "session")
      c.set("sessionUser", {
        userId: "u",
        email: "u@example.com",
        isAdmin: false,
      });
    return next();
  });
  app.use("/export", createExportSessionGuard(opts));
  app.get("/export", (c) => c.text("ok"));
  return app;
}

describe("createExportSessionGuard", () => {
  test("bearer-only caller is refused with 403", async () => {
    const res = await buildApp({}, "bearer").request("/export");
    expect(res.status).toBe(403);
  });

  test("unauthenticated request is refused with 401", async () => {
    const res = await buildApp({}, "none").request("/export");
    expect(res.status).toBe(401);
  });

  test("session caller passes", async () => {
    const res = await buildApp({}, "session").request("/export");
    expect(res.status).toBe(200);
  });

  test("offline mode and dev-auth bypass the check", async () => {
    expect(
      (await buildApp({ offlineMode: true }, "bearer").request("/export"))
        .status,
    ).toBe(200);
    expect(
      (await buildApp({ dashboardDevAuth: true }, "none").request("/export"))
        .status,
    ).toBe(200);
  });
});
