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

export type DashboardRange = "today" | "7d" | "30d" | "90d";
const RANGES: ReadonlyArray<{ id: DashboardRange; label: string }> = [
  { id: "today", label: "1D" },
  { id: "7d", label: "7D" },
  { id: "30d", label: "30D" },
  { id: "90d", label: "90D" },
];

/** A dashboard tab: `id` is the `tab` query value. */
export interface DashboardTab {
  id: string;
  label: string;
}

export const QUALITY_TAB: DashboardTab = { id: "quality", label: "Quality" };

/** The tabs a deployment offers: Quality only when its switch is on. */
export function buildDashboardTabs(qualityTabEnabled: boolean): DashboardTab[] {
  return qualityTabEnabled ? [OPERATIONS_TAB, QUALITY_TAB] : [OPERATIONS_TAB];
}

export const OPERATIONS_TAB: DashboardTab = {
  id: "operations",
  label: "Operations",
};

/** Parse the `range` query value; anything unknown falls back to 1D. */
export function parseRange(value: string | undefined | null): DashboardRange {
  return RANGES.find((r) => r.id === value)?.id ?? "today";
}

/**
 * The tab to render: the requested one when it is available, otherwise
 * Operations (missing, unknown and unavailable all land there).
 */
export function resolveActiveTab(
  requested: string | undefined | null,
  available: ReadonlyArray<DashboardTab>,
): string {
  return available.find((t) => t.id === requested)?.id ?? OPERATIONS_TAB.id;
}

