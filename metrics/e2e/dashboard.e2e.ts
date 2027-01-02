/**
 * Metrics Dashboard — Playwright E2E tests.
 *
 * These tests drive the full server-rendered dashboard in a real Chromium browser.
 * The test server is started once per file via globalSetup/teardown; metrics API
 * calls are intercepted at the network layer — no live services needed.
 *
 * Session cookie auth: injectSessionCookie() signs a JWT with E2E_SESSION_SECRET,
 * which matches the SHIPWRIGHT_SESSION_SECRET the test server is started with (see startTestServer).
 * Pin SHIPWRIGHT_SESSION_SECRET on the spawn env so CI environments that export a real
 * SHIPWRIGHT_SESSION_SECRET do not break cookie auth in tests.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { sign } from "hono/jwt";

// ─── Constants ────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST_PORT = 3461;
const BASE_URL = `http://localhost:${TEST_PORT}`;

/**
 * E2E_SESSION_SECRET must match SHIPWRIGHT_SESSION_SECRET passed to the test server spawn env.
 * Both are pinned here to ensure they stay in sync. See startTestServer() for the fix.
 */
const E2E_SESSION_SECRET = "e2e-test-session-secret-32b";

/**
 * Second test-server app with the Quality tab switch on (its public surface
 * too); the default server at BASE_URL has it off. See test-server.ts.
 */
const QUALITY_URL = "http://localhost:3464";

// ─── Server lifecycle ─────────────────────────────────────────────────────────

let serverProcess: ChildProcess | null = null;

async function startTestServer(): Promise<void> {
  const serverScript = resolve(__dirname, "test-server.ts");

  serverProcess = spawn("bun", ["run", serverScript], {
    env: {
      ...process.env,
      METRICS_E2E_PORT: String(TEST_PORT),
      SHIPWRIGHT_SESSION_SECRET: E2E_SESSION_SECRET, // ← pin session secret so CI envs don't break cookie auth
    },
    stdio: "pipe",
    cwd: resolve(__dirname, "../.."),
  });

  // Wait for the server to be ready
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("Test server did not start within 10s"));
    }, 10_000);

    serverProcess?.stdout?.on("data", (data: Buffer) => {
      if (data.toString().includes("Server running on")) {
        clearTimeout(timeout);
        resolve();
      }
    });

    serverProcess?.stderr?.on("data", (data: Buffer) => {
      console.error("[test-server stderr]", data.toString());
    });

    serverProcess?.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

async function stopTestServer(): Promise<void> {
  if (serverProcess) {
    serverProcess.kill("SIGTERM");
    serverProcess = null;
  }
}

// ─── Auth helpers ─────────────────────────────────────────────────────────────

/**
 * Inject a valid admin_session cookie into the page context.
 * Signs with E2E_SESSION_SECRET — must match the SHIPWRIGHT_SESSION_SECRET the server uses.
 */
async function injectSessionCookie(
  page: Page,
  claims: Record<string, unknown> = {},
): Promise<void> {
  const payload = {
    ...claims,
    userId: "e2e-user-id",
    email: "e2e@example.com",
    name: "E2E User",
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  const token = await sign(payload, E2E_SESSION_SECRET, "HS256");
  await page.context().addCookies([
    {
      name: "admin_session",
      value: token,
      domain: "localhost",
      path: "/",
    },
  ]);
}

/**
 * Below-the-fold sections load when they come within one viewport height of
 * visible (staged loading), so tests that assert on their content scroll them
 * into view first.
 */
async function scrollToSection(page: Page, selector: string): Promise<void> {
  await page.locator(selector).scrollIntoViewIfNeeded();
}

/** Records the metrics endpoint name (e.g. "features") of every API request. */
function trackMetricsRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (req) => {
    const m = new URL(req.url()).pathname.match(/\/metrics\/([\w-]+)$/);
    if (m) seen.push(m[1]);
  });
  return seen;
}

// ─── Mock data factories ──────────────────────────────────────────────────────

function makeSummaryResponse(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      tasksCompleted: 42,
      tasksBlocked: 3,
      taskBlockedRate: 6.67,
      avgCycleTimeHours: 4.5,
      avgEstimatedHours: 4.0,
      ciGatesTotal: 120,
      ciFirstPass: 96,
      ciFirstPassRate: 80.0,
      avgFixAttempts: 1.1,
      simplifyTotal: 15,
      simplifyTotalFixes: 15,
      simplifyTotalDry: 4,
      simplifyTotalDeadCode: 3,
      simplifyTotalNaming: 5,
      simplifyTotalComplexity: 1,
      simplifyTotalConsistency: 2,
      cleanFirstReviewTotal: 38,
      cleanFirstReviewClean: 30,
      cleanFirstReviewRate: 78.95,
      shipwrightPrsMerged: 12,
      mergedPrsTotal: 20,
      shipwrightShare: 60,
      shipwrightPrsMerged7d: 5,
      cronTasksCreated: 9,
      cronTasksShipped: 4,
      complexityDist: { c1: 10, c2: 15, c3: 12, c4: 4, c5: 1 },
      ...overrides,
    },
    meta: {
      dateRange: "today",
      generatedAt: new Date().toISOString(),
      queryTimeMs: 123,
    },
  };
}

function makeTrendsResponse(rowCount = 3) {
  const rows = Array.from({ length: rowCount }, (_, i) => ({
    period: `2024-01-${String(i + 1).padStart(2, "0")}`,
    tasksCompleted: 5 + i,
    ciGates: 10 + i,
    ciFirstPass: 8 + i,
    ciFirstPassCount: 8 + i,
    simplifyPasses: 2,
    simplifyFixes: 3,
    tasksBlocked: 0,
    cleanFirstReviewTotal: 4,
    tasksStarted: 6 + i,
    cleanFirstReviewClean: 3,
    avgEstimatedHours: 4.0,
    avgFixAttempts: 1.1,
    avgCycleTimeHours: 4.2,
    shipwrightPrsMerged: 1 + i,
    simplifyTotalDry: 1,
    simplifyTotalDeadCode: 1,
    simplifyTotalNaming: 1,
    simplifyTotalComplexity: 1,
    simplifyTotalConsistency: 1,
  }));
  return {
    data: { rows },
    meta: {
      dateRange: "today",
      generatedAt: new Date().toISOString(),
      queryTimeMs: 45,
    },
  };
}

function makeFeaturesResponse(features: Array<Record<string, unknown>> = []) {
  return {
    data: { features },
    meta: {
      dateRange: "today",
      generatedAt: new Date().toISOString(),
      queryTimeMs: 20,
    },
  };
}

/**
 * Set up Playwright route mocking for all metrics API endpoints.
 * Intercepts API calls so tests run without live data services.
 */
function makePerfectPrResponse(
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  const wk = (week: string, perfect: number, missed: number) => ({
    week,
    perfect,
    missed,
    final: perfect + missed,
    blank: 0,
    closedWithoutMerge: 0,
  });
  return {
    from: "2026-11-02T08:00:00.000Z",
    to: "2026-11-23T07:59:59.999Z",
    headline: { perfect: 6, missed: 4, final: 10, rate: 0.6 },
    parts: {
      commits: { pass: 9, miss: 1, unknown: 2, rate: 0.9 },
      ci: { pass: 8, miss: 2, unknown: 0, rate: 0.8 },
      review: { pass: 7, miss: 3, unknown: 1, rate: 0.7 },
    },
    blank: 3,
    closedWithoutMerge: 2,
    strict: { perfect: 4, known: 5, rate: 0.8 },
    trend: {
      weeks: [
        wk("2026-11-02", 2, 3),
        wk("2026-11-09", 4, 1),
        wk("2026-11-16", 5, 0),
      ],
      releases: [],
    },
    meta: { generatedAt: new Date().toISOString() },
    ...over,
  };
}

function makePlanResponse() {
  const rate = (pass: number, known: number) => ({ pass, known });
  const group = (key: string | null, tasks: number) => ({
    key,
    tasks,
    commits: rate(8, 10),
    ci: rate(5, 10),
    review: rate(1, 3),
    overall: rate(4, 10),
  });
  return {
    from: "2026-12-01",
    to: "2026-12-14",
    byComplexity: [group("high", 12), group(null, 2)],
    byEntryPoint: [group("prd", 8), group("unknown", 1)],
    byModel: [group("opus", 9)],
    plans: [
      {
        planDocumentId: "doc-1",
        session: "SESSION-A",
        pluginVersion: "1.2.3",
        model: "opus",
        ranBy: "dan",
        stamped: true,
        tasks: 14,
        perfect: rate(3, 12),
      },
      {
        planDocumentId: "doc-2",
        session: null,
        pluginVersion: null,
        model: null,
        ranBy: null,
        stamped: false,
        tasks: 10,
        perfect: rate(2, 8),
      },
    ],
    meta: { generatedAt: "2026-12-14T00:00:00Z", accountId: null },
  };
}

const stageNum = (over: Record<string, unknown> = {}) => ({
  value: 3,
  unit: "count",
  numerator: null,
  denominator: null,
  ...over,
});

function defaultStages(): Record<string, unknown> {
  const na = stageNum({ value: null });
  return {
    prd: { specsRegistered: stageNum(), plannedTasksLinkedToSpec: na },
    planSession: {
      tasksPlanned: stageNum(),
      cancelledOrBlocked: stageNum({
        value: 0.2,
        unit: "share",
        numerator: 2,
        denominator: 10,
      }),
      editedAfterPlanning: na,
    },
    devTask: {
      zeroCiFixAttempts: na,
      avgCiFixAttempts: stageNum({ value: 1.5, unit: "average" }),
      verificationChecks: na,
    },
    review: {
      cleanFirstReview: na,
      timeToReviewHours: stageNum({ value: 2, unit: "hours" }),
      findingsPerReview: na,
    },
    patch: { patchRoundsPerPr: na, blockedAfterRepeatedCiFailures: na },
    ship: {
      readyToMergeToMergedHours: na,
      mergedToDeployedHours: stageNum({ value: 4, unit: "hours" }),
    },
  };
}

async function mockMetricsAPIs(
  page: Page,
  options: {
    summaryOverrides?: Record<string, unknown>;
    featureRows?: Array<Record<string, unknown>>;
    reviewerRows?: Array<Record<string, unknown>>;
    reviewersStatus?: number;
    adherence?: Record<string, unknown>;
    adherenceStatus?: number;
    perfectPr?: Record<string, unknown>;
    perfectPrStatus?: number;
    blocksStatus?: number;
    stages?: Record<string, unknown>;
    stagesStatus?: number;
  } = {},
): Promise<void> {
  await page.route("**/metrics/summary**", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(makeSummaryResponse(options.summaryOverrides)),
    });
  });

  await page.route("**/metrics/trends**", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(makeTrendsResponse()),
    });
  });

  await page.route("**/metrics/features**", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(makeFeaturesResponse(options.featureRows)),
    });
  });

  await page.route("**/metrics/quality/stages**", (route) => {
    if (options.stagesStatus && options.stagesStatus !== 200) {
      route.fulfill({
        status: options.stagesStatus,
        contentType: "application/json",
        body: JSON.stringify({ error: "unavailable" }),
      });
      return;
    }
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        from: "2026-11-11T08:00:00.000Z",
        to: "2026-11-18T07:59:59.999Z",
        stages: options.stages ?? defaultStages(),
        meta: { generatedAt: new Date().toISOString() },
      }),
    });
  });

  await page.route("**/metrics/quality/adherence**", (route) => {
    if (options.adherenceStatus && options.adherenceStatus !== 200) {
      route.fulfill({
        status: options.adherenceStatus,
        contentType: "application/json",
        body: JSON.stringify({ error: "adherence not available" }),
      });
      return;
    }
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: options.adherence ?? {
          from: null,
          to: null,
          accountId: null,
          commands: ["dev-task", "review", "patch"].map((command) => ({
            command,
            runs: 10,
            adherentRuns: 7,
            steps: [
              {
                stepNumber: "1",
                title: `${command} claim`,
                proofKind: "apiCall",
                followed: 8,
                skipped: 1,
                unmeasured: 1,
              },
            ],
          })),
        },
        meta: {
          dateRange: "today",
          generatedAt: new Date().toISOString(),
          queryTimeMs: 1,
        },
      }),
    });
  });

  await page.route("**/metrics/quality/reviewers**", (route) => {
    if (options.reviewersStatus && options.reviewersStatus !== 200) {
      route.fulfill({
        status: options.reviewersStatus,
        contentType: "application/json",
        body: JSON.stringify({ error: "unavailable" }),
      });
      return;
    }
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { reviewers: options.reviewerRows ?? [] },
        meta: {
          dateRange: "today",
          generatedAt: new Date().toISOString(),
          queryTimeMs: 1,
        },
      }),
    });
  });

  await page.route("**/metrics/quality/perfect-pr**", (route) => {
    if (options.perfectPrStatus && options.perfectPrStatus !== 200) {
      route.fulfill({
        status: options.perfectPrStatus,
        contentType: "application/json",
        body: JSON.stringify({ error: "unavailable" }),
      });
      return;
    }
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(options.perfectPr ?? makePerfectPrResponse()),
    });
  });

  await page.route("**/metrics/quality/blocks**", (route) => {
    if (options.blocksStatus && options.blocksStatus !== 200) {
      route.fulfill({
        status: options.blocksStatus,
        contentType: "application/json",
        body: JSON.stringify({ error: "unavailable" }),
      });
      return;
    }
    const kind = new URL(route.request().url()).searchParams.get("subjectKind");
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(makeBlocksResponse(kind)),
    });
  });

  await page.route("**/metrics/quality/plan**", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(makePlanResponse()),
    });
  });

  // Intercept Chart.js CDN to avoid network dependency in CI
  await page.route("**/chart.js**", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: "window.Chart = class Chart { constructor(ctx, config) { this.config = config; this.data = config && config.data; this.options = config && config.options; } destroy() {} update() {} }; Chart.defaults = {};",
    });
  });
}

