/**
 * metrics/src/api.repo-filter.fixture.smoke.test.ts
 * Smoke: the repeatable `repo` filter through app.request() with the offline
 * fixture provider. Filtered routes stay healthy and echo the filter in
 * `meta.filters`; routes with no repo dimension answer 400.
 */

import { describe, expect, test } from "bun:test";
import { createMetricsApp } from "./api.ts";
import { createFixtureTaskStoreProvider } from "./fixtures/task-store-fixtures.ts";
import { makeAccountsClientMock } from "./lib/test-helpers.ts";

function makeApp() {
  return createMetricsApp(
    new Map(),
    makeAccountsClientMock(async () => []),
    {
      provider: createFixtureTaskStoreProvider(),
      sessionSecret: "",
      dashboardDevAuth: true,
      qualityTabEnabled: true,
    },
  );
}

const FILTERED = [
  "/metrics/summary?preset=30d",
  "/metrics/trends?preset=30d",
  "/metrics/features?preset=30d",
  "/metrics/merged-prs?preset=30d&groupBy=week",
  "/metrics/coverage?preset=30d",
  "/metrics/quality/stages?preset=30d",
  "/metrics/quality/perfect-pr?preset=30d",
];
const NO_REPO_DIMENSION = ["/metrics/system-crons", "/metrics/readiness"];

describe("repo filter with the fixture provider", () => {
  for (const path of FILTERED) {
    test(`${path} reports the applied repo filters in meta`, async () => {
      const res = await makeApp().request(
        `${path}&repo=org/alpha&repo=org/beta`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        meta?: { filters?: { repo: string[] } };
      };
      expect(body.meta?.filters).toEqual({ repo: ["org/alpha", "org/beta"] });
    });

    test(`${path} without repo has no filters in meta`, async () => {
      const res = await makeApp().request(path);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { meta?: { filters?: unknown } };
      expect(body.meta?.filters).toBeUndefined();
    });
  }

  for (const path of NO_REPO_DIMENSION) {
    test(`${path} answers 400 to ?repo=`, async () => {
      const res = await makeApp().request(`${path}?repo=org/alpha`);
      expect(res.status).toBe(400);
    });
  }
});