export interface DashboardPageOptions {
  /** Tabs the server makes available (default: Operations only). One tab hides the bar. */
  tabs?: ReadonlyArray<DashboardTab>;
  /** Active tab id; resolved against `tabs` (default Operations). */
  activeTab?: string;
  /** Date range from the URL; drives the active picker button and tab links. */
  range?: DashboardRange;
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
   * Read-only public variant. When true, the dashboard hides any auth-gated
   * admin controls. All pipeline metric panels remain visible. Default false.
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
function stagedStatus(label: string, errorText?: string): string {
  return `<div class="section-placeholder" data-section-placeholder aria-hidden="true">Loading ${label}\u2026</div>
        <div class="section-error" data-section-error role="alert" hidden>
          <span>${errorText ?? `Couldn't load ${label}.`}</span>
          <button type="button" class="section-retry" data-section-retry>Retry</button>
        </div>`;
}

const CLEAN_FIRST_REVIEW_TOOLTIP =
  "Merged Shipwright PRs that needed no patch cycle after review, out of merged Shipwright PRs that were reviewed";

function infoIcon(tip: string): string {
  return `<span class="info-icon" data-tooltip="${tip}" tabindex="0" aria-label="${tip}">i</span>`;
}

/**
 * The six stage cards of the Quality tab (PRD, plan session, dev task, review,
 * patch, ship). Each number has a tooltip stating what is counted and, for a
 * ratio, its numerator and denominator. app.js fills `data-stage-value` from
 * /metrics/quality/stages by the dotted `key`.
 */
export const STAGE_CARDS: ReadonlyArray<{
  id: string;
  title: string;
  numbers: ReadonlyArray<{ key: string; label: string; tip: string }>;
}> = [
  {
    id: "prd",
    title: "PRD",
    numbers: [
      {
        key: "prd.specsRegistered",
        label: "Specs registered",
        tip: "Specs registered in the selected range (count)",
      },
      {
        key: "prd.plannedTasksLinkedToSpec",
        label: "Planned tasks linked to a spec",
        tip: "Planned tasks linked to a spec, out of planned tasks in the range",
      },
    ],
  },
  {
    id: "plan-session",
    title: "Plan session",
    numbers: [
      {
        key: "planSession.tasksPlanned",
        label: "Tasks planned",
        tip: "Tasks planned in the selected range (count)",
      },
      {
        key: "planSession.cancelledOrBlocked",
        label: "Cancelled or blocked",
        tip: "Planned tasks that were cancelled or blocked, out of planned tasks",
      },
      {
        key: "planSession.editedAfterPlanning",
        label: "Edited after planning",
        tip: "Planned tasks edited after planning, out of planned tasks",
      },
    ],
  },
  {
    id: "dev-task",
    title: "Dev task",
    numbers: [
      {
        key: "devTask.zeroCiFixAttempts",
        label: "Zero CI fix attempts",
        tip: "Dev tasks that needed no CI fix attempt, out of dev tasks that opened a PR",
      },
      {
        key: "devTask.avgCiFixAttempts",
        label: "Average CI fix attempts",
        tip: "Total CI fix attempts divided by dev tasks that opened a PR",
      },
      {
        key: "devTask.verificationChecks",
        label: "Verification checks",
        tip: "Verification checks that passed, out of checks run",
      },
    ],
  },
  {
    id: "review",
    title: "Review",
    numbers: [
      {
        key: "review.cleanFirstReview",
        label: "Clean first review",
        tip: "Merged Shipwright PRs that needed no patch cycle after review, out of merged Shipwright PRs that were reviewed",
      },
      {
        key: "review.timeToReviewHours",
        label: "Time to review",
        tip: "Average hours from PR opened to reviewed. Exact only for PRs reviewed once: the reviewed time is overwritten on each review cycle",
      },
      {
        key: "review.findingsPerReview",
        label: "Findings per review",
        tip: "Findings returned divided by reviews run",
      },
    ],
  },
  {
    id: "patch",
    title: "Patch",
    numbers: [
      {
        key: "patch.patchRoundsPerPr",
        label: "Patch rounds per PR",
        tip: "Patch rounds divided by PRs that were patched",
      },
      {
        key: "patch.blockedAfterRepeatedCiFailures",
        label: "Blocked after repeated CI failures",
        tip: "PRs auto-blocked after at least 2 consecutive identical CI failures, out of PRs",
      },
    ],
  },
  {
    id: "ship",
    title: "Ship",
    numbers: [
      {
        key: "ship.readyToMergeToMergedHours",
        label: "Ready to merge to merged",
        tip: "Average hours from approved and ready to merge until merged",
      },
      {
        key: "ship.mergedToDeployedHours",
        label: "Merged to deployed",
        tip: "Average hours from merged until deployed, over tasks with both timestamps",
      },
    ],
  },
];

function stageCardsMarkup(): string {
  return STAGE_CARDS.map(
    (
      card,
    ) => `          <div class="stage-card" id="stage-card-${card.id}" data-stage-card="${card.id}">
            <h3 class="panel-title">${card.title}</h3>
            <dl class="stage-numbers">
${card.numbers
  .map(
    (n) => `              <div class="stage-number">
                <dt>${n.label}${infoIcon(n.tip)}</dt>
                <dd data-stage-value="${n.key}">--</dd>
              </div>`,
  )
  .join("\n")}
            </dl>
          </div>`,
  ).join("\n");
}

/**
 * Runs in <head> before the stylesheet paints, so a dark-theme visitor never
 * sees a light flash. Saved choice wins; otherwise follow the system setting.
 * Storage or matchMedia being unavailable falls back to light.
 */
export const THEME_STORAGE_KEY = "shipwright-theme";
const THEME_BOOT_SCRIPT = `(function(){var t="light";try{var s=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});if(s==="dark"||s==="light"){t=s}else if(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches){t="dark"}}catch(e){}document.documentElement.setAttribute("data-theme",t)})();`;

/** Export groups in page order, with the label the button names. */
const EXPORT_BUTTON_LABELS = {
  headline: "Export tasks completed as CSV",
  "merged-prs": "Export merged PRs as CSV",
  coverage: "Export coverage as CSV",
  readiness: "Export readiness as CSV",
  "system-crons": "Export system crons as CSV",
  "quality/perfect-pr": "Export perfect PRs as CSV",
  "quality/blocks": "Export block episodes (tasks and PR records) as CSV",
  "quality/reviewers": "Export reviewer findings as CSV",
  "quality/plan": "Export back to the plan as CSV",
  "quality/adherence": "Export adherence as CSV",
} as const;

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

  // Export buttons (SPEC Feature 5): operator surface only. The export routes
  // are session-only and 404 on the public surface, so the public page renders
  // none. The link carries the range and, for a platform admin, the account
  // selection (`all` = every account); app.js rewrites it as the range changes.
  const exportRange = opts.range ?? "today";
  const exportButton = (group: keyof typeof EXPORT_BUTTON_LABELS): string => {
    if (readOnly) return "";
    const q = new URLSearchParams({ preset: exportRange });
    if (accountSlot) q.set("accountId", opts.resolvedAccount ?? "all");
    const href = escapeHtml(`${base}/metrics/export/${group}?${q}`);
    return `<a class="export-btn" data-export="${group}" href="${href}" aria-label="${EXPORT_BUTTON_LABELS[group]}" download>Export CSV</a>`;
  };

  // Coverage by repo reads the authenticated-only /metrics/coverage endpoint
  // (there is no public variant), so the section is omitted when readOnly.
  const coverageSection = readOnly
    ? ""
    : `      <!-- Coverage by repo -->
      <section class="section" id="coverage-section" aria-label="Coverage by repo" ${stagedAttrs("coverage", 480)}>
        <div class="section-header">
          <h2 class="section-title">Coverage by repo</h2>
          ${exportButton("coverage")}
        </div>
        <p id="no-coverage-line" class="no-coverage-line" style="display:none"></p>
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
          ${exportButton("readiness")}
        </div>
        ${stagedStatus("readiness")}
        <div id="readiness-content">
          <p class="readiness-legend">Level on a 0 to 5 scale, highest first. The arrow shows the change over the selected date range.${infoIcon("Expand a repo to see each owning system cron with its level and status")}</p>
          <div id="readiness-trend" class="readiness-trend" aria-label="Weekly readiness trend" style="display:none"></div>
          <div id="readiness-list" class="readiness-list"></div>
        </div>
        <p id="readiness-empty" class="empty-state" style="display:none">No readiness snapshots yet. A repo starts reporting once the agent-readiness cron has scored it; it then appears here with its level.</p>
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
          ${exportButton("system-crons")}
        </div>
        ${stagedStatus("system crons")}
        <div id="system-crons-content">
          <table class="token-table" id="system-crons-table">
            <thead>
              <tr>
                <th>Cron</th>
                <th>Fired${infoIcon("Times the cron fired in this range; links to the list behind the count")}</th>
                <th>Tasks created${infoIcon("Tasks the cron created in this range; links to the list behind the count")}</th>
                <th>Shipped${infoIcon("Tasks the cron created that reached a merged PR (or merged/deployed/released status) in this range")}</th>
                <th>Stuck${infoIcon("Blocked, or PR open for 24h or more")}</th>
                <th>Failed${infoIcon("Cancelled tasks")}</th>
                <th>Follow-ons${infoIcon("Cron-origin tasks not created by the cron itself: created / shipped")}</th>
                <th>Other${infoIcon("No-op (done without a PR), in flight (PR open under 24h), pending")}</th>
                <th class="outcome-col">Outcome${infoIcon("What happened to the tasks the cron created; each segment is labelled with its count in the legend")}</th>
              </tr>
            </thead>
            <tbody id="system-crons-tbody"></tbody>
          </table>
        </div>
        <p id="system-crons-empty" class="empty-state" style="display:none">No system crons are registered for this account.</p>
      </section>`;

  // Quality sections (SPEC Feature 2): Pipeline Quality, the feature table and
  // the trends chart. They render on the Quality tab, and on the public page
  // only when its switch is on; Operations never renders them.
  const pipelineQualitySection = `      <!-- Pipeline Quality -->
      <section class="section" id="pipeline-quality-section" aria-label="Pipeline quality">
        <div class="section-header">
          <h2 class="section-title">Pipeline Quality</h2>
        </div>
        <div class="quality-grid">

          <!-- CI fix attempts -->
          <div class="quality-panel">
            <h3 class="panel-title">CI Fix Attempts</h3>
            <div class="stat-row" data-metric="avg-fix-attempts">
              <span class="stat-label">Avg fix attempts${infoIcon("Mean number of fix attempts per task with a CI result")}</span>
              <span class="stat-value" id="ci-fix-avg">--</span>
            </div>
          </div>

          <!-- Simplify -->
          <div class="quality-panel">
            <h3 class="panel-title">Simplify Fixes</h3>
            <div class="stat-row" data-metric="simplify-total">
              <span class="stat-label">Total fixes${infoIcon("Total simplifications applied automatically after implementation in the selected period; the five categories below add up to this")}</span>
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

          <!-- PR Commits -->
          <div class="quality-panel">
            <h3 class="panel-title">PR Commits</h3>
            <div class="stat-row">
              <span class="stat-label">Avg per PR${infoIcon("Fleet-wide weighted-average commits per Shipwright PR")}</span>
              <span class="stat-value" id="pr-commits-total">--</span>
            </div>
            <div class="pr-commits-breakdown" id="pr-commits-breakdown">
              <div class="bar-item"><span class="bar-label">Docs refresh${infoIcon("Avg commits for documentation updates")}</span><div class="bar-track"><div class="bar-fill" id="bar-pr-commits-docs-refresh"></div></div><span class="bar-val" id="val-pr-commits-docs-refresh">--</span></div>
              <div class="bar-item"><span class="bar-label">Review patch${infoIcon("Avg commits for review feedback changes")}</span><div class="bar-track"><div class="bar-fill" id="bar-pr-commits-review-patch"></div></div><span class="bar-val" id="val-pr-commits-review-patch">--</span></div>
              <div class="bar-item"><span class="bar-label">CI fix${infoIcon("Avg commits for CI gate fixes")}</span><div class="bar-track"><div class="bar-fill" id="bar-pr-commits-ci-fix"></div></div><span class="bar-val" id="val-pr-commits-ci-fix">--</span></div>
              <div class="bar-item"><span class="bar-label">Implementation${infoIcon("Avg commits for implementation work")}</span><div class="bar-track"><div class="bar-fill" id="bar-pr-commits-implementation"></div></div><span class="bar-val" id="val-pr-commits-implementation">--</span></div>
            </div>
          </div>

        </div>
      </section>`;

  const featuresSection = `      <!-- Feature Breakdown -->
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
                <th>Avg Hrs${infoIcon("Mean cycle time (start to merge) per task")}</th>
                <th>CI Pass${infoIcon("CI first-pass rate for this feature's tasks")}</th>
                <th>Clean first review${infoIcon(CLEAN_FIRST_REVIEW_TOOLTIP)}</th>
              </tr>
            </thead>
            <tbody id="features-tbody"></tbody>
          </table>
        </div>
        <p id="features-empty" class="empty-state" style="display:none">No feature data for this period</p>
      </section>`;

  const trendsSection = `      <!-- Trends -->
      <section class="section" id="trends-section" aria-label="Trends">
        <div class="section-header">
          <h2 class="section-title">Trends</h2>
        </div>
        <div class="chart-container">
          <canvas id="trends-chart" aria-label="Pipeline trends chart"></canvas>
        </div>
      </section>`;
  // Back to the plan (SPEC Feature 2): planned complexity and model against
  // outcomes, and the plans that miss most. Reads the authenticated-only
  // /metrics/quality/plan route, so the public page never renders it.
  const planHead = (first: string) =>
    `<thead>
              <tr>
                <th>${first}</th>
                <th>Tasks${infoIcon("Tasks in the selected period, including tasks with no final verdict")}</th>
                <th>Commits${infoIcon("Tasks whose commits part was perfect, out of tasks with a known commits verdict")}</th>
                <th>CI${infoIcon("Tasks whose CI part was perfect, out of tasks with a known CI verdict")}</th>
                <th>Review${infoIcon("Tasks whose review part was perfect, out of tasks with a known review verdict")}</th>
                <th>Overall${infoIcon("Tasks whose PR was perfect overall, out of tasks with a final verdict")}</th>
              </tr>
            </thead>`;
  const planSection = readOnly
    ? ""
    : `      <!-- Back to the plan -->
      <section class="section" id="plan-section" aria-label="Back to the plan" ${stagedAttrs("plan", 360)}>
        <div class="section-header">
          <h2 class="section-title">Back to the plan</h2>${exportButton("quality/plan")}
        </div>
        ${stagedStatus("back to the plan", "Back to the plan is not available.")}
        <div id="plan-content">
          <h3 class="panel-title">By planned complexity</h3>
          <div class="features-table-wrapper">
            <table class="features-table" id="plan-complexity-table">
              ${planHead("Complexity")}
              <tbody id="plan-complexity-tbody"></tbody>
            </table>
          </div>
          <h3 class="panel-title">By starting point</h3>
          <div class="features-table-wrapper">
            <table class="features-table" id="plan-entry-point-table">
              ${planHead("Starting point")}
              <tbody id="plan-entry-point-tbody"></tbody>
            </table>
          </div>
          <h3 class="panel-title">By planned model</h3>
          <div class="features-table-wrapper">
            <table class="features-table" id="plan-model-table">
              ${planHead("Model")}
              <tbody id="plan-model-tbody"></tbody>
            </table>
          </div>
          <h3 class="panel-title">Plans that miss most${infoIcon("Plans with ten or more tasks in the period, worst share perfect first")}</h3>
          <div class="features-table-wrapper">
            <table class="features-table" id="plan-plans-table">
              <thead>
                <tr>
                  <th>Plan</th>
                  <th>Plugin version</th>
                  <th>Model</th>
                  <th>Ran by</th>
                  <th>Tasks</th>
                  <th>Share perfect${infoIcon("Tasks whose PR was perfect overall, out of tasks with a final verdict")}</th>
                  <th>Edited after planning${infoIcon("Tasks in the plan edited after planning, out of the plan's tasks in the period; not available when the task store has no summary for the plan")}</th>
                </tr>
              </thead>
              <tbody id="plan-plans-tbody"></tbody>
            </table>
          </div>
          <p id="plan-plans-empty" class="empty-state" style="display:none">No plan has ten or more tasks in this period</p>
        </div>
      </section>`;

  const qualitySections = `${pipelineQualitySection}\n\n${featuresSection}\n\n${trendsSection}`;

  const range = opts.range ?? "today";
  const tabs = opts.tabs ?? [OPERATIONS_TAB];
  // The public page never has a bar and only ever shows Operations content.
  const activeTab = readOnly
    ? OPERATIONS_TAB.id
    : resolveActiveTab(opts.activeTab, tabs);
  const isQuality = activeTab === QUALITY_TAB.id;
  // Tab links keep the account and range; the public page never has a bar.
  const tabBar =
    readOnly || tabs.length < 2
      ? ""
      : `<nav class="tab-bar" aria-label="Dashboard tabs">${tabs
          .map((t) => {
            const q = new URLSearchParams({ tab: t.id, range });
            if (accountSlot && opts.resolvedAccount) {
              q.set("account", opts.resolvedAccount);
            }
            const current = t.id === activeTab;
            return `<a class="tab-link${current ? " active" : ""}" href="${escapeHtml(`${base}/dashboard?${q}`)}"${current ? ' aria-current="page"' : ""}>${escapeHtml(t.label)}</a>`;
          })
          .join("")}</nav>`;
  const rangeButtons = RANGES.map(
    (r) =>
      `<button class="date-btn${r.id === range ? " active" : ""}" data-range="${r.id}" type="button">${r.label}</button>`,
  ).join("\n        ");

  // Public headline: its own tiles, public repo only. With the Quality switch
  // off it is tasks completed and Shipwright PRs merged; with it on, the CI
  // first-pass and clean-first-review tiles join, alongside the quality sections.
  const publicQualityOn = readOnly && tabs.some((t) => t.id === QUALITY_TAB.id);
  const publicQualityTiles = `          <div class="kpi-card" data-metric="ci-first-pass">
            <div class="kpi-label">CI First-Pass Rate${infoIcon("Tasks that passed CI on the first try, out of tasks with a CI result in the selected period")}</div>
            <div class="kpi-value" id="kpi-ci-rate"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta" id="kpi-ci-meta">passed first try / tasks with a CI result</div>
          </div>`;
  const publicCleanReviewTile = `          <div class="kpi-card" data-metric="clean-first-review">
            <div class="kpi-label">Clean first review${infoIcon(CLEAN_FIRST_REVIEW_TOOLTIP)}</div>
            <div class="kpi-value" id="kpi-review-rate"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta" id="kpi-review-meta">clean / reviewed merged PRs</div>
          </div>`;
  const publicHeadline = `        <div class="kpi-grid" data-headline="public">
          <div class="kpi-card" data-metric="tasks-completed">
            <div class="kpi-label">Tasks Completed${infoIcon("Tasks that reached merged, done, deployed or released status in the selected period")}</div>
            <div class="kpi-value" id="kpi-tasks"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">merged, done, deployed or released in the period</div>
          </div>