function makeBlocksResponse(kind: string | null) {
  const empty = kind === "pull_request";
  const group = (episodes: number, totalDurationMs: number) => ({
    episodes,
    open: 1,
    totalDurationMs,
    medianDurationMs: 3_600_000,
    p90DurationMs: 7_200_000,
  });
  return {
    data: {
      headline: {
        blocks: empty ? 0 : 10,
        openNow: empty ? 0 : 2,
        named: {
          count: empty ? 0 : 8,
          total: empty ? 0 : 10,
          ratio: empty ? null : 0.8,
        },
      },
      categories: empty
        ? []
        : [
            {
              category: "ci",
              ...group(8, 3_600_000),
              codes: [
                {
                  code: "main_red",
                  resolver: "either",
                  ...group(8, 3_600_000),
                },
              ],
            },
            { category: "unnamed", ...group(2, 36_000_000), codes: [] },
          ],
      trend: empty
        ? []
        : [
            {
              weekStart: "2026-11-02",
              blocks: 10,
              unnamed: 2,
              categories: [],
            },
          ],
      unnamedTexts: empty ? [] : [{ text: "<img src=x> stalled", count: 2 }],
      waitingOnDependency: empty ? 0 : 3,
      reasonSources: {
        sent: { count: 5, total: 8, ratio: 0.625 },
        parsed: { count: 1, total: 8, ratio: 0.125 },
        missing: { count: 2, total: 8, ratio: 0.25 },
        notRecorded: 2,
        missingByMethod: [
          { method: "update", count: 2, total: 2, ratio: 1 },
        ],
      },
    },
    meta: {
      dateRange: "today",
      generatedAt: new Date().toISOString(),
      queryTimeMs: 1,
    },
  };
}

function makeTrendsResponseWithFullFields(rowCount = 7) {
  const rows = Array.from({ length: rowCount }, (_, i) => ({
    period: `2024-01-${String(i + 1).padStart(2, "0")}`,
    tasksCompleted: 5 + i,
    ciGates: 10 + i,
    ciFirstPass: 8 + i,
    ciFirstPassCount: 8 + i,
    simplifyPasses: 2,
    simplifyFixes: 3,
    tasksBlocked: 1,
    cleanFirstReviewTotal: 4,
    tasksStarted: 6 + i,
    cleanFirstReviewClean: 3,
    avgEstimatedHours: 4.0,
    avgFixAttempts: 1.1,
    avgCycleTimeHours: 4.2,
    shipwrightPrsMerged: 1 + i,
    simplifyTotalDry: 1,
    simplifyTotalDeadCode: 1,
    simplifyTotalNaming: 1,
    simplifyTotalComplexity: 1,
    simplifyTotalConsistency: 1,
  }));
  return {
    data: { rows },
    meta: {
      dateRange: "today",
      generatedAt: new Date().toISOString(),
      queryTimeMs: 45,
    },
  };
}

async function mockMetricsAPIsWithFullTrends(page: Page): Promise<void> {
  await page.route("**/metrics/summary**", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(makeSummaryResponse()),
    });
  });

  await page.route("**/metrics/trends**", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(makeTrendsResponseWithFullFields()),
    });
  });

  await page.route("**/metrics/features**", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(makeFeaturesResponse()),
    });
  });

  await page.route("**/chart.js**", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: "window.Chart = class Chart { constructor(ctx, config) { this.config = config; this.data = config && config.data; this.options = config && config.options; } destroy() {} update() {} }; Chart.defaults = {};",
    });
  });
}

// ─── Test setup/teardown ──────────────────────────────────────────────────────

test.beforeAll(async () => {
  await startTestServer();
});

test.afterAll(async () => {
  await stopTestServer();
});

// ─── Dashboard — page load ────────────────────────────────────────────────────

test.describe("Dashboard — page load", () => {
  test("redirects unauthenticated requests to /admin/login", async ({
    page,
  }) => {
    const _response = await page.goto(`${BASE_URL}/dashboard`, {
      waitUntil: "domcontentloaded",
    });
    // Should redirect to login
    expect(page.url()).toContain("/admin/login");
  });

  test("renders toolbar with Shipwright wordmark", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    const wordmark = page.locator(".vos-wordmark");
    await expect(wordmark).toBeVisible();
    await expect(wordmark).toContainText("Shipwright");
  });

  test("renders KPI cards", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await expect(page.locator(".kpi-grid")).toBeVisible();
    const cards = page.locator(".kpi-card");
    await expect(cards).toHaveCount(4);
  });

  test("Operations renders none of the quality sections, switch off or on", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    for (const url of [BASE_URL, QUALITY_URL]) {
      await page.goto(`${url}/dashboard`, { waitUntil: "networkidle" });
      await expect(page.locator("#kpi-tasks")).toBeVisible();
      await expect(page.locator("#pipeline-quality-section")).toHaveCount(0);
      await expect(page.locator("#features-section")).toHaveCount(0);
      await expect(page.locator("#trends-chart")).toHaveCount(0);
    }
  });

  test("operations headline shows four tiles with merged, 7-day, cron and share figures", async ({
    page,
  }) => {
    await mockMetricsAPIs(page, { summaryOverrides: { tasksCompleted: 30 } });
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await expect(page.locator(".kpi-card")).toHaveCount(4);
    await expect(page.locator("#kpi-shipwright-prs")).toHaveText("12");
    await expect(page.locator("#kpi-merged-7d")).toHaveText(
      "5 in the last 7 days",
    );
    await expect(page.locator("#kpi-tasks")).toHaveText("30");
    await expect(page.locator("#kpi-cron-created")).toHaveText("9");
    await expect(page.locator("#kpi-cron-meta")).toHaveText("4 shipped a PR");
    await expect(page.locator("#kpi-share")).toHaveText("60%");
    await expect(page.locator("#kpi-share-meta")).toHaveText(
      "12 of 20 merged PRs",
    );
    await expect(page.locator("#kpi-ci-rate")).toHaveCount(0);
    await expect(page.locator("#kpi-review-rate")).toHaveCount(0);
  });

  test("operations headline shows -- for null share and cron counts", async ({
    page,
  }) => {
    await mockMetricsAPIs(page, {
      summaryOverrides: {
        shipwrightShare: null,
        cronTasksCreated: null,
        cronTasksShipped: null,
      },
    });
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await expect(page.locator("#kpi-share")).toHaveText("--");
    await expect(page.locator("#kpi-cron-created")).toHaveText("--");
  });

  test("the 7-day figure does not change when the range changes", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    await expect(page.locator("#kpi-merged-7d")).toHaveText(
      "5 in the last 7 days",
    );
    await page.locator('.date-btn[data-range="30d"]').click();
    await expect(page.locator(".date-btn.active")).toHaveText("30D");
    await expect(page.locator("#kpi-merged-7d")).toHaveText(
      "5 in the last 7 days",
    );
  });

  test("public headline has exactly two tiles and none of the quality sections with the switch off", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await page.goto(`${BASE_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });

    await expect(page.locator(".kpi-card")).toHaveCount(2);
    for (const m of ["tasks-completed", "shipwright-prs-merged"]) {
      await expect(page.locator(`.kpi-card[data-metric="${m}"]`)).toHaveCount(
        1,
      );
    }
    for (const id of [
      "pipeline-quality-section",
      "features-section",
      "trends-chart",
    ]) {
      await expect(page.locator(`#${id}`)).toHaveCount(0);
    }
  });

  test("public headline has exactly its four tiles, the quality sections and no operator sections with the switch on", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await page.goto(`${QUALITY_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });

    for (const id of [
      "pipeline-quality-section",
      "features-section",
      "trends-chart",
    ]) {
      await expect(page.locator(`#${id}`)).toHaveCount(1);
    }

    await expect(page.locator(".kpi-card")).toHaveCount(4);
    for (const m of [
      "tasks-completed",
      "ci-first-pass",
      "shipwright-prs-merged",
      "clean-first-review",
    ]) {
      await expect(page.locator(`.kpi-card[data-metric="${m}"]`)).toHaveCount(
        1,
      );
    }
    await expect(page.locator("#kpi-review-rate")).toHaveText("79%");
    await expect(page.locator("#kpi-review-meta")).toHaveText(
      "30 of 38 reviewed merged PRs",
    );
    await expect(page.locator("#kpi-ci-meta")).toHaveText(
      "96 of 120 tasks with a CI result",
    );
    await expect(page.locator("#kpi-cron-created")).toHaveCount(0);
    for (const id of [
      "coverage-section",
      "readiness-section",
      "system-crons-section",
    ]) {
      await expect(page.locator(`#${id}`)).toHaveCount(0);
    }
  });

  test("public Pipeline Quality and Trends fill from the public routes with the switch on", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await page.route("**/chart.js**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: "window.Chart = class Chart { constructor(ctx, config) { this.data = config && config.data; window.__publicChart = this; } destroy() {} update() {} }; Chart.defaults = {};",
      }),
    );
    await page.goto(`${QUALITY_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });
    await expect(page.locator("#ci-fix-avg")).toHaveText("1.1");
    await expect(page.locator("#simplify-total")).toHaveText("15");
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __publicChart?: { data: { datasets: unknown[] } };
              }
            ).__publicChart?.data.datasets.length ?? 0,
        ),
      )
      .toBeGreaterThanOrEqual(1);
  });

  test("public page reads summary and trends once and keeps the Tasks series after both sections scroll into view", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await page.route("**/chart.js**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: "window.Chart = class Chart { constructor(ctx, config) { this.data = config && config.data; window.__publicChart = this; } destroy() {} update() {} }; Chart.defaults = {};",
      }),
    );
    // Record every summary/trends read the page issues. Counted in the page at
    // the fetch() call, so a lazy read triggered by an observer callback is
    // recorded synchronously, before the barrier below resolves.
    await page.addInitScript(() => {
      const w = window as unknown as { __readPaths: string[] };
      w.__readPaths = [];
      const orig = window.fetch.bind(window);
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const raw =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const path = new URL(raw, location.href).pathname;
        if (/\/public\/metrics\/(summary|trends)$/.test(path)) {
          w.__readPaths.push(path);
        }
        return orig(input, init);
      };
    });
    // Waits for a fresh IntersectionObserver's first callback on the element.
    // Observers are notified in creation order, so the page's own section
    // observers have run (and issued any lazy read) by the time it resolves.
    const observerBarrier = (selector: string) =>
      page.evaluate(
        (sel) =>
          new Promise<void>((resolve) => {
            const el = document.querySelector(sel);
            if (!el) return resolve();
            const io = new IntersectionObserver(() => {
              io.disconnect();
              resolve();
            });
            io.observe(el);
          }),
        selector,
      );
    const summaryRes = page.waitForResponse((r) =>
      /\/public\/metrics\/summary(\?|$)/.test(r.url()),
    );
    const trendsRes = page.waitForResponse((r) =>
      /\/public\/metrics\/trends(\?|$)/.test(r.url()),
    );
    await page.goto(`${QUALITY_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });
    await summaryRes;
    await trendsRes;
    await page.locator("#pipeline-quality-section").scrollIntoViewIfNeeded();
    await observerBarrier("#pipeline-quality-section");
    await page.locator("#trends-section").scrollIntoViewIfNeeded();
    await observerBarrier("#trends-section");
    await page.waitForLoadState("networkidle");

    const paths = await page.evaluate(
      () => (window as unknown as { __readPaths: string[] }).__readPaths,
    );
    expect(paths.filter((p) => p.endsWith("/summary"))).toHaveLength(1);
    expect(paths.filter((p) => p.endsWith("/trends"))).toHaveLength(1);
    // The start-up chart (throughput series included) is the one on screen;
    // a quality-only redraw would drop "Tasks".
    const labels = await page.evaluate(
      () =>
        (
          window as unknown as {
            __publicChart?: { data: { datasets: Array<{ label: string }> } };
          }
        ).__publicChart?.data.datasets.map((d) => d.label) ?? [],
    );
    expect(labels).toContain("Tasks");
  });

  test("renders efficiency stats section", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await expect(page.locator('[aria-label="Efficiency"]')).toBeVisible();
    const blocks = page.locator(".efficiency-grid .stat-block");
    await expect(blocks).toHaveCount(2);
  });

  test("Chart.js instance is initialised on window", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    // Chart stub sets window.Chart — confirm it's present
    const hasChart = await page.evaluate(
      () => typeof window.Chart !== "undefined",
    );
    expect(hasChart).toBe(true);
  });

  test("API key is not exposed in page source", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    const content = await page.content();
    expect(content).not.toContain("phx_");
    expect(content).not.toContain("sk_e2e_test_key");
  });
});

