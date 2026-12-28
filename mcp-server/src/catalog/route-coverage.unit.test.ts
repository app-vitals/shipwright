/**
 * Fails when an upstream JSON route is in neither the metric catalog nor the
 * checked-in "not exposed, because" list, so a new route cannot ship unlisted.
 *
 * Metrics routes come from `enumerateRoutes` on the in-process metrics app
 * (Quality tab on). Task-store routes are the `*\/summary` GET routes, found by
 * scanning the route modules and the mounts in task-store/src/app.ts. The
 * imports from metrics/ are test-only; the server code never imports it.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { catalog, excludedRoutes } from "./index.ts";
import type { CatalogUpstream } from "./types.ts";

const TASK_STORE_SRC = join(import.meta.dir, "../../../task-store/src");

const METRICS_SRC = join(import.meta.dir, "../../../metrics/src");

/**
 * Loaded by computed path so mcp-server's typecheck (rootDir = mcp-server)
 * never pulls the metrics sources into its program. Test-only.
 */
async function load<T>(file: string): Promise<T> {
  return (await import(join(METRICS_SRC, file))) as T;
}

const unreachableProvider = {
  query: async () => {
    throw new Error("provider must not be reached");
  },
};

/** GET routes of the metrics app, Quality routes included. */
async function metricsGetRoutes(): Promise<string[]> {
  const { createMetricsApp } = await load<{
    createMetricsApp: (...args: unknown[]) => unknown;
  }>("api.ts");
  const { parseApiKeys } = await load<{
    parseApiKeys: (spec: string) => unknown;
  }>("lib/api-auth.ts");
  const { enumerateRoutes } = await load<{
    enumerateRoutes: (app: unknown) => Array<{ method: string; path: string }>;
  }>("lib/api-utils.ts");
  const { makeAccountsClientMock } = await load<{
    makeAccountsClientMock: (fn: () => Promise<unknown[]>) => unknown;
  }>("lib/test-helpers.ts");
  const app = createMetricsApp(
    parseApiKeys("admin:sk_coverage_key:*"),
    makeAccountsClientMock(async () => []),
    {
      provider: unreachableProvider,
      sessionSecret: "coverage-session-secret-32-bytes",
      qualityTabEnabled: true,
    },
  );
  return enumerateRoutes(app)
    .filter((r) => r.method === "GET")
    .map((r) => r.path);
}

/**
 * Task-store GET routes whose path ends in `/summary`, as full paths. The mount
 * prefix is found from the `createXRoutes` factory each module exports.
 */
function taskStoreSummaryRoutes(): string[] {
  const appSource = readFileSync(join(TASK_STORE_SRC, "app.ts"), "utf8");
  const mounts = [
    ...appSource.matchAll(/app\.route\(\s*"([^"]+)",\s*(create\w+)\(/g),
  ].map((m) => ({ prefix: m[1] as string, factory: m[2] as string }));

  const routesDir = join(TASK_STORE_SRC, "routes");
  const found: string[] = [];
  for (const file of readdirSync(routesDir)) {
    if (!file.endsWith(".ts") || file.includes(".test.")) continue;
    const source = readFileSync(join(routesDir, file), "utf8");
    const paths = [
      ...source.matchAll(/method:\s*"get",\s*path:\s*"([^"]*\/summary)"/g),
    ].map((m) => m[1] as string);
    if (paths.length === 0) continue;
    const factory = /export function (create\w+)\(/.exec(source)?.[1];
    const prefixes = mounts
      .filter((m) => m.factory === factory)
      .map((m) => m.prefix);
    expect(prefixes.length).toBeGreaterThan(0); // an unmounted file is a scan bug
    for (const prefix of prefixes) {
      for (const path of paths)
        found.push(`${prefix}${path}`.replace(/\/+/g, "/"));
    }
  }
  return found;
}

function unlisted(upstream: CatalogUpstream, routes: string[]): string[] {
  const known = new Set(
    [...catalog, ...excludedRoutes]
      .filter((e) => e.upstream === upstream)
      .map((e) => e.route),
  );
  return routes.filter((r) => !known.has(r));
}

describe("catalog route coverage", () => {
  it("every metrics GET route is catalogued or excluded", async () => {
    const routes = await metricsGetRoutes();
    expect(routes.length).toBeGreaterThan(10);
    expect(unlisted("metrics", routes)).toEqual([]);
  });

  it("every task-store */summary GET route is catalogued or excluded", () => {
    const routes = taskStoreSummaryRoutes();
    expect(routes).toContain("/block-episodes/summary");
    expect(routes).toContain("/readiness/summary");
    expect(unlisted("task-store", routes)).toEqual([]);
  });

  it("reports a route that is registered but neither catalogued nor excluded", () => {
    expect(unlisted("metrics", ["/metrics/brand-new"])).toEqual([
      "/metrics/brand-new",
    ]);
    expect(unlisted("task-store", ["/widgets/summary"])).toEqual([
      "/widgets/summary",
    ]);
  });

  it("a catalogued route is not reported, whichever upstream owns it", () => {
    expect(unlisted("metrics", ["/metrics/summary"])).toEqual([]);
    expect(unlisted("task-store", ["/metrics/summary"])).toEqual([
      "/metrics/summary",
    ]);
  });

  it("every catalogued route still exists upstream (no stale entries)", async () => {
    const metrics = new Set([
      ...(await metricsGetRoutes()),
      "/metrics/quality/status",
    ]);
    const taskStore = new Set(taskStoreSummaryRoutes());
    // List routes that are not */summary are not enumerated for task-store.
    const nonSummaryTaskStore = new Set(["/gate-events", "/cron-runs"]);
    for (const e of catalog) {
      if (e.upstream === "metrics") expect(metrics.has(e.route)).toBe(true);
      else
        expect(taskStore.has(e.route) || nonSummaryTaskStore.has(e.route)).toBe(
          true,
        );
    }
  });
});