${publicQualityOn ? `${publicQualityTiles}\n` : ""}          <div class="kpi-card" data-metric="shipwright-prs-merged">
            <div class="kpi-label">Shipwright PRs Merged${infoIcon("PRs authored by Shipwright that were merged in the selected period")}</div>
            <div class="kpi-value" id="kpi-shipwright-prs"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">origin=shipwright, state=merged</div>
          </div>
${publicQualityOn ? `${publicCleanReviewTile}\n` : ""}        </div>`;
  const operationsHeadline = `        <div class="kpi-grid" data-headline="operations">
          <div class="kpi-card" data-metric="shipwright-prs-merged">
            <div class="kpi-label">Shipwright PRs Merged${infoIcon("PRs authored by Shipwright that were merged in the selected range. The 7-day figure always covers the last 7 days, whatever range is selected")}</div>
            <div class="kpi-value" id="kpi-shipwright-prs"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta" id="kpi-merged-7d">-- in the last 7 days</div>
          </div>
          <div class="kpi-card" data-metric="tasks-completed">
            <div class="kpi-label">Tasks Completed${infoIcon("Tasks that reached merged, done, deployed or released status in the selected period")}</div>
            <div class="kpi-value" id="kpi-tasks"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">merged, done, deployed or released in the period</div>
          </div>
          <div class="kpi-card" data-tile="cron-created">
            <div class="kpi-label">Created by system crons${infoIcon("Tasks created by system crons in the selected range, and how many of them shipped a PR")}</div>
            <div class="kpi-value" id="kpi-cron-created"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta" id="kpi-cron-meta">-- shipped a PR</div>
          </div>
          <div class="kpi-card" data-tile="shipwright-share">
            <div class="kpi-label">Shipwright share${infoIcon("Shipwright PRs as a share of all PRs merged in the selected range")}</div>
            <div class="kpi-value" id="kpi-share"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta" id="kpi-share-meta">-- of -- merged PRs</div>
          </div>
        </div>`;
  // Speed and waiting row (SPEC Feature 4): operator only. The public surface
  // has a null waitingOnPersonCount and no sessions list, so it gets no row.
  const sessionsHref = escapeHtml(`${opts.adminBaseUrl ?? ""}/admin/sessions`);
  const speedRow = `        <div class="speed-grid" data-row="speed">
          <div class="speed-card" data-tile="cycle-time">
            <div class="kpi-label">Cycle time${infoIcon("Mean hours from task start to merge, over tasks completed in the selected range that have a positive duration")}</div>
            <div class="kpi-value" id="kpi-cycle-time"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta">start to merge</div>
          </div>
          <div class="speed-card" data-tile="merge-to-deployed">
            <div class="kpi-label">Merge to deployed${infoIcon("Mean hours from merge to deploy, over tasks in the selected range that have both timestamps. Shows no value when no task has both")}</div>
            <div class="kpi-value" id="kpi-merge-to-deployed"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta" id="kpi-merge-to-deployed-meta">based on -- tasks</div>
          </div>
          <div class="speed-card" data-tile="waiting-on-person">
            <div class="kpi-label">Waiting on a person${infoIcon("Tasks waiting on a person right now, as shown on the sessions list. Session-scoped: a waiting task with no session is not counted on the sessions list and is not visible there")}</div>
            <div class="kpi-value" id="kpi-waiting"><span class="skeleton">&nbsp;</span></div>
            <div class="kpi-meta"><a id="kpi-waiting-link" href="${sessionsHref}">View sessions</a> (session-scoped; tasks with no session are not listed)</div>
          </div>
        </div>`;
  const headlineTiles = readOnly
    ? publicHeadline
    : `${operationsHeadline}\n${speedRow}`;

  // Quality tab: its own container; the sections fill it in later tasks.
  const stagesSection = readOnly
    ? ""
    : `      <!-- Stage by stage -->
      <section class="section" id="stages-section" aria-label="Stage by stage" ${stagedAttrs("stages", 420)}>
        <div class="section-header">
          <h2 class="section-title">Stage by stage</h2>
        </div>
        ${stagedStatus("stage by stage", "Stage by stage is not available.")}
        <div class="stage-cards" id="stages-content">