// ─── Dashboard — CSV export buttons ───────────────────────────────────────────

test.describe("Dashboard — CSV export buttons", () => {
  const GROUPS = [
    "headline",
    "merged-prs",
    "system-crons",
    "coverage",
    "readiness",
  ];

  test("each group's button downloads a file named for group, account and range", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    await page.locator('.date-btn[data-range="30d"]').click();

    for (const group of GROUPS) {
      const button = page.locator(`a.export-btn[data-export="${group}"]`);
      await expect(button).toHaveCount(1);
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        button.click(),
      ]);
      const name = download.suggestedFilename();
      expect(name).toContain(group);
      expect(name).toContain(".csv");
      expect(name).toMatch(/\d{4}-\d{2}-\d{2}_to_\d{4}-\d{2}-\d{2}/);
    }
  });

  test("public dashboard has no export button", async ({ page }) => {
    await mockMetricsAPIs(page);
    await page.goto(`${BASE_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });
    await expect(page.locator(".export-btn")).toHaveCount(0);
  });
});

// ─── Dashboard — date range picker ───────────────────────────────────────────

test.describe("Dashboard — date range picker", () => {
  test("1D button is active by default", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    const activeBtn = page.locator(".date-btn.active");
    await expect(activeBtn).toHaveText("1D");
  });

  test("clicking 7D then 30D quickly settles on 30D, ignoring the late 7D response", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    // Re-route summary: 7D answers slowly with its own number, 30D answers
    // fast. If the stale 7D response were rendered it would overwrite 30D.
    await page.route("**/metrics/summary**", async (route) => {
      const is7d = route.request().url().includes("preset=7d");
      if (is7d) await new Promise((r) => setTimeout(r, 1500));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          makeSummaryResponse({ tasksCompleted: is7d ? 7 : 30 }),
        ),
      });
    });

    await page.locator('.date-btn[data-range="7d"]').click();
    await page.locator('.date-btn[data-range="30d"]').click();

    const activeBtn = page.locator(".date-btn.active");
    await expect(activeBtn).toHaveText("30D");
    await expect(page.locator("#kpi-tasks")).toHaveText("30");
    // Let the delayed 7D response arrive and confirm it is not rendered.
    await page.waitForTimeout(2000);
    await expect(activeBtn).toHaveText("30D");
    await expect(page.locator("#kpi-tasks")).toHaveText("30");
  });

  test("clicking 30D switches active state", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    const btn30d = page.locator('[data-range="30d"]');
    await btn30d.click();
    await expect(btn30d).toHaveClass(/active/);

    // Previously active button should no longer be active
    const btn1d = page.locator('[data-range="today"]');
    await expect(btn1d).not.toHaveClass(/active/);
  });

  test("clicking 90D switches active state", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    const btn90d = page.locator('[data-range="90d"]');
    await btn90d.click();
    await expect(btn90d).toHaveClass(/active/);
  });

  for (const [range, groupBy] of [
    ["today", "hour"],
    ["90d", "week"],
  ] as const) {
    test(`${range} range requests ${groupBy}-grouped trends`, async ({
      page,
    }) => {
      await mockMetricsAPIs(page);
      await injectSessionCookie(page);
      await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

      // Switch away first so clicking the target range always refetches.
      const other = range === "today" ? "7d" : "today";
      await page.locator(`[data-range="${other}"]`).click();
      const requestPromise = page.waitForRequest(
        (req) =>
          req.url().includes("/metrics/trends") &&
          req.url().includes(`preset=${range}`),
      );
      await page.locator(`[data-range="${range}"]`).click();
      const url = new URL((await requestPromise).url());
      expect(url.searchParams.get("groupBy")).toBe(groupBy);
    });
  }
});

// ─── Dashboard — feature breakdown panel ─────────────────────────────────────

test.describe("Dashboard — feature breakdown panel (Quality tab)", () => {
  test("renders 2 feature rows when API returns 2 features", async ({
    page,
  }) => {
    const featureRows = [
      {
        prefix: "SW",
        tasksCompleted: 10,
        avgActualH: 3.5,
        ciFirstPassRate: 85.0,
        cleanFirstReviewTotal: 4,
        cleanFirstReviewClean: 3,
        cleanFirstReviewRate: 75,
      },
      {
        prefix: "MQ",
        tasksCompleted: 8,
        avgActualH: 4.2,
        ciFirstPassRate: 75.0,
        cleanFirstReviewTotal: 0,
        cleanFirstReviewClean: 0,
        cleanFirstReviewRate: null,
      },
    ];
    await mockMetricsAPIs(page, { featureRows });
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#features-section");

    const rows = page.locator("#features-tbody tr");
    await expect(rows).toHaveCount(2);
  });

  test("shows empty state when no feature data", async ({ page }) => {
    await mockMetricsAPIs(page, { featureRows: [] });
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#features-section");

    const emptyMsg = page.locator("#features-empty");
    await expect(emptyMsg).toBeVisible();
  });

  test("feature row shows percentage formatting for CI pass rate", async ({
    page,
  }) => {
    const featureRows = [
      {
        prefix: "SW",
        tasksCompleted: 10,
        avgActualH: 3.5,
        ciFirstPassRate: 85.0,
      },
    ];
    await mockMetricsAPIs(page, { featureRows });
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#features-section");

    const rows = page.locator("#features-tbody tr");
    const firstRow = rows.nth(0);
    // CI pass rate cell should contain "%"
    const cells = firstRow.locator("td");
    const ciCell = cells.nth(3); // Feature, Tasks, Avg Hrs, CI Pass
    await expect(ciCell).toContainText("%");
  });

  test("feature table has a Clean first review column, computed per feature", async ({
    page,
  }) => {
    const featureRows = [
      {
        prefix: "SW",
        tasksCompleted: 10,
        avgActualH: 3.5,
        ciFirstPassRate: 85.0,
        cleanFirstReviewTotal: 4,
        cleanFirstReviewClean: 3,
        cleanFirstReviewRate: 75,
      },
      {
        prefix: "MQ",
        tasksCompleted: 8,
        avgActualH: 4.2,
        ciFirstPassRate: 75.0,
        cleanFirstReviewTotal: 0,
        cleanFirstReviewClean: 0,
        cleanFirstReviewRate: null,
      },
    ];
    await mockMetricsAPIs(page, { featureRows });
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#features-section");

    await expect(
      page.locator(".features-table th", { hasText: "Clean first review" }),
    ).toHaveCount(1);
    const rows = page.locator("#features-tbody tr");
    await expect(rows.nth(0).locator("td").nth(4)).toHaveText("75% (3 of 4)");
    await expect(rows.nth(1).locator("td").nth(4)).toHaveText("--");
  });
});

// ─── Dashboard — error handling ───────────────────────────────────────────────

test.describe("Dashboard — error handling", () => {
  test("shows error toast on API error response", async ({ page }) => {
    await page.route("**/metrics/summary**", (route) => {
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          error: "upstream query failed",
          data: null,
          meta: {},
        }),
      });
    });
    await page.route("**/metrics/trends**", (route) => {
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          error: "upstream query failed",
          data: null,
          meta: {},
        }),
      });
    });
    // Allow other routes to pass through
    await page.route("**/metrics/features**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(makeFeaturesResponse()),
      }),
    );
    await page.route("**/chart.js**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: "window.Chart = class Chart { constructor(ctx, config) { this.config = config; this.data = config && config.data; this.options = config && config.options; } destroy() {} update() {} }; Chart.defaults = {};",
      }),
    );

    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    const toast = page.locator("#error-toast");
    await expect(toast).toBeVisible({ timeout: 5000 });
    await expect(toast).toContainText("Metrics error:");
  });

  test("shows error toast on network failure", async ({ page }) => {
    await page.route("**/metrics/summary**", (route) => route.abort("failed"));
    await page.route("**/metrics/trends**", (route) => route.abort("failed"));
    await page.route("**/metrics/features**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(makeFeaturesResponse()),
      }),
    );
    await page.route("**/chart.js**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: "window.Chart = class Chart { constructor(ctx, config) { this.config = config; this.data = config && config.data; this.options = config && config.options; } destroy() {} update() {} }; Chart.defaults = {};",
      }),
    );

    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "domcontentloaded" });

    const toast = page.locator("#error-toast");
    await expect(toast).toBeVisible({ timeout: 8000 });
  });
});

// ─── Dashboard — mobile viewport (375px) ─────────────────────────────────────

test.describe("Dashboard — mobile viewport (375px)", () => {
  test("layout adapts to mobile width", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    // Toolbar should still be visible
    await expect(page.locator(".vos-toolbar")).toBeVisible();
    // KPI cards should still be present
    await expect(page.locator(".kpi-grid")).toBeVisible();
  });
});

// ─── Dashboard — tablet viewport (1024px) ────────────────────────────────────

test.describe("Dashboard — tablet viewport (1024px)", () => {
  test("3-column KPI grid on tablet viewport", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    const cards = page.locator(".kpi-card");
    await expect(cards).toHaveCount(4);
    await expect(page.locator(".kpi-grid")).toBeVisible();
  });
});

// ─── Dashboard — light and dark theme ────────────────────────────────────────

test.describe("Dashboard — theme toggle", () => {
  test("follows the system preference when nothing is saved", async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("#vos-theme-toggle")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.locator("body")).toHaveCSS(
      "background-color",
      "rgb(15, 17, 23)",
    );
  });

  test("the toggle switches theme and the choice survives a reload", async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    // The shared toolbar owns the theme toggle; the dashboard hides its own.
    await expect(page.locator("#theme-toggle")).toBeHidden();
    await page.locator("#vos-theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator(".vos-toolbar")).toHaveCSS(
      "background-color",
      "rgb(23, 26, 34)",
    );

    await page.reload({ waitUntil: "networkidle" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("#vos-theme-toggle")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
});

// ─── Dashboard — metric graph modal ──────────────────────────────────────────

test.describe("Dashboard — metric graph modal", () => {
  test("clicking a metric card opens the modal", async ({ page }) => {
    await mockMetricsAPIsWithFullTrends(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    // Modal should be hidden initially
    const modal = page.locator("#metric-modal");
    await expect(modal).toBeHidden();

    // Click a KPI card
    const card = page.locator('[data-metric="tasks-completed"]').first();
    await card.click();

    // Modal should now be visible
    await expect(modal).not.toHaveAttribute("hidden");
    await expect(page.locator("#metric-modal-title")).toContainText(
      "Tasks Completed",
    );
  });

  test("pressing Escape closes the modal", async ({ page }) => {
    await mockMetricsAPIsWithFullTrends(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    // Open the modal
    const card = page.locator('[data-metric="tasks-completed"]').first();
    await card.click();
    const modal = page.locator("#metric-modal");
    await expect(modal).not.toHaveAttribute("hidden");

    // Close with Escape
    await page.keyboard.press("Escape");
    await expect(modal).toHaveAttribute("hidden", "");
  });

  test("clicking close button closes the modal", async ({ page }) => {
    await mockMetricsAPIsWithFullTrends(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    // Open the modal
    const card = page.locator('[data-metric="tasks-completed"]').first();
    await card.click();
    const modal = page.locator("#metric-modal");
    await expect(modal).not.toHaveAttribute("hidden");

    // Click close button
    await page.locator(".metric-modal-close").click();
    await expect(modal).toHaveAttribute("hidden", "");
  });
});

// ─── Dashboard — static assets ────────────────────────────────────────────────

test.describe("Dashboard — static assets", () => {
  test("serves styles.css with correct content-type", async ({ page }) => {
    await injectSessionCookie(page);
    const response = await page.request.get(`${BASE_URL}/dashboard/styles.css`);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("text/css");
  });

  test("serves app.js with correct content-type", async ({ page }) => {
    await injectSessionCookie(page);
    const response = await page.request.get(`${BASE_URL}/dashboard/app.js`);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("javascript");
  });
});

// ─── Dashboard — MG-1.2 clickable metric graphs ───────────────────────────────

test.describe("Dashboard — MG-1.2 clickable metric graphs", () => {
  test("clicking ci-first-pass KPI card opens modal with chart title", async ({
    page,
  }) => {
    await mockMetricsAPIsWithFullTrends(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });

    const card = page.locator('[data-metric="ci-first-pass"]').first();
    await card.click();

    const modal = page.locator("#metric-modal");
    await expect(modal).not.toHaveAttribute("hidden");
    await expect(page.locator("#metric-modal-title")).toContainText(
      "CI First-Pass Rate",
    );
  });

  test("clicking shipwright-prs-merged KPI card opens modal", async ({
    page,
  }) => {
    await mockMetricsAPIsWithFullTrends(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    const card = page.locator('[data-metric="shipwright-prs-merged"]').first();
    await card.click();

    const modal = page.locator("#metric-modal");
    await expect(modal).not.toHaveAttribute("hidden");
    await expect(page.locator("#metric-modal-title")).toContainText(
      "Shipwright PRs Merged",
    );
  });

  test("clicking clean-first-review KPI card opens modal", async ({ page }) => {
    await mockMetricsAPIsWithFullTrends(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });

    const card = page.locator('[data-metric="clean-first-review"]').first();
    await card.click();

    const modal = page.locator("#metric-modal");
    await expect(modal).not.toHaveAttribute("hidden");
    await expect(page.locator("#metric-modal-title")).toContainText(
      "Clean first review",
    );
  });

  test("clean-first-review drill-down plots clean / total per period", async ({
    page,
  }) => {
    // Full-trends mock rows: cleanFirstReviewTotal 4, cleanFirstReviewClean 3
    // → 75% per period. A swapped numerator/denominator would plot 133.33.
    await mockMetricsAPIsWithFullTrends(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });

    // Record Chart instances so the modal chart's data can be inspected.
    await page.evaluate(() => {
      const Base = (
        window as unknown as { Chart: new (...a: unknown[]) => unknown }
      ).Chart;
      const w = window as unknown as {
        Chart: unknown;
        __charts: Array<{ data: { datasets: Array<{ data: unknown[] }> } }>;
      };
      w.__charts = [];
      w.Chart = class extends Base {
        constructor(...args: unknown[]) {
          super(...args);
          w.__charts.push(this as never);
        }
      };
    });

    await page.locator('[data-metric="clean-first-review"]').first().click();
    await expect(page.locator("#metric-modal")).not.toHaveAttribute("hidden");

    const data = await page.evaluate(() => {
      const charts = (
        window as unknown as {
          __charts: Array<{ data: { datasets: Array<{ data: unknown[] }> } }>;
        }
      ).__charts;
      return charts[charts.length - 1]?.data.datasets[0]?.data ?? [];
    });
    expect(data.length).toBeGreaterThan(0);
    for (const v of data) expect(v).toBe(75);
  });

  test("modal renders the metric-chart canvas", async ({ page }) => {
    await mockMetricsAPIsWithFullTrends(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    const card = page.locator('[data-metric="tasks-completed"]').first();
    await card.click();

    await expect(page.locator("#metric-chart")).toBeVisible();
  });
});

// ─── Dashboard — POM-2.2 Merged PRs by repo panel ────────────────────────────
//
// These tests deliberately do NOT mock /metrics/merged-prs or
// /public/metrics/merged-prs — mockMetricsAPIs() never registers a route for
// that endpoint, so requests fall through to the real test server, which
// wires createFixtureTaskStoreProvider() (2 repos: org/alpha, org/beta) for
// the authenticated app and a repo-scoped variant (org/alpha only) for the
// /public/* mount — see metrics/e2e/test-server.ts. This exercises the panel
// against real fixture-computed data end to end.

function makeEmptyMergedPrsResponse() {
  return {
    data: {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-01-08T00:00:00.000Z",
      groupBy: "day",
      repos: [],
      trend: [],
    },
    meta: {
      dateRange: "today",
      generatedAt: new Date().toISOString(),
      queryTimeMs: 5,
    },
  };
}

test.describe("Dashboard — Merged PRs by repo panel", () => {
  // The fixture PR cassette's mergedAt dates are 1-2 days before "now" (see
  // task-store-fixtures.ts), so they fall outside the default "today" (1D)
  // window but are guaranteed inside "7d" — switch to 7D before asserting
  // populated state, mirroring the fixture's own "7d/30d always non-empty"
  // guarantee used throughout this cassette.
  test("renders heading and both canvases on /dashboard with one bar per fixture repo", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await expect(
      page.locator('[aria-label="Merged PRs by repo"] .section-title'),
    ).toHaveText("Merged PRs by repo");

    await page.locator('[data-range="7d"]').click();
    await page.waitForFunction(
      () => (window.mergedPrsBarChart?.data?.labels?.length ?? 0) > 0,
    );

    await expect(page.locator("#merged-prs-bar-chart")).toBeVisible();
    await expect(page.locator("#merged-prs-trend-chart")).toBeVisible();

    const barLabelsCount = await page.evaluate(
      () => window.mergedPrsBarChart.data.labels.length,
    );
    expect(barLabelsCount).toBe(2);
  });

  test("shows the repo selector when more than one repo is present", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await page.locator('[data-range="7d"]').click();
    await page.waitForFunction(
      () => (window.mergedPrsBarChart?.data?.labels?.length ?? 0) > 0,
    );

    await expect(page.locator("#merged-prs-repo-picker")).toBeVisible();
    // "All repos" + org/alpha + org/beta
    await expect(page.locator("#merged-prs-repo-select option")).toHaveCount(3);
  });

  test("renders on /public/dashboard scoped to only the public repo", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await page.goto(`${BASE_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });

    await expect(
      page.locator('[aria-label="Merged PRs by repo"] .section-title'),
    ).toHaveText("Merged PRs by repo");

    await page.locator('[data-range="7d"]').click();
    await page.waitForFunction(
      () => (window.mergedPrsBarChart?.data?.labels?.length ?? 0) > 0,
    );

    const barLabels = await page.evaluate(
      () => window.mergedPrsBarChart.data.labels,
    );
    expect(barLabels).toEqual(["org/alpha"]);

    // A single repo means no selector is needed.
    await expect(page.locator("#merged-prs-repo-picker")).toBeHidden();
  });

  test("changing the date range re-fetches /metrics/merged-prs with the new query", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    const requestPromise = page.waitForRequest((req) =>
      req.url().includes("/metrics/merged-prs"),
    );
    await page.locator('[data-range="30d"]').click();
    const request = await requestPromise;

    const url = new URL(request.url());
    expect(url.searchParams.get("preset")).toBe("30d");
    expect(url.searchParams.get("groupBy")).toBe("day");
  });

  test("shows the empty-state message and hides both canvases when the provider returns no merged PRs", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await page.route("**/metrics/merged-prs**", (route) => {
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(makeEmptyMergedPrsResponse()),
      });
    });
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await expect(page.locator("#merged-prs-empty")).toBeVisible();
    await expect(page.locator("#merged-prs-empty")).toHaveText(
      "No merged PRs in this range",
    );
    await expect(page.locator("#merged-prs-bar-chart")).toBeHidden();
    await expect(page.locator("#merged-prs-trend-chart")).toBeHidden();
  });
});

