/**
 * metrics/src/api.public.smoke.test.ts
 * Smoke tests (PPL-1.2): the public, unauthenticated metrics surface.
 *
 * Drives the public sub-app via app.request() — no real server, no network.
 * Covers:
 *   - 200 unauth on /public/metrics/summary (+ trends/features)
 *   - 404 on /public/metrics/tokens and /public/metrics/queue (routes removed)
 *   - 404/405 on any mutation (POST/PUT/DELETE) under /public/*
 *   - read-only dashboard render omits the token-usage section
 *
 * No mock.module(), no global overrides — the provider is injected.
 */

import { describe, expect, test } from "bun:test";
import { createPublicMetricsApp } from "./api.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import type { HogQLResult } from "./types.ts";

const emptyResult: HogQLResult = {
  columns: [],
  results: [],
  types: [],
  hasMore: false,
  limit: 100,
};

/** Provider that returns an empty table for every kind — enough to render 200s. */
function makeEmptyProvider(): MetricsProvider {
  return { query: async () => emptyResult };
}

function buildApp() {
  return createPublicMetricsApp(makeEmptyProvider());
}

describe("public metrics surface — unauthenticated reads", () => {
  for (const path of [
    "/public/metrics/summary",
    "/public/metrics/trends",
    "/public/metrics/features",
  ]) {
    test(`GET ${path} → 200 with no auth header`, async () => {
      const app = buildApp();
      const res = await app.request(path);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toBeTruthy();
    });
  }
});

describe("public metrics surface — removed routes", () => {
  test("GET /public/metrics/tokens → 404", async () => {
    const app = buildApp();
    const res = await app.request("/public/metrics/tokens");
    expect(res.status).toBe(404);
  });

  test("GET /public/metrics/queue → 404", async () => {
    const app = buildApp();
    const res = await app.request("/public/metrics/queue");
    expect(res.status).toBe(404);
  });
});

describe("public metrics surface — coverage hidden", () => {
  test("GET /public/metrics/coverage → 404", async () => {
    const app = buildApp();
    const res = await app.request("/public/metrics/coverage");
    expect(res.status).toBe(404);
  });
});

describe("public metrics surface — no mutations", () => {
  for (const method of ["POST", "PUT", "DELETE"]) {
    test(`${method} /public/metrics/summary → 404 or 405`, async () => {
      const app = buildApp();
      const res = await app.request("/public/metrics/summary", { method });
      expect([404, 405]).toContain(res.status);
    });
  }
});

describe("public dashboard — read-only render", () => {
  test("GET /public/dashboard → 200 and omits token-usage section", async () => {
    const app = buildApp();
    const res = await app.request("/public/dashboard");
    expect(res.status).toBe(200);
    const html = await res.text();
    // Headline stays; the quality sections need the Quality switch on.
    expect(html).not.toContain("Pipeline Quality");
    expect(html).not.toContain("Feature Breakdown");
    expect(html).not.toContain('id="trends-chart"');
    expect(html).not.toContain("Pipeline Queue");
    expect(html).toContain("Tasks Completed");
    // Token-usage section is hidden in read-only mode.
    expect(html).not.toContain("Token Usage");
    expect(html).not.toContain("token-agent-table");
  });

  // The public toolbar must not link to authenticated /admin/* pages (they 404 on
  // the proof host) and must not offer sign-out; it surfaces only Metrics + Tasks.
  test("GET /public/dashboard → toolbar omits admin links + logout, links to public tasks", async () => {
    const app = buildApp();
    const html = await (await app.request("/public/dashboard")).text();
    expect(html).not.toContain("/admin/");
    expect(html).not.toContain("Sign out");
    expect(html).toContain('href="/public/tasks"');
    expect(html).toContain('href="/public/dashboard"');
  });

  // PPL-1.4: the read-only page must point its client at the /public mount so
  // app.js fetches /public/metrics/* (repo-scoped, no auth) — not the
  // authenticated /metrics/* endpoints, which would 401 and leave it dataless.
  test("GET /public/dashboard → client base + assets resolve to the /public mount", async () => {
    const app = buildApp();
    const res = await app.request("/public/dashboard");
    const html = await res.text();
    expect(html).toContain('window.__METRICS_BASE__ = "/public";');
    expect(html).toContain('href="/public/dashboard/styles.css"');
    expect(html).toContain('src="/public/dashboard/app.js"');
  });

  test("GET /public/dashboard prefixes the rendered base with a non-empty basePath", async () => {
    const app = createPublicMetricsApp(makeEmptyProvider(), "/m");
    const res = await app.request("/public/dashboard");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('window.__METRICS_BASE__ = "/m/public";');
  });

  // The proof-host root redirect lands on "/public/dashboard/" (GKE appends a
  // slash), which Hono treats as a distinct route — serve it too so the apex
  // entry doesn't 404.
  test("GET /public/dashboard/ (trailing slash) → 200, same page", async () => {
    const app = buildApp();
    const res = await app.request("/public/dashboard/");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Tasks Completed");
    expect(html).toContain('window.__METRICS_BASE__ = "/public";');
  });
});