${stageCardsMarkup()}
        </div>
      </section>`;

  const reviewersSection = `      <!-- Reviewers -->
      <section id="reviewers-section" class="section" aria-label="Reviewers" ${stagedAttrs("reviewers", 240)}>
        <div class="section-header">
          <h2 class="section-title">Reviewers</h2>${exportButton("quality/reviewers")}
        </div>
        ${stagedStatus("reviewers", "Reviewers: not available.")}
        <div class="features-table-wrapper" id="reviewers-content">
          <table class="features-table" id="reviewers-table">
            <thead>
              <tr>
                <th>Reviewer${infoIcon("Reviewer type that ran in the selected range")}</th>
                <th>Findings per pass${infoIcon("Findings the reviewer returned, divided by the review passes it ran")}</th>
                <th>Share upheld${infoIcon("Findings that survived verification, out of findings returned")}</th>
                <th>Caught alone${infoIcon("Surviving findings only this reviewer raised")}</th>
                <th>Also raised by another${infoIcon("Surviving findings another reviewer raised too")}</th>
                <th>Ran when configured${infoIcon("Not available: the review summary does not carry it")}</th>
              </tr>
            </thead>
            <tbody id="reviewers-tbody"></tbody>
          </table>
        </div>
        <p id="reviewers-empty" class="empty-state" style="display:none">No review passes in this range</p>
      </section>`;

  const adherenceCommands: Array<[string, string]> = [
    ["dev-task", "Dev task"],
    ["review", "Review"],
    ["patch", "Patch"],
  ];
  const adherenceBlocks = adherenceCommands
    .map(
      ([
        cmd,
        label,
      ]) => `        <div class="adherence-command" data-command="${cmd}">
          <h3 class="panel-title">${label}</h3>
          <p class="pp-headline"><span class="pp-headline-value" id="adherence-${cmd}-rate" data-field="rate">--</span> <span class="pp-headline-label">of runs followed every measured step${infoIcon("Runs that followed every measured required step, out of runs judged")}</span></p>
          <p class="pp-note" id="adherence-${cmd}-notjudged" data-field="notjudged" style="display:none"></p>
          <p class="pp-note" id="adherence-${cmd}-truncated" style="display:none">Some runs in this range were scored without their task details.</p>
          <div class="features-table-wrapper">
            <table class="features-table" id="adherence-${cmd}-table">
              <thead>
                <tr>
                  <th>Step</th>
                  <th>Title</th>
                  <th>Proof${infoIcon("How the step is proven: a dispatch or API call, or task-store state")}</th>
                  <th>Followed</th>
                  <th>Skipped</th>
                  <th>Unmeasured${infoIcon("Runs where the step could not be measured; not counted as followed or skipped")}</th>
                </tr>
              </thead>
              <tbody id="adherence-${cmd}-tbody"></tbody>
            </table>
          </div>
          <p id="adherence-${cmd}-empty" class="empty-state" style="display:none">No runs in this range</p>
        </div>`,
    )
    .join("\n");

  const adherenceSection = `      <!-- Adherence -->
      <section id="adherence-section" class="section" aria-label="Adherence" ${stagedAttrs("adherence", 600)}>
        <div class="section-header">
          <h2 class="section-title">Adherence</h2>${exportButton("quality/adherence")}
        </div>
        ${stagedStatus("adherence", "Adherence: not available.")}
        <div id="adherence-content">