// ─── Dashboard — CVT-3.2 Coverage by repo section ────────────────────────────
//
// Like the Merged PRs tests, these do NOT mock /metrics/coverage — requests fall
// through to the real test server's fixture provider, which serves the
// CVT-3.1 coverage cassette: org/alpha (81 -> 82.5, delta +1.5, fresh) and
// org/beta (single stale snapshot, delta null).

test.describe("Dashboard — Coverage by repo section", () => {
  test("renders one table row per fixture repo, a trend canvas, and marks stale rows", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await expect(
      page.locator('[aria-label="Coverage by repo"] .section-title'),
    ).toHaveText("Coverage by repo");
    await expect(page.locator("#coverage-tbody tr")).toHaveCount(2);
    // The table is range-independent, but the trend follows the selected
    // range (default "today") and the fixture snapshots are days old: the
    // chart gives way to a message instead of rendering a blank canvas.
    await expect(page.locator("#coverage-trend-empty")).toBeVisible();
    await expect(page.locator("#coverage-trend-chart")).toBeHidden();
    await page.locator('.date-btn[data-range="30d"]').click();
    await expect(page.locator("#coverage-trend-chart")).toBeVisible();
    await expect(page.locator("#coverage-trend-empty")).toBeHidden();

    const alpha = page.locator('#coverage-tbody tr[data-repo="org/alpha"]');
    await expect(alpha).toContainText("82.5%");
    await expect(alpha).toContainText("+1.5 pp");
    await expect(alpha.locator(".coverage-stale-badge")).toHaveCount(0);

    const beta = page.locator('#coverage-tbody tr[data-repo="org/beta"]');
    await expect(beta).toHaveClass(/coverage-row-stale/);
    await expect(beta.locator(".coverage-stale-badge")).toBeVisible();
  });

  test("toggling the date range refetches coverage with the selected preset", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    for (const preset of ["7d", "90d"] as const) {
      const [req] = await Promise.all([
        page.waitForRequest((r) =>
          r.url().includes(`/metrics/coverage?preset=${preset}`),
        ),
        page.locator(`.date-btn[data-range="${preset}"]`).click(),
      ]);
      expect(req.url()).toContain(`preset=${preset}`);
    }
  });

  test("selecting a repo restricts the trend chart to that repo's series", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    // The trend follows the selected range (default "today"); the fixture
    // snapshots are days old, so widen to 30D first.
    await page.locator('.date-btn[data-range="30d"]').click();

    await page.waitForFunction(
      () => (window.coverageTrendChart?.data?.datasets?.length ?? 0) > 0,
    );
    await expect(page.locator("#coverage-repo-select option")).toHaveCount(3);
    const all = await page.evaluate(() =>
      window.coverageTrendChart.data.datasets.map(
        (d: { label: string }) => d.label,
      ),
    );
    expect(all).toEqual(["org/alpha", "org/beta"]);

    await page.locator("#coverage-repo-select").selectOption("org/alpha");
    const filtered = await page.evaluate(() =>
      window.coverageTrendChart.data.datasets.map(
        (d: { label: string }) => d.label,
      ),
    );
    expect(filtered).toEqual(["org/alpha"]);
  });

  test("shows the empty state with no chart error when there are no snapshots", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await mockMetricsAPIs(page);
    await page.route("**/metrics/coverage**", (route) => {
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: { repos: [], trend: [] },
          meta: {
            dateRange: "today",
            generatedAt: new Date().toISOString(),
            queryTimeMs: 5,
          },
        }),
      });
    });
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await expect(page.locator("#coverage-empty")).toBeVisible();
    await expect(page.locator("#coverage-empty")).toContainText(
      "POST /coverage-snapshots",
    );
    await expect(page.locator("#coverage-trend-chart")).toBeHidden();
    await expect(page.locator("#coverage-tbody tr")).toHaveCount(0);
    expect(consoleErrors.filter((e) => /coverage|chart/i.test(e))).toEqual([]);
  });

  test("public dashboard omits the section and has no per-task Coverage panel", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await page.goto(`${BASE_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });

    await expect(page.locator("#coverage-section")).toHaveCount(0);
    await expect(page.locator("#coverage-trend-chart")).toHaveCount(0);
    await expect(page.locator("#coverage-reports")).toHaveCount(0);
    await expect(page.locator("#coverage-delta")).toHaveCount(0);
  });

  test("per-task Coverage delta panel is gone and corrected labels render on /dashboard", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await expect(
      page.locator(".quality-panel .panel-title", { hasText: /^Coverage$/ }),
    ).toHaveCount(0);
    await expect(page.locator("#coverage-reports")).toHaveCount(0);
    await expect(page.locator("#coverage-delta")).toHaveCount(0);
    const text = await page.locator("body").innerText();
    for (const retired of [
      "Total gates",
      "Avg actual hours",
      "Avg retries",
      "Avg files changed",
      "shipwright_task_completed events",
    ]) {
      expect(text).not.toContain(retired);
    }
    await expect(
      page.locator('[data-metric="cycle-time"] .stat-block-value'),
    ).toHaveText("4.5h");
  });
});

// ─── Dashboard — Readiness by repo section (level bars) ──────────────────────
//
// /metrics/readiness is mocked per test so levels, level changes and cron
// states are deterministic. The page's inline admin base URL is rewritten to a
// fixed value in the served HTML where a test needs the admin links.

const READINESS_ADMIN_BASE = "http://admin.test";

function readinessCron(over: Record<string, unknown> = {}) {
  return {
    cron: "docs-freshness",
    level: 2,
    levelChange: 0,
    cronOff: null,
    failingAtNextLevel: false,
    openTasks: 0,
    waitingTasks: 0,
    session: "docs-freshness-org-x",
    ...over,
  };
}

function readinessRepo(over: Record<string, unknown> = {}) {
  return {
    repo: "org/x",
    level: 2,
    failingChecks: [],
    scoredAt: new Date().toISOString(),
    stale: false,
    cronLevels: {},
    levelChange: 0,
    anyOwnerRunning: true,
    crons: [readinessCron()],
    ...over,
  };
}

const READINESS_REPOS = [
  readinessRepo({
    repo: "org/low",
    level: 1,
    levelChange: -1,
    failingChecks: [
      {
        id: "lockfile",
        level: 2,
        owner: "test-readiness",
        ownerRunning: true,
        title: "Lockfile committed",
        reason: "no lockfile found",
      },
      {
        id: "no-reason-check",
        level: 2,
        owner: "test-readiness",
        ownerRunning: true,
        title: "Unexplained check",
        reason: null,
      },
      {
        id: "preview-env",
        level: 3,
        owner: "environments",
        ownerRunning: true,
        title: "Preview environment",
        reason: "none configured",
      },
    ],
    crons: [
      readinessCron({ cron: "entropy-patrol", level: 1, cronOff: "disabled" }),
      readinessCron({
        cron: "environments",
        level: 1,
        cronOff: "out_of_scope",
      }),
    ],
  }),
  readinessRepo({
    repo: "org/zero",
    level: 0,
    levelChange: null,
    crons: [
      readinessCron({
        level: 0,
        failingAtNextLevel: true,
        waitingTasks: 1,
        openTasks: 1,
      }),
    ],
  }),
  readinessRepo({
    repo: "org/top",
    level: 4,
    levelChange: 2,
    crons: [
      readinessCron({ level: 4 }),
      readinessCron({
        cron: "test-readiness",
        level: 4,
        failingAtNextLevel: true,
        openTasks: 2,
        session: "test-readiness-org-top",
      }),
      readinessCron({
        cron: "security-patrol",
        level: 3,
        failingAtNextLevel: true,
      }),
    ],
  }),
  readinessRepo({
    repo: "org/hidden",
    level: 3,
    anyOwnerRunning: false,
    crons: [readinessCron({ cronOff: "out_of_scope" })],
  }),
  readinessRepo({
    repo: "org/stale",
    level: 2,
    stale: true,
    levelChange: null,
    anyOwnerRunning: false,
    crons: [],
  }),
];

const READINESS_CATALOGUE_CRONS = [
  "docs-freshness",
  "entropy-patrol",
  "environments",
  "test-readiness",
  "security-patrol",
];

async function openReadiness(
  page: Page,
  opts: {
    claims?: Record<string, unknown>;
    adminBase?: string;
    // Forces the viewer role the page script sees; the e2e user resolves to an
    // owner, so a member view needs the served flag rewritten.
    isAdmin?: boolean;
    // "fail" makes the catalogue request answer 500.
    catalogue?: "ok" | "fail";
    // Replaces the mocked repos and trend of the /metrics/readiness response.
    repos?: Record<string, unknown>[];
    trend?: Record<string, unknown>[];
  } = {},
): Promise<string[]> {
  await mockMetricsAPIs(page);
  const requested: string[] = [];
  await page.route("**/metrics/readiness/catalogue**", (route) => {
    if (opts.catalogue === "fail") {
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "boom" }),
      });
      return;
    }
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          version: 2,
          levels: [],
          checks: [],
          systemCrons: [],
          owners: READINESS_CATALOGUE_CRONS.map((id) => ({
            id,
            joinsAt: 1,
            levels: [1, 2, 3, 4, 5].map((level) => ({
              level,
              description: `${id} description for level ${level}.`,
              docsAnchor: `${id}-level-${level}`,
              notYet: false,
            })),
          })),
        },
        meta: { generatedAt: new Date().toISOString(), queryTimeMs: 1 },
      }),
    });
  });
  await page.route("**/metrics/readiness?**", (route) => {
    requested.push(route.request().url());
    const win = Number(
      new URL(route.request().url()).searchParams.get("changeWindowDays"),
    );
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          changeWindowDays: win,
          percentAtOrAboveFloor: 50,
          repoCount: 4,
          staleCount: 1,
          levelDistribution: {},
          repos: (opts.repos ?? READINESS_REPOS).map((r) => ({
            ...r,
            levelChange:
              r.levelChange === null
                ? null
                : r.levelChange * (win === 1 ? 1 : 2),
          })),
          trend: opts.trend ?? [],
        },
        meta: { generatedAt: new Date().toISOString(), queryTimeMs: 1 },
      }),
    });
  });
  if (opts.adminBase !== undefined || opts.isAdmin !== undefined) {
    await page.route("**/dashboard", async (route) => {
      const res = await route.fetch();
      let html = await res.text();
      if (opts.adminBase !== undefined) {
        html = html.replace(
          'window.__ADMIN_BASE__ = ""',
          `window.__ADMIN_BASE__ = ${JSON.stringify(opts.adminBase)}`,
        );
      }
      if (opts.isAdmin !== undefined) {
        html = html.replace(
          /window\.__IS_ADMIN__ = (true|false)/,
          `window.__IS_ADMIN__ = ${opts.isAdmin}`,
        );
      }
      await route.fulfill({ response: res, body: html });
    });
  }
  await injectSessionCookie(page, opts.claims ?? {});
  await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
  await scrollToSection(page, "#readiness-section");
  await page.locator("#readiness-list .readiness-repo").first().waitFor();
  return requested;
}

test.describe("Dashboard — Readiness by repo section", () => {
  test("lists a bar per repo, highest level first, with no headline or trend chart", async ({
    page,
  }) => {
    await openReadiness(page);
    await expect(page.locator("#readiness-headline")).toHaveCount(0);
    await expect(page.locator("#readiness-trend-chart")).toHaveCount(0);
    // The mocked trend is empty, so the chip strip is hidden.
    await expect(page.locator("#readiness-trend")).toBeHidden();
    // org/hidden has no owning cron enabled, so it is not listed.
    await expect(page.locator("#readiness-list .readiness-repo")).toHaveCount(
      4,
    );
    await expect(
      page.locator("#readiness-list .readiness-repo-name"),
    ).toHaveText(["org/top", "org/stale", "org/low", "org/zero"]);
    await expect(page.locator('[data-repo="org/hidden"]')).toHaveCount(0);
    const fill = (repo: string) =>
      page.locator(`[data-repo="${repo}"] .readiness-bar-fill`);
    await expect(fill("org/top")).toHaveCSS("width", /^[1-9]/);
    // A Level 0 repo is listed with an empty bar.
    await expect(
      page.locator('[data-repo="org/zero"] .readiness-bar'),
    ).toHaveAttribute("aria-valuenow", "0");
    expect(
      await fill("org/zero").evaluate((el) => el.getBoundingClientRect().width),
    ).toBe(0);
    await expect(
      page.locator('[data-repo="org/stale"] .coverage-stale-badge'),
    ).toBeVisible();
  });

  test("flags a repo awaiting a re-score with a rescore badge instead of the stale one", async ({
    page,
  }) => {
    await openReadiness(page, {
      repos: [
        readinessRepo({
          repo: "org/old-catalogue",
          level: 1,
          stale: true,
          rescorePending: true,
          catalogueVersion: 2,
        }),
        readinessRepo({ repo: "org/age-stale", level: 2, stale: true }),
      ],
    });
    const badge = page.locator(
      '[data-repo="org/old-catalogue"] .readiness-rescore-badge',
    );
    await expect(badge).toHaveText("rescore pending");
    await expect(
      page.locator('[data-repo="org/age-stale"] .readiness-rescore-badge'),
    ).toHaveCount(0);
    await expect(
      page.locator('[data-repo="org/age-stale"] .coverage-stale-badge'),
    ).toHaveText("stale");
  });

  test("labels a trend week that mixes catalogue versions", async ({
    page,
  }) => {
    await openReadiness(page, {
      trend: [
        {
          weekStart: "2026-06-01T00:00:00.000Z",
          weekEnd: "2026-06-08T00:00:00.000Z",
          percentAtOrAboveFloor: 40,
          repoCount: 3,
          catalogueVersions: [2],
          catalogueChange: true,
        },
        {
          weekStart: "2026-06-08T00:00:00.000Z",
          weekEnd: "2026-06-15T00:00:00.000Z",
          percentAtOrAboveFloor: 60,
          repoCount: 3,
          catalogueVersions: [3],
          catalogueChange: false,
        },
      ],
    });
    const trend = page.locator("#readiness-trend");
    await expect(
      trend.locator('[data-week="2026-06-01"] .readiness-catalogue-change'),
    ).toHaveText("catalogue change (v2)");
    await expect(
      trend.locator('[data-week="2026-06-08"] .readiness-catalogue-change'),
    ).toHaveCount(0);
    await expect(trend.locator('[data-week="2026-06-08"]')).toContainText(
      "60%",
    );
  });

  test("expands to a row per cron with one status each, and collapses again", async ({
    page,
  }) => {
    await openReadiness(page, { adminBase: READINESS_ADMIN_BASE });
    const top = page.locator('[data-repo="org/top"]');
    const toggle = top.locator(".readiness-repo-toggle");
    const crons = top.locator(".readiness-crons");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(crons).toBeHidden();

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(crons).toBeVisible();
    await expect(top.locator(".readiness-cron-row")).toHaveCount(3);
    const status = (cron: string) =>
      top.locator(`[data-cron="${cron}"] [data-status]`);
    await expect(status("docs-freshness")).toHaveText("Passing");
    await expect(status("test-readiness")).toHaveText("In progress");
    await expect(status("test-readiness")).toHaveAttribute(
      "href",
      `${READINESS_ADMIN_BASE}/admin/sessions/test-readiness-org-top`,
    );
    await expect(status("security-patrol")).toHaveText("Not started");

    const zero = page.locator('[data-repo="org/zero"]');
    await zero.locator(".readiness-repo-toggle").click();
    await expect(zero.locator("[data-status]")).toHaveText("Waiting on you");

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(crons).toBeHidden();
  });

  test("the detail table is collapsed on load, shows reasons when opened, and filters to next-level blockers until show all", async ({
    page,
  }) => {
    await openReadiness(page);
    const low = page.locator('[data-repo="org/low"]');
    await low.locator(".readiness-repo-toggle").click();
    const detail = low.locator("details.readiness-detail");
    await expect(detail).not.toHaveAttribute("open", "");
    await expect(detail.locator("table")).toBeHidden();

    await detail.locator("summary").click();
    await expect(
      detail.getByRole("columnheader", {
        name: "What's holding this repo back",
      }),
    ).toBeVisible();
    const rows = detail.locator("tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("Lockfile committed");
    await expect(rows.nth(0)).toContainText("no lockfile found");
    await expect(rows.nth(1)).toContainText("Unexplained check");
    await expect(detail).not.toContainText("Preview environment");

    await detail.getByRole("button", { name: "Show all" }).click();
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(2)).toContainText("Preview environment");
    await expect(rows.nth(2)).toContainText("none configured");
  });

  test("a repo with no failing checks reads All checks passing", async ({
    page,
  }) => {
    await openReadiness(page);
    const zero = page.locator('[data-repo="org/zero"]');
    await zero.locator(".readiness-repo-toggle").click();
    await zero.locator("details.readiness-detail summary").click();
    await expect(zero.locator("details.readiness-detail")).toContainText(
      "All checks passing",
    );
  });

  test("every cron-by-level cell opens a popover with the description and a docs link; Escape dismisses and restores focus", async ({
    page,
  }) => {
    await openReadiness(page);
    const top = page.locator('[data-repo="org/top"]');
    await top.locator(".readiness-repo-toggle").click();
    const triggers = top.locator(".readiness-cron-level button");
    await expect(triggers).toHaveCount(3);
    const popover = page.locator("#readiness-popover");
    await expect(popover).toBeHidden();

    const trigger = top.locator('[data-cron="test-readiness"] button');
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(popover).toBeVisible();
    await expect(popover).toContainText(
      "test-readiness description for level 4.",
    );
    await expect(
      popover.getByRole("link", { name: "Learn more" }),
    ).toHaveAttribute(
      "href",
      "https://shipwrightharness.com/docs/system-crons/#test-readiness-level-4",
    );

    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(trigger).toBeFocused();

    // Outside click also dismisses.
    await trigger.click();
    await expect(popover).toBeVisible();
    await page.locator("#readiness-section .section-title").click();
    await expect(popover).toBeHidden();

    // A Level 0 cell is a trigger too, describing Level 1.
    const zero = page.locator('[data-repo="org/zero"]');
    await zero.locator(".readiness-repo-toggle").click();
    await zero.locator(".readiness-cron-level button").click();
    await expect(popover).toContainText("level 1.");
  });

  test("when the catalogue cannot be loaded the bars, cron rows and detail table still render without popovers", async ({
    page,
  }) => {
    await openReadiness(page, { catalogue: "fail" });
    await expect(page.locator("#readiness-list .readiness-repo")).toHaveCount(
      4,
    );
    await expect(
      page.locator('[data-repo="org/top"] .readiness-bar-fill'),
    ).toHaveCSS("width", /^[1-9]/);
    const top = page.locator('[data-repo="org/top"]');
    await top.locator(".readiness-repo-toggle").click();
    await expect(top.locator(".readiness-cron-row")).toHaveCount(3);
    await expect(top.locator(".readiness-cron-level button")).toHaveCount(0);
    await expect(top.locator(".readiness-cron-level").first()).toHaveText("L4");
    const low = page.locator('[data-repo="org/low"]');
    await low.locator(".readiness-repo-toggle").click();
    await low.locator("details.readiness-detail summary").click();
    await expect(low.locator("details.readiness-detail tbody tr")).toHaveCount(
      2,
    );
  });

  test("switching the date range refetches with the matching window and updates the arrow", async ({
    page,
  }) => {
    const requested = await openReadiness(page);
    const arrow = page.locator('[data-repo="org/top"] .readiness-arrow');
    // Default range is 1D: window of 1 day, change +2.
    expect(requested.at(-1)).toContain("changeWindowDays=1");
    await expect(arrow).toHaveText("▲ +2");

    for (const [range, days] of [
      ["7d", 7],
      ["30d", 30],
      ["90d", 90],
    ] as const) {
      const before = requested.length;
      await page.locator(`.date-btn[data-range="${range}"]`).click();
      await expect.poll(() => requested.length).toBeGreaterThan(before);
      expect(requested.at(-1)).toContain(`changeWindowDays=${days}`);
      await expect(arrow).toHaveText("▲ +4");
    }
  });

  test("an admin viewer gets Enable and Add links to the system-crons page", async ({
    page,
  }) => {
    await openReadiness(page, {
      claims: { isAdmin: true },
      adminBase: READINESS_ADMIN_BASE,
    });
    const low = page.locator('[data-repo="org/low"]');
    await low.locator(".readiness-repo-toggle").click();
    const enable = low.locator('[data-cron="entropy-patrol"] [data-status]');
    await expect(enable).toHaveText("Enable entropy-patrol");
    await expect(enable).toHaveAttribute(
      "href",
      `${READINESS_ADMIN_BASE}/admin/settings/system-crons?cron=entropy-patrol`,
    );
    const add = low.locator('[data-cron="environments"] [data-status]');
    await expect(add).toHaveText("Add this repo to environments");
    await expect(add).toHaveAttribute("href", /\?cron=environments$/);
  });

  test("a member viewer sees text, not a link, for a cron that is off", async ({
    page,
  }) => {
    await openReadiness(page, {
      adminBase: READINESS_ADMIN_BASE,
      isAdmin: false,
    });
    const low = page.locator('[data-repo="org/low"]');
    await low.locator(".readiness-repo-toggle").click();
    const off = low.locator('[data-cron="entropy-patrol"] [data-status]');
    await expect(off).toHaveText(
      "entropy-patrol is not enabled for this repo; ask an admin",
    );
    await expect(off).not.toHaveAttribute("href", /.*/);
    await expect(low.locator("a.readiness-status--cron-off")).toHaveCount(0);
  });

  test("with no admin base URL the cron-off status is text only for an admin", async ({
    page,
  }) => {
    await openReadiness(page, { claims: { isAdmin: true }, adminBase: "" });
    const low = page.locator('[data-repo="org/low"]');
    await low.locator(".readiness-repo-toggle").click();
    const off = low.locator('[data-cron="entropy-patrol"] [data-status]');
    await expect(off).toHaveText("Enable entropy-patrol");
    await expect(off).not.toHaveAttribute("href", /.*/);
  });

  test("shows the empty state when no repo is listed", async ({ page }) => {
    await mockMetricsAPIs(page);
    await page.route("**/metrics/readiness?**", (route) => {
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: {
            changeWindowDays: 1,
            percentAtOrAboveFloor: null,
            repoCount: 0,
            staleCount: 0,
            levelDistribution: {},
            repos: [],
            trend: [],
          },
          meta: { generatedAt: new Date().toISOString(), queryTimeMs: 1 },
        }),
      });
    });
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    await scrollToSection(page, "#readiness-section");
    await expect(page.locator("#readiness-empty")).toBeVisible();
    await expect(page.locator("#readiness-empty")).toContainText(
      "agent-readiness",
    );
    await expect(page.locator("#readiness-list .readiness-repo")).toHaveCount(
      0,
    );
  });

  test("public dashboard omits the section", async ({ page }) => {
    await mockMetricsAPIs(page);
    await page.goto(`${BASE_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });
    await expect(page.locator("#readiness-section")).toHaveCount(0);
  });
});