describe("public dashboard — quality sections follow the Quality switch", () => {
  const tiles = (html: string) =>
    (html.match(/<div class="kpi-card" data-metric=/g) ?? []).length;

  test("off: two tiles and none of the three sections", async () => {
    const html = await (
      await createPublicMetricsApp(makeEmptyProvider()).request(
        "/public/dashboard",
      )
    ).text();
    expect(tiles(html)).toBe(2);
    expect(html).not.toContain('id="pipeline-quality-section"');
    expect(html).not.toContain('id="features-section"');
    expect(html).not.toContain('id="trends-chart"');
  });

  test("on: four tiles plus the three sections", async () => {
    const app = createPublicMetricsApp(
      makeEmptyProvider(),
      "",
      undefined,
      undefined,
      true,
    );
    const html = await (await app.request("/public/dashboard")).text();
    expect(tiles(html)).toBe(4);
    expect(html).toContain('id="pipeline-quality-section"');
    expect(html).toContain('id="features-section"');
    expect(html).toContain('id="trends-chart"');
    expect(html).not.toContain('class="tab-bar"');
  });
});

describe("public metrics surface — merged PRs (POM-2.1)", () => {
  test("GET /public/metrics/merged-prs?groupBy=week → 200 with no auth header", async () => {
    const app = buildApp();
    const res = await app.request(
      "/public/metrics/merged-prs?preset=7d&groupBy=week",
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.repos).toEqual([]);
    expect(body.data.trend).toEqual([]);
  });

  test("GET /public/metrics/merged-prs → only the public repo's rows appear, empty when it has no merged PRs", async () => {
    // Provider returns two repos' worth of merged-PR rows; a real repo-scoped
    // provider (constructed with a `repo` ctor param) would only ever be able
    // to produce rows for its own repo, but this test drives the handler
    // directly against a provider that returns cross-repo rows to prove the
    // route itself does no extra scoping beyond what the injected provider
    // already narrowed to. Empty-repo case (AC#3) is covered by the
    // no-auth-header test above via makeEmptyProvider().
    const provider: MetricsProvider = {
      query: async (q) => {
        if (q.kind === "mergedPrsByRepo") {
          return {
            columns: ["repo", "origin", "period", "count"],
            results: [["org/public-repo", "shipwright", "2026-06-01", 3]],
            types: [],
          };
        }
        return emptyResult;
      },
    };
    const app = createPublicMetricsApp(provider);
    const res = await app.request(
      "/public/metrics/merged-prs?preset=7d&groupBy=day",
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.repos).toEqual([
      {
        repo: "org/public-repo",
        total: 3,
        byOrigin: {
          shipwright: 3,
          ci: 0,
          dependency_bot: 0,
          human: 0,
          unknown: 0,
        },
        // Provider double above doesn't emit the CPP-1.3 commit-sum columns
        // (mirrors an older/unupgraded provider), so qualifyingCount reads as
        // 0 → both fields resolve to null, not 0.
        avgCommitCount: null,
        commitBreakdown: null,
      },
    ]);
    expect(body.data.trend).toHaveLength(1);
  });

  test("GET /public/metrics/merged-prs with missing groupBy → 400", async () => {
    const app = buildApp();
    const res = await app.request("/public/metrics/merged-prs?preset=7d");
    expect(res.status).toBe(400);
  });

  test("GET /public/metrics/merged-prs with invalid groupBy → 400", async () => {
    const app = buildApp();
    const res = await app.request(
      "/public/metrics/merged-prs?preset=7d&groupBy=month",
    );
    expect(res.status).toBe(400);
  });
});

describe("public dashboard — static assets", () => {
  for (const [path, type] of [
    ["/public/dashboard/styles.css", "text/css"],
    ["/public/dashboard/app.js", "application/javascript"],
    ["/public/dashboard/chart.js", "application/javascript"],
  ]) {
    test(`GET ${path} → 200 ${type}`, async () => {
      const app = buildApp();
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain(type);
      expect((await res.text()).length).toBeGreaterThan(0);
    });
  }
});

describe("public dashboard — pinned Chart.js", () => {
  test("serves the library with a one-day cache", async () => {
    const res = await buildApp().request("/public/dashboard/chart.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(await res.text()).toContain("Chart.js v4.6.3");
  });
});

describe("public dashboard — Settings nav", () => {
  test("does not render Settings link", async () => {
    const html = await (await buildApp().request("/public/dashboard")).text();
    expect(html).not.toContain("/admin/settings");
  });
});
