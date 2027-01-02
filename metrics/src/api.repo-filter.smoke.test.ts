/**
 * metrics/src/api.repo-filter.smoke.test.ts
 * Smoke: the repeatable `repo` filter on the JSON data routes. Routes whose
 * records carry a repo pass the list to the provider and echo it in
 * `meta.filters.repo`; routes with no repo dimension answer 400. Hand-built
 * provider double, dashboardDevAuth bypass.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp } from "./api.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import { MAX_REPO_FILTER } from "./schemas.ts";

const GEN = "2026-11-18T12:00:00.000Z";

function makeProvider(seen: Array<readonly string[] | undefined>) {
  const provider: MetricsProvider = {
    query: async (q) => {
      seen.push(q.repos);
      return { columns: [], results: [] } as never;
    },
    perfectPr: async (scope) => {
      seen.push(scope.repos);
      return { from: GEN, to: GEN, meta: { generatedAt: GEN } } as never;
    },
    stages: async (scope) => {
      seen.push(scope.repos);
      return {
        from: GEN,
        to: GEN,
        stages: {},
        meta: { generatedAt: GEN },
      } as never;
    },
    backToThePlan: async (scope) => {
      seen.push(scope.repos);
      return {
        from: GEN,
        to: GEN,
        byComplexity: [],
        byEntryPoint: [],
        byModel: [],
        plans: [],
        meta: { generatedAt: GEN, accountId: null },
      } as never;
    },
    siblingUsefulness: async (scope) => {
      seen.push(scope.repos);
      return {
        from: GEN,
        to: GEN,
        repos: [],
        meta: { generatedAt: GEN },
      } as never;
    },
    reviewPassSummary: async (scope) => {
      seen.push(scope.repos);
      return { reviewers: [] };
    },
    blockedWork: async (scope) => {
      seen.push(scope.repos);
      return {} as never;
    },
    systemCrons: async () => ({}) as never,
    readiness: async () => ({}) as never,
    readinessCatalogue: async () => ({}) as never,
    adherenceSummary: async () => ({}) as never,
    runsSummary: async () => ({}) as never,
  };
  return provider;
}

function makeApp(provider: MetricsProvider) {
  return createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    {
      provider,
      sessionSecret: "",
      dashboardDevAuth: true,
      qualityTabEnabled: true,
    },
  );
}

const FILTERED = [
  "/metrics/summary",
  "/metrics/trends",
  "/metrics/features",
  "/metrics/merged-prs?groupBy=week",
  "/metrics/coverage",
  "/metrics/pr-outcomes",
  "/metrics/quality/plan",
  "/metrics/quality/stages",
  "/metrics/quality/perfect-pr",
  "/metrics/quality/sibling-usefulness",
  "/metrics/quality/reviewers",
  "/metrics/quality/blocks",
];

const NO_REPO_DIMENSION = [
  "/metrics/system-crons",
  "/metrics/readiness",
  "/metrics/readiness/catalogue",
  "/metrics/quality/adherence",
  "/metrics/runs/summary",
];

const join = (path: string, qs: string) =>
  path + (path.includes("?") ? "&" : "?") + qs;

describe("repeatable repo filter", () => {
  for (const path of FILTERED) {
    test(`${path} passes every repo to the provider and reports it in meta`, async () => {
      const seen: Array<readonly string[] | undefined> = [];
      const app = makeApp(makeProvider(seen));
      const res = await app.request(join(path, "repo=a/x&repo=b/y"));
      expect(res.status).toBe(200);
      expect(seen.at(-1)).toEqual(["a/x", "b/y"]);
      const body = (await res.json()) as {
        meta?: { filters?: { repo: string[] } };
      };
      expect(body.meta?.filters).toEqual({ repo: ["a/x", "b/y"] });
    });

    test(`${path} accepts a single repo`, async () => {
      const seen: Array<readonly string[] | undefined> = [];
      const app = makeApp(makeProvider(seen));
      const res = await app.request(join(path, "repo=a/x"));
      expect(res.status).toBe(200);
      expect(seen.at(-1)).toEqual(["a/x"]);
    });

    test(`${path} without repo is unchanged: no repos, no filters in meta`, async () => {
      const seen: Array<readonly string[] | undefined> = [];
      const app = makeApp(makeProvider(seen));
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(seen.at(-1)).toBeUndefined();
      const body = (await res.json()) as { meta?: { filters?: unknown } };
      expect(body.meta?.filters).toBeUndefined();
    });

    test(`${path} rejects a malformed repo with 400`, async () => {
      const app = makeApp(makeProvider([]));
      const res = await app.request(join(path, "repo=not-a-repo"));
      expect(res.status).toBe(400);
    });

    test(`${path} accepts ${MAX_REPO_FILTER} repos and rejects one more with 400`, async () => {
      const qs = (n: number) =>
        Array.from({ length: n }, (_, i) => `repo=org/r${i}`).join("&");
      const app = makeApp(makeProvider([]));
      expect((await app.request(join(path, qs(MAX_REPO_FILTER)))).status).toBe(
        200,
      );
      expect(
        (await app.request(join(path, qs(MAX_REPO_FILTER + 1)))).status,
      ).toBe(400);
    });
  }

  for (const path of NO_REPO_DIMENSION) {
    test(`${path} answers 400 saying it has no repo dimension`, async () => {
      const app = makeApp(makeProvider([]));
      const res = await app.request(join(path, "repo=a/x"));
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("no repo dimension");
    });

    test(`${path} without repo still answers 200`, async () => {
      const app = makeApp(makeProvider([]));
      const res = await app.request(path);
      expect(res.status).toBe(200);
    });
  }
});