// ─── Dashboard — staged section loading ───────────────────────────────────────

test.describe("Dashboard — staged section loading", () => {
  // A deliberately short viewport keeps the one-viewport lookahead (rootMargin
  // 100%) small, so only the sections at the very top count as "near".
  const SHORT_VIEWPORT = { width: 1280, height: 120 };
  // The feature table is staged too, but only the Quality tab renders it.
  const DEFERRED = ["merged-prs", "coverage", "readiness", "system-crons"];

  test("before scrolling only summary and trends are requested; scrolling a section requests its endpoint once", async ({
    page,
  }) => {
    await page.setViewportSize(SHORT_VIEWPORT);
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    const seen = trackMetricsRequests(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    await page.locator('.date-btn[data-range="7d"]').click();
    await page.waitForLoadState("networkidle");

    expect(seen.filter((e) => DEFERRED.includes(e))).toEqual([]);
    expect(seen).toContain("summary");
    expect(seen).toContain("trends");
    await expect(page.locator("#system-crons-section")).toHaveAttribute(
      "data-state",
      "idle",
    );
    await expect(
      page.locator("#system-crons-section [data-section-placeholder]"),
    ).toBeVisible();

    await scrollToSection(page, "#system-crons-section");
    await expect(page.locator("#system-crons-section")).toHaveAttribute(
      "data-state",
      "loaded",
    );
    await expect(
      page.locator("#system-crons-section [data-section-placeholder]"),
    ).toBeHidden();
    expect(seen.filter((e) => e === "system-crons")).toHaveLength(1);
    expect(seen).not.toContain("features");
  });

  test("changing the range without scrolling requests no never-seen sections", async ({
    page,
  }) => {
    await page.setViewportSize(SHORT_VIEWPORT);
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    const seen = trackMetricsRequests(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    seen.length = 0;

    await page.locator('.date-btn[data-range="30d"]').click();
    await page.locator('.date-btn[data-range="90d"]').click();
    await page.waitForLoadState("networkidle");

    expect(seen.length).toBeGreaterThan(0);
    for (const endpoint of seen) {
      expect(["summary", "trends"]).toContain(endpoint);
    }
  });

  test("a range change refetches only sections that were already loaded", async ({
    page,
  }) => {
    await page.setViewportSize(SHORT_VIEWPORT);
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    const seen = trackMetricsRequests(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    await scrollToSection(page, "#system-crons-section");
    await expect(page.locator("#system-crons-section")).toHaveAttribute(
      "data-state",
      "loaded",
    );
    seen.length = 0;

    await page.locator('.date-btn[data-range="30d"]').click();
    await page.waitForLoadState("networkidle");

    expect(seen.filter((e) => e === "system-crons")).toHaveLength(1);
    // The feature table is not on Operations, so it is never requested.
    expect(seen).not.toContain("features");
  });

  test("a failed section on the Quality tab shows an inline error with a keyboard-operable retry", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    let failFeatures = true;
    await page.route("**/metrics/features**", (route) => {
      if (failFeatures) {
        return route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "boom" }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          makeFeaturesResponse([
            {
              prefix: "SW",
              tasksCompleted: 10,
              avgActualH: 3.5,
              ciFirstPassRate: 85.0,
            },
          ]),
        ),
      });
    });
    const seen = trackMetricsRequests(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    // Let the feature table start loading before jumping past it.
    await scrollToSection(page, "#features-section");
    await expect(page.locator("#features-section")).not.toHaveAttribute(
      "data-state",
      "idle",
    );
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));

    const features = page.locator("#features-section");
    await expect(features).toHaveAttribute("data-state", "error");
    await expect(features.locator("[data-section-error]")).toBeVisible();
    // Every other staged section is unaffected.
    const others = await page
      .locator("[data-section]:not(#features-section)")
      .evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.state));
    expect(others).not.toContain("error");

    // Retry is reachable with Tab alone and fires on Enter.
    failFeatures = false;
    let focused = false;
    for (let i = 0; i < 400 && !focused; i++) {
      await page.keyboard.press("Tab");
      focused = await page.evaluate(
        () =>
          document.activeElement?.matches(
            "#features-section [data-section-retry]",
          ) ?? false,
      );
    }
    expect(focused).toBe(true);
    const before = seen.filter((e) => e === "features").length;
    await page.keyboard.press("Enter");

    await expect(features).toHaveAttribute("data-state", "loaded");
    await expect(page.locator("#features-tbody tr")).toHaveCount(1);
    expect(seen.filter((e) => e === "features")).toHaveLength(before + 1);
  });

  test("the public dashboard stages sections the same way", async ({
    page,
  }) => {
    await page.setViewportSize(SHORT_VIEWPORT);
    await mockMetricsAPIs(page);
    const seen = trackMetricsRequests(page);
    await page.goto(`${BASE_URL}/public/dashboard`, {
      waitUntil: "networkidle",
    });

    expect(seen.filter((e) => DEFERRED.includes(e))).toEqual([]);
    expect(seen).toContain("summary");
    expect(seen).toContain("trends");

    await scrollToSection(page, "#merged-prs-section");
    await expect(page.locator("#merged-prs-section")).toHaveAttribute(
      "data-state",
      "loaded",
    );
    expect(seen.filter((e) => e === "merged-prs")).toHaveLength(1);
  });
});

