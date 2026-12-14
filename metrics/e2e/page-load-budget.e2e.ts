/**
 * Metrics Dashboard — page-load budget E2E.
 *
 * Loads the real dashboard at 1D, 7D, 30D and 90D against the seeded
 * task-store stand-in (4,000 tasks / 11,000 PRs over 90 days, served over real
 * HTTP behind the real HttpTaskStoreClient — see test-server.ts "budget
 * server") and asserts two things per range:
 *
 *  1. Time: navigation start until the above-the-fold sections have rendered
 *     data stays within a ceiling (1D/7D 3s, 30D 5s, 90D 8s).
 *  2. Request count: the stand-in received exactly the list requests one task
 *     read plus one PR read need, i.e. ceil(rows / 1000) pages per resource
 *     (the projected-page size the client uses). A client reverted to
 *     full-record pages of 200 would issue ~5x the requests and fail this.
 *
 * Expected counts are derived, not hard-coded: the spec regenerates the same
 * deterministic data set (same seed, same pinned anchor) and counts the rows
 * the store's `updatedSince = window.from` pre-filter returns for each range.
 *
 * Each test boots its own server (fresh provider cache, fresh counters), so a
 * Playwright retry measures a cold load again rather than a cache hit. The
 * ports differ from dashboard.e2e.ts so the two files can run in parallel.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { sign } from "hono/jwt";
import {
  generateDataset,
  STANDIN_DEFAULT_SEED,
  STANDIN_MAX_LIMIT,
} from "../src/fixtures/task-store-standin.ts";
import { resolveQueryRange } from "../src/formatters.ts";
import { SystemClock } from "../src/lib/clock.ts";

// ─── Constants ────────────────────────────────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_PORT = 3471;
const BUDGET_PORT = 3472;
const LONG_PORT = 3473;
const QUALITY_PORT = LONG_PORT + 1;
const QUALITY_URL = `http://localhost:${QUALITY_PORT}`;
const BUDGET_URL = `http://localhost:${BUDGET_PORT}`;
const SESSION_SECRET = "e2e-test-session-secret-32b";

type Preset = "today" | "7d" | "30d" | "90d";

/** Dashboard button label, preset and load-time ceiling (ms) per range. */
const RANGES: ReadonlyArray<{
  label: string;
  preset: Preset;
  budgetMs: number;
}> = [
  { label: "1D", preset: "today", budgetMs: 3_000 },
  { label: "7D", preset: "7d", budgetMs: 3_000 },
  { label: "30D", preset: "30d", budgetMs: 5_000 },
  { label: "90D", preset: "90d", budgetMs: 8_000 },
];

// ─── Server lifecycle ─────────────────────────────────────────────────────────

let serverProcess: ChildProcess | null = null;
/** The ISO "now" the booted stand-in's data set is anchored to. */
let anchor = "";