${adherenceBlocks}
        </div>
      </section>`;

  const perfectPrSection = `      <!-- Perfect PR -->
      <section id="perfect-pr-section" class="section" aria-label="Perfect PR" ${stagedAttrs("perfectPr", 520)}>
        <div class="section-header">
          <h2 class="section-title">Perfect PR</h2>${exportButton("quality/perfect-pr")}
        </div>
        ${stagedStatus("perfect PR", "Perfect PR: not available.")}
        <div id="perfect-pr-content">
          <p class="pp-headline"><span class="pp-headline-value" id="perfect-pr-headline" data-field="headline">--</span> <span class="pp-headline-label">perfect out of final${infoIcon("Perfect PRs out of perfect plus missed; blank and closed-without-merge are in neither side")}</span></p>
          <div class="features-table-wrapper">
            <table class="features-table" id="perfect-pr-parts-table">
              <thead>
                <tr>
                  <th>Part</th>
                  <th>Perfect out of known${infoIcon("PRs whose part passed, out of PRs with a known verdict for it")}</th>
                  <th>Unknown${infoIcon("PRs with no verdict for this part yet; not counted in the rate")}</th>
                </tr>
              </thead>
              <tbody id="perfect-pr-parts-tbody"></tbody>
            </table>
          </div>
          <ul class="pp-counts">
            <li>Blank verdict: <span id="perfect-pr-blank" data-field="blank">--</span></li>
            <li>Closed without merge: <span id="perfect-pr-closed" data-field="closedWithoutMerge">--</span></li>
          </ul>
          <p class="pp-strict">Strict (30-day outcome): <span id="perfect-pr-strict" data-field="strict">--</span></p>
          <p class="pp-note" id="perfect-pr-strict-note">Not yet known: PRs whose 30 days have not elapsed are left out; strict counts known-perfect out of PRs with a known 30-day outcome.</p>
          <h3 class="panel-title">Weekly trend${infoIcon("Perfect and missed PRs per week; release markers show where a release first appeared")}</h3>
          <div id="perfect-pr-trend"></div>
          <p id="perfect-pr-trend-empty" class="empty-state" style="display:none">No weeks in this range</p>
          <details class="pp-data" id="perfect-pr-trend-data">
            <summary>Weekly data</summary>
            <div class="features-table-wrapper">
              <table class="features-table" id="perfect-pr-trend-table">
                <thead>
                  <tr><th>Week</th><th>Perfect</th><th>Missed</th><th>Final</th><th>Blank</th><th>Closed</th></tr>
                </thead>
                <tbody id="perfect-pr-trend-tbody"></tbody>
              </table>
            </div>
          </details>
        </div>
      </section>`;

  const blockedWorkSection = `      <!-- Blocked work -->
      <section id="blocked-work-section" class="section" aria-label="Blocked work" ${stagedAttrs("blockedWork", 640)}>
        <div class="section-header">
          <h2 class="section-title">Blocked work</h2>${exportButton("quality/blocks")}
        </div>
        ${stagedStatus("blocked work", "Blocked work: not available.")}
        <div id="blocked-work-content">
          <div class="bw-toggle" id="blocked-work-kind" role="group" aria-label="Kind of work">
            <button type="button" data-kind="" aria-pressed="true">Both</button>
            <button type="button" data-kind="task" aria-pressed="false">Tasks</button>
            <button type="button" data-kind="pull_request" aria-pressed="false">PR records</button>
          </div>
          <p class="pp-headline"><span class="pp-headline-value" id="blocked-work-blocks" data-field="blocks">--</span> <span class="pp-headline-label">blocks started${infoIcon("Blocks that started in the selected range")}</span></p>
          <ul class="pp-counts">
            <li>Open now: <span id="blocked-work-open" data-field="openNow">--</span></li>
            <li>Reason: <span id="blocked-work-named" data-field="named">--</span></li>
          </ul>
          <p class="pp-note" id="blocked-work-waiting-line"><span id="blocked-work-waiting"></span> Waiting is not blocked and is not counted here; the blocked-now read lists waiting tasks apart from blocked ones.</p>
          <p id="blocked-work-empty" class="empty-state" style="display:none">No blocks started in this range</p>
          <div id="blocked-work-data">
            <h3 class="panel-title">Blocked work over time${infoIcon("Blocks started per week; the dashed series is those with no named reason")}</h3>
            <div id="blocked-work-trend"></div>
            <details class="pp-data">
              <summary>Weekly data</summary>
              <div class="features-table-wrapper">
                <table class="features-table">
                  <thead><tr><th>Week</th><th>Blocks started</th><th>Unnamed</th></tr></thead>
                  <tbody id="blocked-work-trend-tbody"></tbody>
                </table>
              </div>
            </details>
            <h3 class="panel-title bw-title">Why, by category</h3>
            <div class="bw-toggle" id="blocked-work-measure" role="group" aria-label="Measure">
              <button type="button" data-measure="blocks" aria-pressed="true">Number of blocks</button>
              <button type="button" data-measure="time" aria-pressed="false">Time blocked</button>
            </div>
            <div id="blocked-work-bars"></div>
            <details class="pp-data">
              <summary>Category data</summary>
              <div class="features-table-wrapper">
                <table class="features-table">
                  <thead><tr><th>Category</th><th>Blocks</th><th>Time blocked</th></tr></thead>
                  <tbody id="blocked-work-bars-tbody"></tbody>
                </table>
              </div>
            </details>
            <h3 class="panel-title bw-title">Categories and reason codes${infoIcon("Select a category to see its reason codes")}</h3>
            <div class="features-table-wrapper bw-scroll">
              <table class="features-table" id="blocked-work-categories">
                <thead>
                  <tr><th>Category</th><th>Blocks</th><th>Open now</th><th>Median</th><th>90th percentile</th><th>Total time blocked</th><th>Expected resolver</th></tr>
                </thead>
                <tbody id="blocked-work-categories-tbody"></tbody>
              </table>
            </div>
            <h3 class="panel-title bw-title">How reasons arrived${infoIcon("Whether the writer sent a reason code, it was read from the text, or there was none; shares are of blocks with a recorded source")}</h3>
            <p class="pp-note" id="blocked-work-sources-note"></p>
            <div class="features-table-wrapper bw-scroll" id="blocked-work-sources">
              <table class="features-table">
                <thead><tr><th>Reason arrived</th><th>Blocks</th></tr></thead>
                <tbody id="blocked-work-sources-tbody"></tbody>
              </table>
            </div>
            <div class="features-table-wrapper bw-scroll" id="blocked-work-methods">
              <table class="features-table">
                <thead><tr><th>Writing method</th><th>Missing reasons</th></tr></thead>
                <tbody id="blocked-work-methods-tbody"></tbody>
              </table>
            </div>
            <h3 class="panel-title bw-title">Unnamed reasons${infoIcon("The ten most frequent texts with no named reason; digits and commit ids are collapsed")}</h3>
            <p id="blocked-work-unnamed-empty" class="empty-state" style="display:none">No unnamed reasons in this range</p>
            <div class="features-table-wrapper bw-scroll">
              <table class="features-table">
                <thead><tr><th>Reason text</th><th>Blocks</th></tr></thead>
                <tbody id="blocked-work-unnamed-tbody"></tbody>
              </table>
            </div>
          </div>
        </div>
      </section>`;

  const qualityContent = `      <section class="section" id="quality-tab" aria-label="Quality">
        <div class="section-header">
          <h2 class="section-title">Quality</h2>
        </div>
      </section>