// ─── Dashboard — table paging (25 rows at a time) ─────────────────────────────
//
// The long-table server (test-server.ts, port 3463) serves 32 coverage rows.

test.describe("Dashboard — long table paging", () => {
  const LONG_URL = "http://localhost:3463";

  test("shows 25 rows, then 32 via a keyboard-activated Show more", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${LONG_URL}/dashboard`, { waitUntil: "networkidle" });
    await scrollToSection(page, "#coverage-repo-table");

    const rows = page.locator("#coverage-tbody tr");
    const pager = page.locator("#coverage-repo-table + .table-pager");
    await expect(rows).toHaveCount(25);
    await expect(pager.locator(".table-pager-count")).toHaveText("25 of 32");

    const more = pager.getByRole("button", { name: "Show more" });
    await more.focus();
    await expect(more).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(rows).toHaveCount(32);
    await expect(pager.locator(".table-pager-count")).toHaveText("32 of 32");
    await expect(more).toBeHidden();
  });

  test("short tables show no paging control", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    await scrollToSection(page, "#coverage-repo-table");
    await expect(page.locator("#coverage-tbody tr")).toHaveCount(2);
    await expect(page.locator(".table-pager:visible")).toHaveCount(0);
  });
});

test.describe("Navbar account selector (platform admin)", () => {
  async function openAs(page: Page, claims: Record<string, unknown>, qs = "") {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page, claims);
    await page.goto(`${BASE_URL}/dashboard${qs}`, {
      waitUntil: "networkidle",
    });
  }

  test("pinned owner sees no selector", async ({ page }) => {
    await openAs(page, {});
    await expect(page.locator("#account-select")).toHaveCount(0);
  });

  test("admin lists All plus each account, defaulting to All", async ({
    page,
  }) => {
    await openAs(page, { isAdmin: true });
    const select = page.locator("#account-select");
    await expect(select).toBeVisible();
    await expect(select).toHaveValue("all");
    await expect(select.locator("option")).toHaveText([
      "All accounts",
      "Acme",
      "Bolt",
    ]);
  });

  test("switching accounts updates the URL and reloads with accountId on every fetch", async ({
    page,
  }) => {
    const requests: string[] = [];
    // Record the page URL a request came from, so a request still in flight
    // from the pre-switch page is not attributed to the post-switch page.
    const fromPage: string[] = [];
    page.on("request", (req) => {
      const u = new URL(req.url());
      if (!/\/metrics\/[\w-]+$/.test(u.pathname)) return;
      requests.push(req.url());
      fromPage.push(req.frame().url());
    });
    await openAs(page, { isAdmin: true });
    await scrollToSection(page, "#readiness-section");
    expect(requests.length).toBeGreaterThan(0);
    // "All accounts" is sent explicitly so the API never falls back to the
    // selector cookie.
    for (const r of requests) expect(r).toContain("accountId=all");

    requests.length = 0;
    fromPage.length = 0;
    // The navbar selector reloads with `?account=` (and writes the cookie);
    // the page still sends `accountId=` to the metrics API.
    await Promise.all([
      page.waitForURL(/[?&]account=acct_a/),
      page.locator("#account-select").selectOption("acct_a"),
    ]);
    await page.waitForLoadState("networkidle");
    await scrollToSection(page, "#readiness-section");
    await expect(page.locator("#account-select")).toHaveValue("acct_a");
    const switched = requests.filter((_, i) =>
      fromPage[i].includes("account=acct_a"),
    );
    expect(switched.length).toBeGreaterThan(0);
    for (const r of switched) expect(r).toContain("accountId=acct_a");
    expect(switched.some((r) => r.includes("/metrics/readiness"))).toBe(true);

    await Promise.all([
      page.waitForURL(/[?&]account=all/),
      page.locator("#account-select").selectOption("all"),
    ]);
  });

  test("cookie names an account but `?account=all` sends accountId=all on every fetch", async ({
    page,
  }) => {
    const requests: string[] = [];
    page.on("request", (req) => {
      const u = new URL(req.url());
      if (/\/metrics\/[\w-]+$/.test(u.pathname)) requests.push(req.url());
    });
    await page.context().addCookies([
      {
        name: "shipwright_account",
        value: "acct_b",
        domain: "localhost",
        path: "/",
      },
    ]);
    await openAs(page, { isAdmin: true }, "?account=all");
    await expect(page.locator("#account-select")).toHaveValue("all");
    await scrollToSection(page, "#readiness-section");
    expect(requests.length).toBeGreaterThan(0);
    for (const r of requests) {
      expect(r).toContain("accountId=all");
      expect(r).not.toContain("acct_b");
    }
  });

  test("a shared URL preselects the account (`?account=` and legacy `?accountId=`)", async ({
    page,
  }) => {
    await openAs(page, { isAdmin: true }, "?account=acct_b");
    await expect(page.locator("#account-select")).toHaveValue("acct_b");
    await openAs(page, { isAdmin: true }, "?accountId=acct_b");
    await expect(page.locator("#account-select")).toHaveValue("acct_b");
  });

  test("switching from a legacy `?accountId=` URL drops it so the new account renders", async ({
    page,
  }) => {
    await openAs(page, { isAdmin: true }, "?accountId=acct_b");
    await expect(page.locator("#account-select")).toHaveValue("acct_b");
    await Promise.all([
      page.waitForURL(/[?&]account=acct_a/),
      page.locator("#account-select").selectOption("acct_a"),
    ]);
    await page.waitForLoadState("networkidle");
    expect(new URL(page.url()).searchParams.has("accountId")).toBe(false);
    await expect(page.locator("#account-select")).toHaveValue("acct_a");
  });
});

// ─── Dashboard — range in URL ────────────────────────────────────────────────

test.describe("Dashboard — range in the URL", () => {
  test("choosing a range updates the URL and a reload keeps it", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });

    await page.locator('.date-btn[data-range="7d"]').click();
    await expect(page).toHaveURL(/[?&]range=7d/);

    await page.reload({ waitUntil: "networkidle" });
    await expect(page.locator(".date-btn.active")).toHaveText("7D");
  });

  test("a range in the URL on first load is the active range", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard?range=30d`, {
      waitUntil: "networkidle",
    });
    await expect(page.locator(".date-btn.active")).toHaveText("30D");
  });

  test("changing the range keeps the tab and account params in the URL", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard?tab=operations&account=all`, {
      waitUntil: "networkidle",
    });
    await page.locator('.date-btn[data-range="90d"]').click();
    await expect(page).toHaveURL(/tab=operations/);
    await expect(page).toHaveURL(/account=all/);
    await expect(page).toHaveURL(/range=90d/);
  });

  test("an unknown tab renders Operations with no tab bar", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    const res = await page.goto(`${BASE_URL}/dashboard?tab=unknown`, {
      waitUntil: "networkidle",
    });
    expect(res?.status()).toBe(200);
    await expect(page.locator("#kpi-tasks")).toBeVisible();
    await expect(page.locator(".tab-bar")).toHaveCount(0);
  });
});

// ─── System crons: fired / created columns and outcome bar ───────────────────

test.describe("Dashboard — system crons outcome bar and no-coverage line", () => {
  const fcount = (count: number, extra: Record<string, string> = {}) => ({
    count,
    filter: { originKind: "cron", originRef: "entropy", ...extra },
  });
  const cronRow = {
    id: "entropy",
    accountId: "default",
    name: "Entropy patrol",
    enabled: true,
    schedule: "0 7 * * *",
    fires: fcount(7, { kind: "fires" }),
    tasksCreated: fcount(5, { kind: "created" }),
    buckets: {
      shipped: fcount(2, { bucket: "shipped" }),
      inFlight: fcount(1, { bucket: "inFlight" }),
      stuck: fcount(1, { bucket: "stuck" }),
      failed: fcount(0, { bucket: "failed" }),
      noOp: fcount(1, { bucket: "noOp" }),
      pending: fcount(0, { bucket: "pending" }),
    },
    followOn: { created: fcount(0), shipped: fcount(0) },
  };

  async function openCrons(page: Page): Promise<void> {
    await mockMetricsAPIs(page, {
      summaryOverrides: { noCoverageRepos: ["org/bare", "org/none"] },
    });
    await page.route("**/metrics/system-crons**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          from: "2026-01-01T00:00:00.000Z",
          to: "2026-01-02T00:00:00.000Z",
          crons: [cronRow],
          meta: {
            generatedAt: new Date().toISOString(),
            repoCount: 2,
            accountId: null,
          },
        }),
      }),
    );
    await page.route("**/dashboard", async (route) => {
      const res = await route.fetch();
      const html = (await res.text()).replace(
        'window.__ADMIN_BASE__ = ""',
        'window.__ADMIN_BASE__ = "http://admin.test"',
      );
      await route.fulfill({ response: res, body: html });
    });
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    await scrollToSection(page, "#system-crons-section");
    await page.locator('#system-crons-tbody tr[data-cron="entropy"]').waitFor();
  }

  test("fired and tasks created link to the list behind each count", async ({
    page,
  }) => {
    await openCrons(page);
    const row = page.locator('tr[data-cron="entropy"]');
    const fired = row.locator('a[data-field="fired"]');
    await expect(fired).toHaveText("7");
    await expect(fired).toHaveAttribute(
      "href",
      /^http:\/\/admin\.test\/admin\/tasks\?.*originRef=entropy.*kind=fires/,
    );
    const created = row.locator('a[data-field="tasksCreated"]');
    await expect(created).toHaveText("5");
    await expect(created).toHaveAttribute("href", /kind=created/);
  });

  test("outcome bar has a text legend with a value for every segment", async ({
    page,
  }) => {
    await openCrons(page);
    const legend = page.locator('tr[data-cron="entropy"] .outcome-legend li');
    await expect(legend).toHaveText([
      "Shipped 2",
      "In flight 1",
      "Stuck 1",
      "Failed 0",
      "No-op 1",
      "Pending 0",
    ]);
    // Segments with no tasks are not drawn; the others are, with a width.
    await expect(
      page.locator('tr[data-cron="entropy"] .outcome-seg'),
    ).toHaveCount(4);
    await expect(
      page.locator('tr[data-cron="entropy"] .outcome-seg-shipped').first(),
    ).toHaveCSS("width", /^[1-9]/);
  });

  test("the no-coverage line names repos with merged PRs and no coverage", async ({
    page,
  }) => {
    await openCrons(page);
    await expect(page.locator("#no-coverage-line")).toHaveText(
      "No coverage reported for repos with merged PRs in range: org/bare, org/none",
    );
  });

  test("the no-coverage line is hidden when every repo has coverage", async ({
    page,
  }) => {
    await mockMetricsAPIs(page, { summaryOverrides: { noCoverageRepos: [] } });
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "networkidle" });
    await expect(page.locator("#no-coverage-line")).toBeHidden();
  });
});

// ─── Dashboard — Quality tab: back to the plan ───────────────────────────────

test.describe("Dashboard — back to the plan (Quality tab)", () => {
  test("renders the three tables with numerator/denominator and an unstamped label", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const section = page.locator("#plan-section");
    await expect(section).toHaveAttribute("data-state", "loaded");
    await expect(page.locator("#plan-complexity-table")).toBeVisible();
    await expect(page.locator("#plan-model-table")).toBeVisible();
    await expect(page.locator("#plan-plans-table")).toBeVisible();
    await expect(page.locator("#plan-complexity-tbody tr")).toHaveCount(2);
    await expect(
      page.locator("#plan-complexity-tbody tr").first(),
    ).toContainText("5/10 (50%)");
    await expect(page.locator("#plan-entry-point-tbody tr")).toHaveCount(2);
    await expect(page.locator("#plan-model-tbody tr")).toHaveCount(1);
    const plans = page.locator("#plan-plans-tbody tr");
    await expect(plans).toHaveCount(2);
    await expect(plans.first()).toContainText("3/12 (25%)");
    await expect(plans.nth(1)).toContainText("unstamped");
  });

  test("a failed read shows not available and leaves the rest of the tab intact", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await page.route("**/metrics/quality/plan**", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "boom" }),
      }),
    );
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    // Let the feature table start loading before jumping past it.
    await scrollToSection(page, "#features-section");
    await expect(page.locator("#features-section")).not.toHaveAttribute(
      "data-state",
      "idle",
    );
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(page.locator("#plan-section")).toHaveAttribute(
      "data-state",
      "error",
    );
    await expect(
      page.locator("#plan-section [data-section-error]"),
    ).toContainText("not available");
    await expect(page.locator("#features-section")).toBeVisible();
    await expect(page.locator("#pipeline-quality-section")).toBeVisible();
    await expect(page.locator("#features-section")).toHaveAttribute(
      "data-state",
      "loaded",
    );
  });
});

// ─── Dashboard — Quality tab switch ──────────────────────────────────────────
//
// The default server (3461) has the switch off; test-server.ts serves a second
// app with it on at port 3464.

test.describe("Dashboard — Quality tab switch", () => {
  test("off: ?tab=quality shows Operations and no tab bar", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${BASE_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await expect(page.locator(".tab-bar")).toHaveCount(0);
    await expect(page.locator("#kpi-tasks")).toBeVisible();
    await expect(page.locator("#quality-tab")).toHaveCount(0);
  });

  test("on: switching tabs shows Quality without Operations requests", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard`, { waitUntil: "networkidle" });
    await expect(page.locator(".tab-bar a")).toHaveCount(2);
    await expect(page.locator("#kpi-tasks")).toBeVisible();

    const operationsRequests: string[] = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (/\/metrics\/(summary|trends)$/.test(path)) {
        operationsRequests.push(path);
      }
    });
    await page.locator(".tab-bar a", { hasText: "Quality" }).click();
    await page.waitForLoadState("networkidle");
    await expect(page).toHaveURL(/tab=quality/);
    await expect(page.locator("#quality-tab")).toBeVisible();
    await expect(page.locator("#kpi-tasks")).toHaveCount(0);
    await expect(
      page.locator(".tab-link.active", { hasText: "Quality" }),
    ).toBeVisible();
    // First paint makes no summary or trends request; each is read once, only
    // when its section (Pipeline Quality, Trends) is scrolled into view.
    expect(operationsRequests).toEqual([]);
    await page.locator("#pipeline-quality-section").scrollIntoViewIfNeeded();
    await page.locator("#trends-section").scrollIntoViewIfNeeded();
    await page.waitForLoadState("networkidle");
    expect(
      operationsRequests.filter((p) => p.endsWith("/summary")),
    ).toHaveLength(1);
    expect(
      operationsRequests.filter((p) => p.endsWith("/trends")),
    ).toHaveLength(1);
  });

  test("on: Pipeline Quality fills from recorded data and Trends draws a quality series once scrolled into view", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.route("**/chart.js**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: "window.Chart = class Chart { constructor(ctx, config) { this.config = config; this.data = config && config.data; window.__qualityChart = this; } destroy() {} update() {} }; Chart.defaults = {};",
      }),
    );
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator("#pipeline-quality-section").scrollIntoViewIfNeeded();
    await expect(page.locator("#ci-fix-avg")).toHaveText("1.1");
    await expect(page.locator("#simplify-total")).toHaveText("15");
    await expect(page.locator("#val-dry")).toHaveText("4");
    await page.locator("#trends-section").scrollIntoViewIfNeeded();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __qualityChart?: { data: { datasets: unknown[] } };
              }
            ).__qualityChart?.data.datasets.length ?? 0,
        ),
      )
      .toBeGreaterThanOrEqual(1);
    const labels = await page.evaluate(() =>
      (
        window as unknown as {
          __qualityChart: { data: { datasets: Array<{ label: string }> } };
        }
      ).__qualityChart.data.datasets.map((d) => d.label),
    );
    expect(labels).not.toContain("Tasks");
  });

  test("on: with no data in range the figures show the placeholder and the chart its empty state, without a console error", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await page.route("**/metrics/summary**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          makeSummaryResponse({
            avgFixAttempts: null,
            simplifyTotalFixes: null,
            simplifyTotalDry: null,
            simplifyTotalDeadCode: null,
            simplifyTotalNaming: null,
            simplifyTotalComplexity: null,
            simplifyTotalConsistency: null,
          }),
        ),
      }),
    );
    await page.route("**/metrics/trends**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: { rows: [] }, meta: {} }),
      }),
    );
    await injectSessionCookie(page);
    const errors: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    // Both reads are lazy: register the waits before navigating so a section
    // already in view on load is still caught.
    const summaryRes = page.waitForResponse((r) =>
      r.url().includes("/metrics/summary"),
    );
    const trendsRes = page.waitForResponse((r) =>
      r.url().includes("/metrics/trends"),
    );
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await page.locator("#pipeline-quality-section").scrollIntoViewIfNeeded();
    await summaryRes;
    // The server renders "--" too; the bar width is only set once the
    // summary response has been rendered.
    await expect(page.locator("#bar-dry")).toHaveAttribute(
      "style",
      /width:\s*0%/,
    );
    await expect(page.locator("#ci-fix-avg")).toHaveText("--");
    await expect(page.locator("#simplify-total")).toHaveText("--");
    await expect(page.locator("#val-dry")).toHaveText("--");
    await page.locator("#trends-section").scrollIntoViewIfNeeded();
    await trendsRes;
    // The empty state is text drawn on the canvas with no chart instance; the
    // canvas stays blank until the trends response is processed.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const c = document.getElementById(
            "trends-chart",
          ) as HTMLCanvasElement | null;
          const ctx = c?.getContext("2d");
          if (!c || !ctx || c.width === 0 || c.height === 0) return false;
          const px = ctx.getImageData(0, 0, c.width, c.height).data;
          for (let i = 3; i < px.length; i += 4) if (px[i] !== 0) return true;
          return false;
        }),
      )
      .toBe(true);
    expect(
      await page.evaluate(
        () => (window as unknown as { trendsChart?: unknown }).trendsChart,
      ),
    ).toBeFalsy();
    expect(errors).toEqual([]);
  });

  test("on: navigating Operations to Quality and back keeps each tab's content separate", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard`, { waitUntil: "networkidle" });
    await expect(page.locator("#kpi-tasks")).toBeVisible();

    await page.locator(".tab-bar a", { hasText: "Quality" }).click();
    await expect(page).toHaveURL(/tab=quality/);
    await expect(page.locator("#quality-tab")).toBeVisible();
    await expect(page.locator("#kpi-tasks")).toHaveCount(0);

    await page.locator(".tab-bar a", { hasText: "Operations" }).click();
    await expect(page).not.toHaveURL(/tab=quality/);
    await expect(page.locator("#kpi-tasks")).toBeVisible();
    await expect(page.locator("#quality-tab")).toHaveCount(0);
    await expect(
      page.locator(".tab-link.active", { hasText: "Operations" }),
    ).toBeVisible();
  });

  test("on: the Quality tab renders Pipeline Quality, the feature table and the trends chart, and Operations renders none", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await expect(page.locator("#pipeline-quality-section")).toBeVisible();
    await expect(page.locator("#features-section")).toBeVisible();
    await expect(page.locator("#trends-chart")).toBeVisible();
    // Pipeline Quality keeps only CI fix attempts, simplify fixes and commits
    // per PR: no clean-first-review or CI-first-pass rate.
    const panels = page.locator(
      '[aria-label="Pipeline quality"] .quality-panel',
    );
    await expect(panels).toHaveCount(3);
    await expect(page.locator("#cfr-rate")).toHaveCount(0);
    await expect(page.locator("#ci-first")).toHaveCount(0);

    await page.goto(`${QUALITY_URL}/dashboard`, { waitUntil: "networkidle" });
    await expect(page.locator("#pipeline-quality-section")).toHaveCount(0);
    await expect(page.locator("#features-section")).toHaveCount(0);
    await expect(page.locator("#trends-chart")).toHaveCount(0);
  });
});

// ─── Dashboard — reviewers table (Quality tab) ───────────────────────────────

test.describe("Dashboard — reviewers table (Quality tab)", () => {
  const reviewer = (over: Record<string, unknown> = {}) => ({
    reviewerType: "security",
    passes: 4,
    returned: 10,
    survived: 7,
    posted: 6,
    caughtAlone: 3,
    alsoRaised: 2,
    findingsPerPass: 2.5,
    shareUpheld: { survived: 7, returned: 10, ratio: 0.7 },
    ranWhenConfigured: { available: false, value: null },
    ...over,
  });

  test("renders one row per reviewer with share upheld as numerator/denominator", async ({
    page,
  }) => {
    await mockMetricsAPIs(page, {
      reviewerRows: [
        reviewer(),
        reviewer({
          reviewerType: "tests",
          returned: 0,
          survived: 0,
          findingsPerPass: null,
          shareUpheld: { survived: 0, returned: 0, ratio: null },
        }),
      ],
    });
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#reviewers-section");

    const rows = page.locator("#reviewers-tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("7/10");
    await expect(rows.nth(0)).toContainText("not available");
    await expect(rows.nth(1).locator("td").nth(2)).toHaveText("not available");
  });

  test("shows an empty state when no reviewer ran", async ({ page }) => {
    await mockMetricsAPIs(page, { reviewerRows: [] });
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#reviewers-section");
    await expect(page.locator("#reviewers-empty")).toBeVisible();
  });

  test("a failed fetch shows not available and leaves the tab intact", async ({
    page,
  }) => {
    await mockMetricsAPIs(page, { reviewersStatus: 500 });
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#reviewers-section");
    await expect(
      page.locator("#reviewers-section [data-section-error]"),
    ).toContainText("not available");
    await expect(page.locator("#features-section")).toBeVisible();
  });

  test("Operations has no reviewers table", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard`, { waitUntil: "networkidle" });
    await expect(page.locator("#reviewers-section")).toHaveCount(0);
  });
});

