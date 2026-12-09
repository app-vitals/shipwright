/**
 * metrics/src/dashboard/dashboard-page.ts
 * Server-rendered HTML for the Shipwright metrics dashboard.
 * Uses the shared Vitals OS toolbar and light theme.
 */

import {
  baseStyles,
  renderShipwrightToolbar,
  type ToolbarAudience,
} from "@app-vitals/agent-lib/web/toolbar.ts";
import {
  renderAccountSelector,
  renderResolvedAccountMarker,
} from "../../../admin/src/coding/account-selector-ui.ts";

export interface DashboardPageOptions {
  userName: string;
  isOwner?: boolean;
  /** Path prefix the app is mounted at (e.g. "/sw"). Empty string or undefined = root. */
  basePath?: string;
  /**
   * Base URL of the admin service (e.g. "http://localhost:3001"), used to make the
   * toolbar's Agents/Tasks/PRs links absolute when the admin console runs on a
   * different origin than the metrics dashboard (local `task stack`). Empty string
   * or undefined = same-origin relative links (the default for single-host ingress).
   */
  adminBaseUrl?: string;
  /**
   * Read-only public variant. When true, the dashboard hides the token-usage
   * section (KPI cards + by-agent table + trends) and any auth-gated admin
   * controls. All pipeline metric panels remain visible. Default false.
   */
  readOnly?: boolean;
  /**
   * Who is viewing the toolbar (admin/owner → "admin", other signed-in →
   * "member", unauthenticated → "public"). Defaults to "public" when
   * `readOnly`, otherwise "member".
   */
  audience?: ToolbarAudience;
  /**
   * Accounts a platform admin may pick between. Supplying a list renders the
   * shared navbar account selector (a toolbar slot); omit it (pinned owners,
   * members, public) and no selector is rendered. Ignored when `readOnly`.
   */
  accounts?: ReadonlyArray<{ id: string; name: string }>;
  /**
   * The account the server resolved for this page view (explicit param, else
   * the selector cookie); null = all accounts. Only meaningful with `accounts`.
   */
  resolvedAccount?: string | null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Attributes for a section staged by app.js's section registry: it loads the
 * first time it nears the viewport, and holds `minHeight` px (its approximate
 * final height) until then so nothing below it shifts when it fills in.
 */
function stagedAttrs(key: string, minHeight: number): string {
  return `data-section="${key}" data-state="idle" aria-busy="false" style="--section-min-height:${minHeight}px"`;
}

/**
 * Placeholder + inline error markup shown inside a staged section. The retry
 * control is a native button, so it is keyboard reachable and operable.
 */
function stagedStatus(label: string): string {
  return `<div class="section-placeholder" data-section-placeholder aria-hidden="true">Loading ${label}\u2026</div>
        <div class="section-error" data-section-error role="alert" hidden>
          <span>Couldn't load ${label}.</span>
          <button type="button" class="section-retry" data-section-retry>Retry</button>
        </div>`;
}

function infoIcon(tip: string): string {
  return `<span class="info-icon" data-tooltip="${tip}" tabindex="0" aria-label="${tip}">i</span>`;
}

/**
 * Runs in <head> before the stylesheet paints, so a dark-theme visitor never
 * sees a light flash. Saved choice wins; otherwise follow the system setting.
 * Storage or matchMedia being unavailable falls back to light.
 */
export const THEME_STORAGE_KEY = "shipwright-theme";
const THEME_BOOT_SCRIPT = `(function(){var t="light";try{var s=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});if(s==="dark"||s==="light"){t=s}else if(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches){t="dark"}}catch(e){}document.documentElement.setAttribute("data-theme",t)})();`;

export function renderDashboardPage(opts: DashboardPageOptions): string {
  const base = opts.basePath ?? "";
  const readOnly = opts.readOnly ?? false;
  const audience: ToolbarAudience =
    opts.audience ?? (readOnly ? "public" : "member");
  // Navbar account selector (trusted slot HTML) for platform admins only. The
  // hidden `#dashboard-account` span tells app.js which account the server
  // resolved ("all" = every account); the shared marker lets the selector show it.
  const accountSlot =
    !readOnly && opts.accounts
      ? `${renderAccountSelector({ accounts: [...opts.accounts] })}${renderResolvedAccountMarker(opts.resolvedAccount ?? null)}<span hidden id="dashboard-account" data-account="${escapeHtml(opts.resolvedAccount ?? "all")}"></span>`
      : undefined;

  // Token usage is owner-only telemetry — omitted entirely in the read-only
  // public variant. Pipeline panels above/below are unaffected.
  const tokenSection = readOnly
    ? ""
    : `      <!-- Token Usage -->
      <section id="token-section" class="section" aria-label="Token usage" ${stagedAttrs("tokens", 520)}>
        <div class="section-header">
          <h2 class="section-title">Token Usage</h2>
        </div>
        ${stagedStatus("token usage")}
        <div class="token-kpi-row">
          <div class="kpi-card" data-metric="token-input">
            <div class="kpi-label">Input Tokens</div>
            <div class="kpi-value" id="token-input"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">total input tokens</div>
          </div>
          <div class="kpi-card" data-metric="token-output">
            <div class="kpi-label">Output Tokens</div>
            <div class="kpi-value" id="token-output"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">total output tokens</div>
          </div>
          <div class="kpi-card" data-metric="token-cache">
            <div class="kpi-label">Cache Tokens</div>
            <div class="kpi-value" id="token-cache"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">cache read + creation</div>
          </div>
          <div class="kpi-card" data-metric="token-cost">
            <div class="kpi-label">Total Cost</div>
            <div class="kpi-value" id="token-cost"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">total cost (USD)</div>
          </div>
        </div>
        <div class="quality-panel">
          <h3 class="panel-title">By Agent</h3>
          <table class="token-table" id="token-agent-table">
            <thead>
              <tr><th>Agent</th><th>Cron</th><th>DM/Mention</th><th>Total</th><th>Cost ($)</th></tr>
            </thead>
            <tbody id="token-agent-tbody"></tbody>
          </table>
          <p id="token-agent-empty" class="empty-state" style="display:none">No data</p>
        </div>
        <div class="token-trends-section">
          <div class="token-trends-toggles" role="group" aria-label="Token series">
            <button class="token-series-btn active" data-token-series="input" type="button">Input</button>
            <button class="token-series-btn" data-token-series="output" type="button">Output</button>
            <button class="token-series-btn" data-token-series="total" type="button">Total</button>
            <button class="token-series-btn" data-token-series="all" type="button">All</button>
          </div>
          <div class="chart-container token-trends-chart-container">
            <canvas id="token-trends-chart" aria-label="Token usage trends chart"></canvas>
          </div>
        </div>
      </section>`;

  // Coverage by repo reads the authenticated-only /metrics/coverage endpoint
  // (there is no public variant), so the section is omitted when readOnly.
  const coverageSection = readOnly
    ? ""
    : `      <!-- Coverage by repo -->
      <section class="section" id="coverage-section" aria-label="Coverage by repo" ${stagedAttrs("coverage", 480)}>
        <div class="section-header">
          <h2 class="section-title">Coverage by repo</h2>
        </div>
        ${stagedStatus("coverage")}
        <div id="coverage-content">
          <div class="coverage-table-wrapper">
            <table class="token-table" id="coverage-repo-table">
              <thead>
                <tr>
                  <th>Repo</th>
                  <th>Lines %</th>
                  <th>Change${infoIcon("Line-coverage change versus the repo's previous snapshot, in percentage points")}</th>
                  <th>Last measured${infoIcon("Rows measured more than 14 days ago are marked stale")}</th>
                </tr>
              </thead>
              <tbody id="coverage-tbody"></tbody>
            </table>
          </div>
          <div class="merged-prs-repo-picker" id="coverage-repo-picker" style="display:none">
            <label for="coverage-repo-select">Repo</label>
            <select id="coverage-repo-select"></select>
          </div>
          <div class="chart-container">
            <canvas id="coverage-trend-chart" aria-label="Line coverage trend by repo, one point per snapshot"></canvas>
          </div>
          <p id="coverage-trend-empty" class="empty-state" style="display:none">No coverage snapshots in the selected date range. Pick a wider range to see the trend.</p>
        </div>
        <p id="coverage-empty" class="empty-state" style="display:none">No coverage snapshots yet. A repo starts reporting when its CI posts a coverage report to the task store (POST /coverage-snapshots with repo, commitSha, and line/branch/function counts); it then appears here with its next snapshot.</p>
      </section>`;

  // Readiness by repo reads the authenticated-only /metrics/readiness endpoint
  // (there is no public variant), so the section is omitted when readOnly.
  const readinessSection = readOnly
    ? ""
    : `      <!-- Readiness by repo -->
      <section class="section" id="readiness-section" aria-label="Readiness by repo" ${stagedAttrs("readiness", 480)}>
        <div class="section-header">
          <h2 class="section-title">Readiness by repo</h2>
        </div>
        ${stagedStatus("readiness")}
        <div id="readiness-content">
          <p class="readiness-headline"><span id="readiness-headline" class="stat-value">--</span> <span id="readiness-count" class="readiness-count"></span></p>
          <div class="chart-container">
            <canvas id="readiness-trend-chart" aria-label="Share of repos at Level 3 or above, weekly over the last 12 weeks"></canvas>
          </div>
          <div class="readiness-table-wrapper">
            <table class="token-table" id="readiness-repo-table">
              <thead>
                <tr>
                  <th>Repo</th>
                  <th>Level${infoIcon("Highest agent-readiness level the repo passes; rows not scored in the last 7 days are marked stale")}</th>
                  <th>Failing checks${infoIcon("Lowest level first, each with the system cron that owns the fix")}</th>
                </tr>
              </thead>
              <tbody id="readiness-tbody"></tbody>
            </table>
          </div>
        </div>
        <p id="readiness-empty" class="empty-state" style="display:none">No readiness snapshots yet. A repo starts reporting once the agent-readiness cron has scored it; it then appears here with its level and failing checks.</p>
      </section>`;

  // System-cron work reads the authenticated-only /metrics/system-crons
  // endpoint (SCM-8.4), so the tile is omitted when readOnly.
  const systemCronsSection = readOnly
    ? ""
    : `      <!-- System crons -->
      <section class="section" id="system-crons-section" aria-label="System crons" ${stagedAttrs("systemCrons", 360)}>
        <div class="section-header">
          <h2 class="section-title">System crons</h2>
          <span class="section-badge" id="system-crons-meta"></span>
        </div>
        ${stagedStatus("system crons")}
        <div id="system-crons-content">
          <table class="token-table" id="system-crons-table">
            <thead>
              <tr>
                <th>Cron</th>
                <th>Shipped${infoIcon("Tasks the cron created that reached a merged PR (or merged/deployed/released status) in this range")}</th>
                <th>Stuck${infoIcon("Blocked, or PR open for 24h or more")}</th>
                <th>Failed${infoIcon("Cancelled tasks")}</th>
                <th>Follow-ons${infoIcon("Cron-origin tasks not created by the cron itself: created / shipped")}</th>
                <th>Other${infoIcon("No-op (done without a PR), in flight (PR open under 24h), pending")}</th>
              </tr>
            </thead>
            <tbody id="system-crons-tbody"></tbody>
          </table>
        </div>
        <p id="system-crons-empty" class="empty-state" style="display:none">No system crons are registered for this account.</p>
      </section>`;

  // Cost Efficiency is public-only telemetry — rendered only in the read-only
  // public variant. The authenticated dashboard omits it entirely.
  const costEfficiencySection = readOnly
    ? `      <!-- Cost Efficiency -->
      <section class="section" id="cost-efficiency-section" aria-label="Cost efficiency" ${stagedAttrs("costEfficiency", 400)}>
        <div class="section-header">
          <h2 class="section-title">Cost Efficiency</h2>
        </div>
        ${stagedStatus("cost efficiency")}
        <div id="ce-content">
          <div class="model-mix-bar" id="ce-model-bar" aria-label="Model mix by cost share">
            <div class="model-bar-segment model-bar-haiku" id="ce-bar-haiku" style="flex-basis:0%"></div>
            <div class="model-bar-segment model-bar-sonnet" id="ce-bar-sonnet" style="flex-basis:100%"></div>
            <div class="model-bar-segment model-bar-opus" id="ce-bar-opus" style="flex-basis:0%"></div>
          </div>
          <div class="model-mix-legend" id="ce-legend">
            <span class="legend-item haiku"><span class="legend-swatch model-bar-haiku"></span><span id="ce-legend-haiku">Haiku --</span></span>
            <span class="legend-item sonnet"><span class="legend-swatch model-bar-sonnet"></span><span id="ce-legend-sonnet">Sonnet --</span></span>
            <span class="legend-item opus"><span class="legend-swatch model-bar-opus"></span><span id="ce-legend-opus">Opus --</span></span>
          </div>
          <div class="ce-kpi-row">
            <div class="kpi-card">
              <div class="kpi-label">Routed Cost</div>
              <div class="kpi-value" id="ce-routed"><span class="skeleton">&nbsp;</span></div>
              <div class="kpi-meta">actual spend</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-label">All-Opus Cost</div>
              <div class="kpi-value" id="ce-opus"><span class="skeleton">&nbsp;</span></div>
              <div class="kpi-meta">hypothetical all-opus</div>
            </div>
          </div>
          <div class="ce-savings-highlight" id="ce-savings-line">
            <span id="ce-savings-text"><span class="skeleton">&nbsp;</span></span>
          </div>
          <p class="ce-empty" id="ce-empty" style="display:none">No cost data for this period</p>
          <p class="ce-limited" id="ce-limited" style="display:none">Limited sample — savings % only</p>
          <p class="ce-caveat">all-Opus assumes identical token counts re-priced at Opus rates</p>
        </div>
      </section>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>Metrics — Vitals OS</title>
  <script>${THEME_BOOT_SCRIPT}</script>
  <style>${baseStyles()}</style>
  <link rel="stylesheet" href="${base}/dashboard/styles.css" />
</head>
<body>
  ${renderShipwrightToolbar({ userName: opts.userName, activePath: `${base}/dashboard`, slotHtml: accountSlot, logoutAction: "/admin/logout", metricsUrl: `${base}/dashboard`, adminBaseUrl: opts.adminBaseUrl, audience, tasksUrl: `${base}/tasks` })}
  <div class="app">

    <!-- Page Controls -->
    <div class="page-controls">
      <div class="date-range-picker" role="group" aria-label="Date range">
        <button class="date-btn active" data-range="today" type="button">1D</button>
        <button class="date-btn" data-range="7d" type="button">7D</button>
        <button class="date-btn" data-range="30d" type="button">30D</button>
        <button class="date-btn" data-range="90d" type="button">90D</button>
      </div>
      <div class="page-meta">
        <button id="theme-toggle" class="theme-toggle" type="button" aria-pressed="false">Dark mode</button>
        <span id="freshness-indicator" class="freshness" aria-live="polite"></span>
        <span id="refresh-countdown" class="countdown" aria-live="polite"></span>
      </div>
    </div>

    <!-- Main -->
    <main class="main">

      <!-- KPI Cards -->
      <section class="section" aria-label="Key performance indicators">
        <div class="section-header">
          <h2 class="section-title">Overview</h2>
          <span class="section-badge" id="task-count-badge">0 tasks</span>
        </div>
        <div class="kpi-grid">
          <div class="kpi-card" data-metric="tasks-completed">
            <div class="kpi-label">Tasks Completed${infoIcon("Total tasks shipped as merged PRs in the selected period")}</div>
            <div class="kpi-value" id="kpi-tasks"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">shipwright_task_completed events</div>
          </div>
          <div class="kpi-card" data-metric="ci-first-pass">
            <div class="kpi-label">CI First-Pass Rate${infoIcon("% of CI gate runs that passed without any fix attempts")}</div>
            <div class="kpi-value" id="kpi-ci-rate"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">passed_first_try / total gates</div>
          </div>
          <div class="kpi-card" data-metric="shipwright-prs-merged">
            <div class="kpi-label">Shipwright PRs Merged${infoIcon("PRs authored by Shipwright that were merged in the selected period")}</div>
            <div class="kpi-value" id="kpi-shipwright-prs"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">origin=shipwright, state=merged</div>
          </div>
          <div class="kpi-card" data-metric="review-ship-it">
            <div class="kpi-label">Review SHIP IT Rate${infoIcon("% of code reviews that received an immediate ship-it verdict")}</div>
            <div class="kpi-value" id="kpi-review-rate"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">SHIP IT / total reviews</div>
          </div>
        </div>
      </section>

      <!-- Merged PRs by repo -->
      <section id="merged-prs-section" class="section" aria-label="Merged PRs by repo" ${stagedAttrs("mergedPrs", 420)}>
        <div class="section-header">
          <h2 class="section-title">Merged PRs by repo</h2>
        </div>
        ${stagedStatus("merged PRs")}
        <div id="merged-prs-content">
          <div class="merged-prs-repo-picker" id="merged-prs-repo-picker" style="display:none">
            <label for="merged-prs-repo-select">Repo</label>
            <select id="merged-prs-repo-select"></select>
          </div>
          <div class="merged-prs-charts">
            <div class="chart-container">
              <canvas id="merged-prs-bar-chart" aria-label="Merged PRs by repo and origin"></canvas>
            </div>
            <div class="chart-container">
              <canvas id="merged-prs-trend-chart" aria-label="Merged PRs trend by origin over time"></canvas>
            </div>
          </div>
        </div>
        <p id="merged-prs-empty" class="empty-state" style="display:none">No merged PRs in this range</p>
      </section>

${coverageSection}

${readinessSection}

${systemCronsSection}

      <!-- Pipeline Quality -->
      <section class="section" id="pipeline-quality-section" aria-label="Pipeline quality">
        <div class="section-header">
          <h2 class="section-title">Pipeline Quality</h2>
        </div>
        <div class="quality-grid">

          <!-- CI Gates -->
          <div class="quality-panel">
            <h3 class="panel-title">CI Gates</h3>
            <div class="stat-row" data-metric="ci-gates">
              <span class="stat-label">Total gates${infoIcon("Total CI runs triggered by PRs in the period")}</span>
              <span class="stat-value" id="ci-total">--</span>
            </div>
            <div class="stat-row" data-metric="ci-first-pass-count">
              <span class="stat-label">First-pass${infoIcon("CI runs that passed without any fix commits")}</span>
              <span class="stat-value" id="ci-first">--</span>
            </div>
            <div class="stat-row" data-metric="avg-fix-attempts">
              <span class="stat-label">Avg fix attempts${infoIcon("Mean number of fix commits needed before CI passed")}</span>
              <span class="stat-value" id="ci-fix-avg">--</span>
            </div>
          </div>

          <!-- Simplify -->
          <div class="quality-panel">
            <h3 class="panel-title">Simplify Fixes</h3>
            <div class="stat-row" data-metric="simplify-total">
              <span class="stat-label">Total fixes${infoIcon("Code simplifications applied automatically after implementation")}</span>
              <span class="stat-value" id="simplify-total">--</span>
            </div>
            <div class="simplify-breakdown" id="simplify-breakdown">
              <div class="bar-item" data-metric="simplify-dry"><span class="bar-label">DRY${infoIcon("Duplicated code extractions applied")}</span><div class="bar-track"><div class="bar-fill" id="bar-dry"></div></div><span class="bar-val" id="val-dry">--</span></div>
              <div class="bar-item" data-metric="simplify-dead"><span class="bar-label">Dead code${infoIcon("Unused imports, variables, or functions removed")}</span><div class="bar-track"><div class="bar-fill" id="bar-dead"></div></div><span class="bar-val" id="val-dead">--</span></div>
              <div class="bar-item" data-metric="simplify-naming"><span class="bar-label">Naming${infoIcon("Variable and function name improvements applied")}</span><div class="bar-track"><div class="bar-fill" id="bar-naming"></div></div><span class="bar-val" id="val-naming">--</span></div>
              <div class="bar-item" data-metric="simplify-complexity"><span class="bar-label">Complexity${infoIcon("Over-engineered patterns simplified")}</span><div class="bar-track"><div class="bar-fill" id="bar-complexity"></div></div><span class="bar-val" id="val-complexity">--</span></div>
              <div class="bar-item" data-metric="simplify-consistency"><span class="bar-label">Consistency${infoIcon("Style or pattern inconsistencies corrected")}</span><div class="bar-track"><div class="bar-fill" id="bar-consistency"></div></div><span class="bar-val" id="val-consistency">--</span></div>
            </div>
          </div>

          <!-- Reviews -->
          <div class="quality-panel">
            <h3 class="panel-title">Reviews</h3>
            <div class="stat-row" data-metric="reviews-total">
              <span class="stat-label">Total reviews${infoIcon("Code reviews run by the shipwright review agent")}</span>
              <span class="stat-value" id="review-total">--</span>
            </div>
            <div class="stat-row" data-metric="reviews-ship-it">
              <span class="stat-label">SHIP IT${infoIcon("Reviews where no blocking issues were found")}</span>
              <span class="stat-value good" id="review-ship-it">--</span>
            </div>
            <div class="stat-row" data-metric="review-iterations">
              <span class="stat-label">Review Iterations${infoIcon("Avg review + patch cycles per PR — an iteration-count proxy, not a findings count")}</span>
              <span class="stat-value" id="review-iterations">--</span>
            </div>
          </div>

          <!-- Coverage -->
          <div class="quality-panel">
            <h3 class="panel-title">Coverage</h3>
            <div class="stat-row">
              <span class="stat-label">Reports${infoIcon("Tasks with a measured coverage delta")}</span>
              <span class="stat-value" id="coverage-reports">--</span>
            </div>
            <div class="stat-row">
              <span class="stat-label">Avg delta${infoIcon("Mean change in line coverage % across all reports")}</span>
              <span class="stat-value" id="coverage-delta">--</span>
            </div>
          </div>

          <!-- PR Commits -->
          <div class="quality-panel">
            <h3 class="panel-title">PR Commits</h3>
            <div class="stat-row" data-metric="pr-commits-total">
              <span class="stat-label">Avg per PR${infoIcon("Fleet-wide weighted-average commits per Shipwright PR")}</span>
              <span class="stat-value" id="pr-commits-total">--</span>
            </div>
            <div class="pr-commits-breakdown" id="pr-commits-breakdown">
              <div class="bar-item" data-metric="pr-commits-docs-refresh"><span class="bar-label">Docs refresh${infoIcon("Avg commits for documentation updates")}</span><div class="bar-track"><div class="bar-fill" id="bar-pr-commits-docs-refresh"></div></div><span class="bar-val" id="val-pr-commits-docs-refresh">--</span></div>
              <div class="bar-item" data-metric="pr-commits-review-patch"><span class="bar-label">Review patch${infoIcon("Avg commits for review feedback changes")}</span><div class="bar-track"><div class="bar-fill" id="bar-pr-commits-review-patch"></div></div><span class="bar-val" id="val-pr-commits-review-patch">--</span></div>
              <div class="bar-item" data-metric="pr-commits-ci-fix"><span class="bar-label">CI fix${infoIcon("Avg commits for CI gate fixes")}</span><div class="bar-track"><div class="bar-fill" id="bar-pr-commits-ci-fix"></div></div><span class="bar-val" id="val-pr-commits-ci-fix">--</span></div>
              <div class="bar-item" data-metric="pr-commits-implementation"><span class="bar-label">Implementation${infoIcon("Avg commits for implementation work")}</span><div class="bar-track"><div class="bar-fill" id="bar-pr-commits-implementation"></div></div><span class="bar-val" id="val-pr-commits-implementation">--</span></div>
            </div>
          </div>

        </div>
      </section>

${tokenSection}

${costEfficiencySection}

      <!-- Feature Breakdown -->
      <section id="features-section" class="section features-section" aria-label="Feature breakdown" ${stagedAttrs("features", 360)}>
        <div class="section-header">
          <h2 class="section-title">Feature Breakdown</h2>
        </div>
        ${stagedStatus("feature breakdown")}
        <div class="features-table-wrapper">
          <table class="features-table">
            <thead>
              <tr>
                <th>Feature${infoIcon("Planning session or feature group name")}</th>
                <th>Tasks${infoIcon("Number of tasks shipped in this feature")}</th>
                <th>Avg Hrs${infoIcon("Mean actual hours per task")}</th>
                <th>CI Pass${infoIcon("CI first-pass rate for this feature's tasks")}</th>
                <th>Review${infoIcon("SHIP IT rate for this feature's tasks")}</th>
              </tr>
            </thead>
            <tbody id="features-tbody"></tbody>
          </table>
        </div>
        <p id="features-empty" class="empty-state" style="display:none">No feature data for this period</p>
      </section>

      <!-- Efficiency -->
      <section class="section" aria-label="Efficiency">
        <div class="section-header">
          <h2 class="section-title">Efficiency</h2>
        </div>
        <div class="efficiency-grid">
          <div class="stat-block" data-metric="avg-actual-hours">
            <span class="stat-block-value" id="eff-avg-hours">--</span>
            <span class="stat-block-label">Avg actual hours${infoIcon("Mean wall-clock hours per task from start to PR merge")}</span>
          </div>
          <div class="stat-block" data-metric="avg-estimated-hours">
            <span class="stat-block-value" id="eff-est-hours">--</span>
            <span class="stat-block-label">Avg estimated hours${infoIcon("Mean planned hours per task from the planning doc")}</span>
          </div>
          <div class="stat-block" data-metric="avg-retries">
            <span class="stat-block-value" id="eff-retries">--</span>
            <span class="stat-block-label">Avg retries${infoIcon("Mean CI fix attempts needed before the CI gate passed")}</span>
          </div>
          <div class="stat-block" data-metric="avg-files-changed">
            <span class="stat-block-value" id="eff-files">--</span>
            <span class="stat-block-label">Avg files changed${infoIcon("Mean files modified per task")}</span>
          </div>
        </div>
      </section>

      <!-- Trends -->
      <section class="section" aria-label="Trends">
        <div class="section-header">
          <h2 class="section-title">Trends</h2>
        </div>
        <div class="chart-container">
          <canvas id="trends-chart" aria-label="Pipeline trends chart"></canvas>
        </div>
      </section>

    </main>

    <!-- Metric Graph Modal -->
    <div id="metric-modal" class="metric-modal" role="dialog" aria-modal="true" aria-labelledby="metric-modal-title" hidden>
      <div class="metric-modal-backdrop"></div>
      <div class="metric-modal-box">
        <div class="metric-modal-header">
          <h3 class="metric-modal-title" id="metric-modal-title">Metric</h3>
          <button class="metric-modal-close" type="button" aria-label="Close modal">×</button>
        </div>
        <div class="metric-modal-body">
          <canvas id="metric-chart" aria-label="Metric trend chart"></canvas>
        </div>
      </div>
    </div>

  </div>

  <script>window.__METRICS_BASE__ = ${JSON.stringify(base)}; window.__ADMIN_BASE__ = ${JSON.stringify(opts.adminBaseUrl ?? "")}; window.__IS_ADMIN__ = ${audience === "admin" ? "true" : "false"};</script>
  <script src="${base}/dashboard/chart.js"></script>
  <script src="${base}/dashboard/app.js"></script>
</body>
</html>`;
}