async function startServer(): Promise<void> {
  anchor = new Date().toISOString();
  const proc = spawn("bun", ["run", resolve(__dirname, "test-server.ts")], {
    env: {
      ...process.env,
      METRICS_E2E_PORT: String(APP_PORT),
      METRICS_E2E_BUDGET_PORT: String(BUDGET_PORT),
      METRICS_E2E_LONG_PORT: String(LONG_PORT),
      METRICS_E2E_QUALITY_PORT: String(QUALITY_PORT),
      METRICS_E2E_BUDGET_ANCHOR: anchor,
      SHIPWRIGHT_SESSION_SECRET: SESSION_SECRET,
    },
    stdio: "pipe",
    cwd: resolve(__dirname, "../.."),
  });
  serverProcess = proc;

  await new Promise<void>((ready, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Test server did not start within 15s")),
      15_000,
    );
    let out = "";
    proc.stdout?.on("data", (data: Buffer) => {
      out += data.toString();
      // The last server the script starts; all four are listening by then.
      if (out.includes("Quality-tab server running on")) {
        clearTimeout(timeout);
        ready();
      }
    });
    proc.stderr?.on("data", (data: Buffer) => {
      console.error("[page-load-budget server stderr]", data.toString());
    });
    proc.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

function stopServer(): void {
  serverProcess?.kill("SIGTERM");
  serverProcess = null;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function injectSessionCookie(page: Page): Promise<void> {
  const token = await sign(
    {
      userId: "e2e-user-id",
      email: "e2e@example.com",
      name: "E2E User",
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    SESSION_SECRET,
    "HS256",
  );
  await page
    .context()
    .addCookies([
      { name: "admin_session", value: token, domain: "localhost", path: "/" },
    ]);
}

/**
 * Keeps the measurement hermetic and scoped to the core load:
 *  - Chart.js comes from a CDN as a render-blocking script; it is stubbed (as
 *    dashboard.e2e.ts does) so network latency to a third party is not part of
 *    the budget. Chart drawing is therefore not measured; data rendering is.
 *  - Pipeline Quality, the feature table and the trends chart live on the
 *    Quality tab, so Operations never renders them or requests /metrics/features;
 *    the expected request counts are unchanged by the move.
 *  - Only /metrics/summary, /metrics/trends and /metrics/merged-prs are let
 *    through. Other staged sections (system crons, coverage, readiness, ...)
 *    sit at or just below the fold, load on the one-viewport lookahead, read
 *    endpoints the stand-in does not serve, and (system crons) issue their own
 *    separate account-scope PR read. They are outside this budget, and letting
 *    them through would add requests unrelated to "one task read + one PR read".
 */
async function isolateCoreLoad(page: Page): Promise<void> {
  await page.route("**/chart.js**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: "window.Chart = class Chart { constructor(ctx, config) { this.config = config; } destroy() {} update() {} }; Chart.defaults = {};",
    }),
  );
  await page.route("**/metrics/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    return /\/metrics\/(summary|trends|merged-prs)$/.test(path)
      ? route.continue()
      : route.abort();
  });
}

/**
 * The dashboard starts on the button marked `.active` when DOMContentLoaded
 * fires (app.js reads it then). Registered before the page's own scripts, this
 * init script moves the marker to `label` first, so the page's very first load
 * is already at the requested range and the measurement is a true cold
 * navigation (not "load 1D, then click").
 */
async function startOnRange(page: Page, label: string): Promise<void> {
  await page.addInitScript((wanted) => {
    document.addEventListener("DOMContentLoaded", () => {
      for (const b of document.querySelectorAll<HTMLElement>(".date-btn")) {
        b.classList.toggle("active", b.textContent?.trim() === wanted);
      }
    });
  }, label);
}

/**
 * Rows the stand-in returns for `GET /<resource>?updatedSince=<window.from>`,
 * as pages of STANDIN_MAX_LIMIT. The stand-in sets `nextCursor` only when more
 * rows remain beyond the page, so n rows cost ceil(n / limit) requests, with a
 * minimum of one (an empty result is still a request).
 */
function expectedPages(
  rows: ReadonlyArray<{ updatedAt: string }>,
  from: string,
): number {
  const n = rows.filter((r) => r.updatedAt >= from).length;
  return Math.max(1, Math.ceil(n / STANDIN_MAX_LIMIT));
}

function expectedCounts(
  data: ReturnType<typeof generateDataset>,
  preset: Preset,
): { tasks: number; prs: number } {
  const { from } = resolveQueryRange(preset, SystemClock());
  const windowPrs = expectedPages(data.prs, from);
  // Operations summary fields add two PR reads on top of the windowed one:
  // the raw updatedSince read shared with the system-crons table (same window
  // start) and the last-7-days read, which reuses the window read when the
  // range is itself 7d.
  const weekPrs =
    preset === "7d"
      ? 0
      : expectedPages(data.prs, resolveQueryRange("7d", SystemClock()).from);
  return {
    tasks: expectedPages(data.tasks, from),
    prs: windowPrs * 2 + weekPrs,
  };
}

/**
 * In-page readiness probe, run on every animation frame. Truthy (the elapsed
 * ms since navigation start, from `performance.now()`) once the dashboard's
 * above-the-fold content has rendered data:
 *  - the four KPI cards no longer show their skeleton placeholders (the
 *    summary + trends read finished and rendered), and
 *  - the Merged PRs by repo section, the one staged section inside the first
 *    viewport that is fed by the task-store list reads, is `data-state=loaded`.
 * The coverage / readiness / system-crons sections can sit at the fold edge
 * too, but they read endpoints the stand-in does not serve (it serves only
 * GET /tasks and GET /prs), so they are not part of this budget.
 */
function aboveFoldReady(): number | false {
  const kpis = [
    "kpi-shipwright-prs",
    "kpi-tasks",
    "kpi-cron-created",
    "kpi-share",
    // Speed and waiting row. Rendered from the same /metrics/summary response
    // as the tiles above, so it adds no request and no time ceiling change:
    // the 1D/7D 3s, 30D 5s and 90D 8s budgets and the request counts stay as
    // they were. It is only added to the probe so a row that never leaves its
    // skeleton fails the budget test.
    "kpi-cycle-time",
    "kpi-merge-to-deployed",
    "kpi-waiting",
  ];
  for (const id of kpis) {
    const el = document.getElementById(id);
    if (!el || el.querySelector(".skeleton")) return false;
  }
  const merged = document.getElementById("merged-prs-section");
  if (merged?.dataset.state !== "loaded") return false;
  return performance.now();
}

// ─── Tests ────────────────────────────────────────────────────────────────────

test.describe("Dashboard — page-load budget (stand-in, 4k tasks / 11k PRs)", () => {
  test.afterEach(() => stopServer());

  for (const { label, preset, budgetMs } of RANGES) {
    test(`${label} loads within ${budgetMs} ms with the projected-page request count`, async ({
      page,
    }) => {
      await startServer();
      const data = generateDataset(STANDIN_DEFAULT_SEED, anchor);

      await injectSessionCookie(page);
      await isolateCoreLoad(page);
      await startOnRange(page, label);

      const reset = await fetch(`${BUDGET_URL}/__standin/reset`, {
        method: "POST",
      });
      expect(reset.ok).toBe(true);

      // The expected count depends on the window start, which moves with the
      // wall clock; bracket the load so a row crossing the boundary mid-test
      // cannot flip the result (both ends must agree for an exact match).
      const before = expectedCounts(data, preset);
      await page.goto(`${BUDGET_URL}/dashboard`, { waitUntil: "commit" });
      const handle = await page.waitForFunction(aboveFoldReady, undefined, {
        polling: "raf",
        timeout: 20_000,
      });
      const elapsedMs = Math.round((await handle.jsonValue()) as number);
      // Lookahead sections (one viewport below the fold) load now too; let
      // every request settle before reading the counter.
      await page.waitForLoadState("networkidle");
      const after = expectedCounts(data, preset);

      const counts = (await (
        await fetch(`${BUDGET_URL}/__standin/requests`)
      ).json()) as { tasks: number; prs: number; total: number };

      console.log(
        `[page-load-budget] ${label}: ${elapsedMs} ms (budget ${budgetMs} ms); ` +
          `stand-in list requests: tasks=${counts.tasks} prs=${counts.prs} ` +
          `(expected tasks=${before.tasks} prs=${before.prs})`,
      );

      expect(before).toEqual(after);
      expect(counts.tasks).toBe(before.tasks);
      expect(counts.prs).toBe(before.prs);
      expect(counts.total).toBe(before.tasks + before.prs);
      expect(elapsedMs).toBeLessThanOrEqual(budgetMs);
    });
  }
});

// ─── Quality tab ──────────────────────────────────────────────────────────────

/** Time from navigation start until the first Quality section has data (ms). */
const QUALITY_BUDGET_MS = 3_000;

/**
 * Probe, run on every animation frame: truthy (ms since navigation start) once
 * the Perfect PR section, the first section below the "Quality" heading and the
 * only one inside the first viewport, has rendered data.
 */
function qualityAboveFoldReady(): number | false {
  const section = document.getElementById("perfect-pr-section");
  return section?.dataset.state === "loaded" ? performance.now() : false;
}

test.describe("Quality tab — page-load budget (switch on)", () => {
  test.afterEach(() => stopServer());

  test(`loads the above-the-fold content with one request within ${QUALITY_BUDGET_MS} ms`, async ({
    page,
  }) => {
    await startServer();
    await injectSessionCookie(page);
    await page.route("**/chart.js**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: "window.Chart = class Chart { constructor(ctx, config) { this.config = config; } destroy() {} update() {} }; Chart.defaults = {};",
      }),
    );

    const metricsRequests: string[] = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (path.includes("/metrics/")) metricsRequests.push(path);
    });

    await page.goto(`${QUALITY_URL}/dashboard?tab=quality`, {
      waitUntil: "commit",
    });
    // Count the requests issued by the time the above-the-fold section has
    // rendered: it must have needed exactly one.
    const handle = await page.waitForFunction(
      qualityAboveFoldReady,
      undefined,
      {
        polling: "raf",
        timeout: 20_000,
      },
    );
    const elapsedMs = Math.round((await handle.jsonValue()) as number);
    const needed = metricsRequests.filter((p) =>
      p.endsWith("/metrics/quality/perfect-pr"),
    );

    console.log(
      `[page-load-budget] quality: ${elapsedMs} ms (budget ${QUALITY_BUDGET_MS} ms); ` +
        `above-the-fold requests=${needed.length}`,
    );

    // The first viewport is fed by the perfect-PR read alone, issued once.
    expect(needed).toHaveLength(1);
    expect(elapsedMs).toBeLessThanOrEqual(QUALITY_BUDGET_MS);

    // First paint issues no summary or trends request: they are made only
    // when Pipeline Quality / Trends come into view.
    const summaryTrends = (p: string) => /\/metrics\/(summary|trends)$/.test(p);
    expect(metricsRequests.filter(summaryTrends)).toEqual([]);

    // Scrolling each section into view requests its read, once.
    await page.locator("#pipeline-quality-section").scrollIntoViewIfNeeded();
    await page.locator("#trends-section").scrollIntoViewIfNeeded();
    await page.waitForLoadState("networkidle");
    expect(
      metricsRequests.filter((p) => p.endsWith("/metrics/summary")),
    ).toHaveLength(1);
    expect(
      metricsRequests.filter((p) => p.endsWith("/metrics/trends")),
    ).toHaveLength(1);
  });
});