// ─── Dashboard — adherence section (Quality tab) ─────────────────────────────

test.describe("Dashboard — adherence section (Quality tab)", () => {
  test("renders one rate and one step table per command", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#adherence-section");
    for (const command of ["dev-task", "review", "patch"]) {
      await expect(page.locator(`#adherence-${command}-rate`)).toHaveText(
        "7/10 (70%)",
      );
      const rows = page.locator(`#adherence-${command}-tbody tr`);
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText("8");
    }
    await expect(page.locator("#adherence-section")).not.toContainText(
      /reason/i,
    );
  });

  test("shows the not-judged count when above zero and nothing at zero", async ({
    page,
  }) => {
    const step = {
      stepNumber: "5",
      title: "Dispatch",
      proofKind: "dispatch",
      followed: 3,
      skipped: 0,
      unmeasured: 1,
    };
    await mockMetricsAPIs(page, {
      adherence: {
        from: null,
        to: null,
        accountId: null,
        commands: [
          {
            command: "dev-task",
            runs: 4,
            adherentRuns: 3,
            notJudgedRuns: 2,
            steps: [step],
          },
          {
            command: "review",
            runs: 4,
            adherentRuns: 3,
            notJudgedRuns: 0,
            steps: [step],
          },
          { command: "patch", runs: 4, adherentRuns: 3, steps: [step] },
        ],
      },
    });
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#adherence-section");
    await expect(page.locator("#adherence-dev-task-notjudged")).toHaveText(
      "2 runs not judged: run did not finish, or the reviewer list at the time is not known",
    );
    await expect(page.locator("#adherence-review-notjudged")).toBeHidden();
    await expect(page.locator("#adherence-patch-notjudged")).toBeHidden();
  });

  test("an admin error shows not available and other sections still render", async ({
    page,
  }) => {
    await mockMetricsAPIs(page, { adherenceStatus: 502 });
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#adherence-section");
    await expect(
      page.locator("#adherence-section [data-section-error]"),
    ).toContainText("not available");
    await expect(page.locator("#features-section")).toBeVisible();
    await expect(page.locator("#reviewers-section")).toBeVisible();
  });

  test("Operations has no adherence section", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard`, { waitUntil: "networkidle" });
    await expect(page.locator("#adherence-section")).toHaveCount(0);
  });
});

// ─── Dashboard — perfect-PR section (Quality tab) ────────────────────────────

test.describe("Dashboard — perfect-PR section (Quality tab)", () => {
  async function openQuality(page: Page) {
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#perfect-pr-section");
  }

  test("renders the headline, parts, counts, strict figure and trend", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await openQuality(page);

    await expect(page.locator("#perfect-pr-headline")).toHaveText("6/10 (60%)");
    const rows = page.locator("#perfect-pr-parts-tbody tr");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText("9/10 (90%)");
    await expect(rows.nth(2)).toContainText("7/10 (70%)");
    await expect(rows.nth(0).locator("td").nth(2)).toHaveText("2");
    await expect(page.locator("#perfect-pr-blank")).toHaveText("3");
    await expect(page.locator("#perfect-pr-closed")).toHaveText("2");
    await expect(page.locator("#perfect-pr-strict")).toHaveText("4/5 (80%)");
    await expect(page.locator("#perfect-pr-strict-note")).toContainText(
      "Not yet known",
    );
    await expect(page.locator("#perfect-pr-trend svg")).toBeVisible();
    await expect(page.locator("#perfect-pr-trend [data-series]")).toHaveCount(
      2,
    );
    await expect(page.locator("#perfect-pr-trend [data-release]")).toHaveCount(
      0,
    );
    await expect(page.locator("#perfect-pr-trend-tbody tr")).toHaveCount(3);
  });

  test("a release inside the range draws a marker", async ({ page }) => {
    await mockMetricsAPIs(page, {
      perfectPr: makePerfectPrResponse({
        trend: {
          weeks: [
            {
              week: "2026-11-02",
              perfect: 1,
              missed: 1,
              final: 2,
              blank: 0,
              closedWithoutMerge: 0,
            },
            {
              week: "2026-11-09",
              perfect: 2,
              missed: 0,
              final: 2,
              blank: 0,
              closedWithoutMerge: 0,
            },
          ],
          releases: [
            { version: "v1.2.0", firstSeenAt: "2026-11-05T00:00:00.000Z" },
          ],
        },
      }),
    });
    await openQuality(page);
    await expect(
      page.locator('#perfect-pr-trend [data-release="v1.2.0"]'),
    ).toHaveCount(1);
  });

  test("a failed route shows not available and the rest of the tab renders", async ({
    page,
  }) => {
    await mockMetricsAPIs(page, { perfectPrStatus: 500 });
    await openQuality(page);
    await expect(page.locator("#perfect-pr-section")).toHaveAttribute(
      "data-state",
      "error",
    );
    await expect(
      page.locator("#perfect-pr-section [data-section-error]"),
    ).toContainText("not available");
    await expect(page.locator("#features-section")).toBeVisible();
    await expect(page.locator("#pipeline-quality-section")).toBeVisible();
  });

  test("Operations has no perfect-PR section", async ({ page }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard`, { waitUntil: "networkidle" });
    await expect(page.locator("#perfect-pr-section")).toHaveCount(0);
  });
});

