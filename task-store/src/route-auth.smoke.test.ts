/**
 * task-store/src/route-auth.smoke.test.ts
 *
 * Default-deny, proven on the live route table: every registered route answers
 * 401 to a caller with no token unless it is listed below. This backs the
 * `mounted_behind_auth` list in .shipwright/patterns/route-default-deny.yml,
 * which the source scan cannot verify itself.
 */

import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";

const PUBLIC = ["GET /health", "GET /health/ready"];

/** Stands in for any dependency: an anonymous request must never reach one. */
const stub: unknown = new Proxy(() => {}, {
  get: (_t, key) => (key === "then" ? undefined : stub),
  apply: () => stub,
});

const UNSET = new Set([
  "sentryInitOptions",
  "pool",
  "scopeResolver",
  "standaloneAccountId",
]);

const deps = new Proxy(
  {},
  { get: (_t, key) => (UNSET.has(String(key)) ? undefined : stub) },
) as Parameters<typeof createTaskStoreApp>[0];

const app = createTaskStoreApp(deps);

// `ALL` entries with a wildcard path are `use()` middleware, not routes.
const routes = [
  ...new Set(
    app.routes
      .filter((r) => r.method !== "ALL" || !r.path.includes("*"))
      .map((r) => `${r.method} ${r.path}`),
  ),
];

describe("task-store route auth", () => {
  it("answers 401 without a token on every route not declared public", async () => {
    const open: string[] = [];
    for (const route of routes.filter((r) => !PUBLIC.includes(r))) {
      const [method = "", path = ""] = route.split(" ");
      const res = await app.request(path.replace(/:\w+(\{[^}]*\})?/g, "x"), {
        method: method === "ALL" ? "GET" : method,
      });
      if (res.status !== 401) open.push(`${route} -> ${res.status}`);
    }
    expect(open).toEqual([]);
  });

  it("walks the mounted routers, and every public entry is a real route", () => {
    expect(routes.length).toBeGreaterThan(50);
    expect(PUBLIC.filter((r) => !routes.includes(r))).toEqual([]);
  });
});
