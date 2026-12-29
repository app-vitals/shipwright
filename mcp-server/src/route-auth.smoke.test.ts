/**
 * mcp-server/src/route-auth.smoke.test.ts
 *
 * Default-deny, proven on the live route table: every registered route answers
 * 401 to a caller with no token unless it is listed below. This backs the
 * `mounted_behind_auth` list in .shipwright/patterns/route-default-deny.yml,
 * which the source scan cannot verify itself.
 *
 * Route module swept from outside this directory:
 *   mcp-server/src/oauth/metadata.ts
 */

import { describe, expect, it } from "bun:test";
import { createApp } from "./index.ts";

/** OAuth clients hold no token yet; these are gated inside their handlers. */
const PUBLIC = [
  "GET /health",
  "POST /mcp/oauth/register",
  "POST /mcp/oauth/token",
  "GET /mcp/oauth/authorize",
  "GET /mcp/oauth/resume",
  "POST /mcp/oauth/consent",
  "GET /.well-known/oauth-protected-resource",
  "GET /.well-known/oauth-protected-resource/mcp",
  "GET /.well-known/oauth-authorization-server",
];

// OAuth on, so its routes are registered and walked too.
const app = createApp({
  token: "route-auth-fixture-token",
  oauth: {
    publicUrl: "https://mcp.example.test",
    signingKey: Buffer.alloc(32, 1),
    metricsUrl: "http://metrics.test",
  },
});

// `ALL` entries with a wildcard path are `use()` middleware, not routes.
const routes = [
  ...new Set(
    app.routes
      .filter((r) => r.method !== "ALL" || !r.path.includes("*"))
      .map((r) => `${r.method} ${r.path}`),
  ),
];

describe("mcp-server route auth", () => {
  it("answers 401 without a token on every route not declared public", async () => {
    const open: string[] = [];
    for (const route of routes.filter((r) => !PUBLIC.includes(r))) {
      const [method = "", path = ""] = route.split(" ");
      const res = await app.request(path, {
        method: method === "ALL" ? "GET" : method,
      });
      if (res.status !== 401) open.push(`${route} -> ${res.status}`);
    }
    expect(open).toEqual([]);
  });

  it("walks the protected routes, and every public entry is a real route", () => {
    expect(routes).toContain("POST /mcp");
    expect(routes).toContain("GET /mcp/tools");
    expect(PUBLIC.filter((r) => !routes.includes(r))).toEqual([]);
  });
});