// ─── Dashboard — stage cards (Quality tab) ───────────────────────────────────

test.describe("Dashboard — stage cards (Quality tab)", () => {
  test("renders six cards; missing numbers read not available, others unaffected", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#stages-section");

    await expect(page.locator("[data-stage-card]")).toHaveCount(6);
    const value = (key: string) => page.locator(`[data-stage-value="${key}"]`);
    await expect(value("prd.specsRegistered")).toHaveText("3");
    await expect(value("planSession.cancelledOrBlocked")).toHaveText(
      "2/10 (20%)",
    );
    await expect(value("ship.mergedToDeployedHours")).toHaveText("4.0h");
    await expect(value("prd.plannedTasksLinkedToSpec")).toHaveText(
      "not available",
    );
    await expect(
      page.locator("#stages-section .info-icon").first(),
    ).toHaveAttribute("data-tooltip", /.+/);
  });

  test("a failed fetch shows not available and leaves the tab intact", async ({
    page,
  }) => {
    await mockMetricsAPIs(page, { stagesStatus: 500 });
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "networkidle",
    });
    await scrollToSection(page, "#stages-section");
    await expect(
      page.locator("#stages-section [data-section-error]"),
    ).toContainText("not available");
    await expect(page.locator("#features-section")).toBeVisible();
  });
});

// ─── Dashboard — blocked-work section (Quality tab) ──────────────────────────

test.describe("Dashboard — blocked-work section (Quality tab)", () => {
  test("draws both charts, reorders by time, expands codes and filters by kind", async ({
    page,
  }) => {
    await mockMetricsAPIs(page);
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`);
    await scrollToSection(page, "#blocked-work-section");

    await expect(page.locator("#blocked-work-named")).toHaveText(
      "8/10 (80%) named",
    );
    await expect(page.locator("#blocked-work-waiting")).toHaveText(
      "3 tasks are waiting on an earlier task.",
    );
    await expect(page.locator("#blocked-work-trend [data-series]")).toHaveCount(
      2,
    );
    const bars = page.locator("#blocked-work-bars [data-category]");
    await expect(bars).toHaveCount(2);
    await expect(bars.first()).toHaveAttribute("data-category", "ci");
    await expect(page.locator("#blocked-work-trend-tbody td")).toHaveText([
      "2026-11-02",
      "10",
      "2/10 (20%)",
    ]);
    await expect(page.locator("#blocked-work-bars-tbody td")).toHaveText([
      "ci",
      "8/10 (80%)",
      "1.0h/11.0h (9%)",
      "unnamed",
      "2/10 (20%)",
      "10.0h/11.0h (91%)",
    ]);
    await expect(page.locator("#blocked-work-sources-tbody td")).toHaveText([
      "Sent by the writer",
      "5/8 (63%)",
      "Parsed from the text",
      "1/8 (13%)",
      "Missing",
      "2/8 (25%)",
    ]);
    await expect(page.locator("#blocked-work-methods-tbody td")).toHaveText([
      "update",
      "2/2 (100%)",
    ]);
    await expect(page.locator("#blocked-work-sources-note")).toContainText(
      "2 blocks have no recorded source",
    );
    await page.getByRole("button", { name: "Time blocked" }).click();
    await expect(bars.first()).toHaveAttribute("data-category", "unnamed");

    const codeRow = page.locator("#blocked-work-categories-tbody .bw-code-row");
    await expect(codeRow).toBeHidden();
    await page.locator("#blocked-work-categories .bw-expand").first().click();
    await expect(codeRow).toContainText("main_red");

    // Raw reason text is shown as text, never parsed as markup.
    await expect(page.locator("#blocked-work-unnamed-tbody")).toContainText(
      "<img src=x> stalled",
    );
    await expect(page.locator("#blocked-work-unnamed-tbody img")).toHaveCount(
      0,
    );

    await page.getByRole("button", { name: "PR records", exact: true }).click();
    await expect(page.locator("#blocked-work-blocks")).toHaveText("0");
    await expect(page.locator("#blocked-work-empty")).toBeVisible();
    await expect(page.locator("#blocked-work-data")).toBeHidden();
    await expect(page.locator("#blocked-work-waiting-line")).toBeHidden();
  });

  test("a failed read shows not available and other sections still render", async ({
    page,
  }) => {
    await mockMetricsAPIs(page, { blocksStatus: 500 });
    await injectSessionCookie(page);
    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`);
    await scrollToSection(page, "#blocked-work-section");
    await expect(
      page.locator("#blocked-work-section [data-section-error]"),
    ).toContainText("Blocked work: not available.");
    await scrollToSection(page, "#perfect-pr-section");
    await expect(page.locator("#perfect-pr-headline")).toHaveText("6/10 (60%)");
  });
});