${perfectPrSection}

${blockedWorkSection}

${qualitySections}${stagesSection ? `\n\n${stagesSection}` : ""}

${reviewersSection}

${adherenceSection}${planSection ? `\n\n${planSection}` : ""}`;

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
  <div class="app">${tabBar}

    <!-- Page Controls -->
    <div class="page-controls">
      <div class="date-range-picker" role="group" aria-label="Date range">
        ${rangeButtons}
      </div>
      <div class="page-meta">
        <button id="theme-toggle" class="theme-toggle" type="button" aria-pressed="false">Dark mode</button>
        <span id="freshness-indicator" class="freshness" aria-live="polite"></span>
        <span id="refresh-countdown" class="countdown" aria-live="polite"></span>
      </div>
    </div>

    <!-- Main -->
    <main class="main">
${
  isQuality
    ? qualityContent
    : `
      <!-- KPI Cards -->
      <section class="section" aria-label="Key performance indicators">
        <div class="section-header">
          <h2 class="section-title">Overview</h2>
          <span class="section-badge" id="task-count-badge">0 tasks</span>${exportButton("headline")}
        </div>
${headlineTiles}
      </section>

      <!-- Merged PRs by repo -->
      <section id="merged-prs-section" class="section" aria-label="Merged PRs by repo" ${stagedAttrs("mergedPrs", 420)}>
        <div class="section-header">
          <h2 class="section-title">Merged PRs by repo</h2>${exportButton("merged-prs")}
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
${publicQualityOn ? `\n${pipelineQualitySection}\n\n${featuresSection}\n` : ""}



      <!-- Efficiency -->
      <section class="section" aria-label="Efficiency">
        <div class="section-header">
          <h2 class="section-title">Efficiency</h2>
        </div>
        <div class="efficiency-grid">
          <div class="stat-block" data-metric="cycle-time">
            <span class="stat-block-value" id="eff-avg-hours">--</span>
            <span class="stat-block-label">Cycle time (start to merge)${infoIcon("Mean wall-clock hours per task from start to merge, over tasks with a positive duration")}</span>
          </div>
          <div class="stat-block" data-metric="avg-estimated-hours">
            <span class="stat-block-value" id="eff-est-hours">--</span>
            <span class="stat-block-label">Avg estimated hours${infoIcon("Mean planned hours per task from the planning doc")}</span>
          </div>
        </div>
      </section>
${publicQualityOn ? `\n${trendsSection}\n` : ""}`
}
    </main>

${
  isQuality
    ? ""
    : `    <!-- Metric Graph Modal -->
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
    </div>`
}

  </div>

  <script>window.__METRICS_BASE__ = ${JSON.stringify(base)}; window.__ADMIN_BASE__ = ${JSON.stringify(opts.adminBaseUrl ?? "")}; window.__IS_ADMIN__ = ${audience === "admin" ? "true" : "false"}; window.__ACTIVE_TAB__ = ${JSON.stringify(activeTab)};</script>
  <script src="${base}/dashboard/chart.js"></script>
  <script src="${base}/dashboard/app.js"></script>
</body>
</html>`;
}
