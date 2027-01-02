/**
 * metrics/src/dashboard/dashboard-page.test.ts
 * Snapshot tests for renderDashboardPage.
 *
 * To regenerate snapshots after intentional template changes:
 *   bun test --update-snapshots metrics/src/dashboard/dashboard-page.test.ts
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  renderAccountSelector,
  renderResolvedAccountMarker,
} from "../../../admin/src/coding/account-selector-ui.ts";
import {
  buildDashboardTabs,
  type DashboardPageOptions,
  renderDashboardPage,
  STAGE_CARDS,
  THEME_STORAGE_KEY,
} from "./dashboard-page.ts";

const appJs = readFileSync(new URL("./app.js", import.meta.url), "utf8");

const BASE_OPTS: DashboardPageOptions = {
  userName: "Alice",
};

/** The Quality tab, active (switch on). */
const QUALITY_OPTS: DashboardPageOptions = {
  ...BASE_OPTS,
  tabs: buildDashboardTabs(true),
  activeTab: "quality",
};

/** The public page with the Quality switch on. */
const PUBLIC_ON_OPTS: DashboardPageOptions = {
  userName: "Public",
  readOnly: true,
  tabs: buildDashboardTabs(true),
};

/** The public page with the Quality switch off. */
const PUBLIC_OFF_OPTS: DashboardPageOptions = {
  userName: "Public",
  readOnly: true,
};

describe("renderDashboardPage — snapshot", () => {
  test("renders full page for a regular user", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toMatchSnapshot();
  });

  test("renders full page for an owner", () => {
    const html = renderDashboardPage({ ...BASE_OPTS, isOwner: true });
    expect(html).toMatchSnapshot();
  });
});

describe("renderDashboardPage — Settings nav link (audience)", () => {
  test("renders Settings link for the admin audience", () => {
    const html = renderDashboardPage({ ...BASE_OPTS, audience: "admin" });
    expect(html).toContain("/admin/settings");
  });

  test("omits Settings link for the member audience", () => {
    const html = renderDashboardPage({ ...BASE_OPTS, audience: "member" });
    expect(html).not.toContain("/admin/settings");
  });

  test("omits Settings link for the public audience", () => {
    const html = renderDashboardPage({ ...BASE_OPTS, audience: "public" });
    expect(html).not.toContain("/admin/settings");
  });

  test("omits Settings link by default", () => {
    expect(renderDashboardPage(BASE_OPTS)).not.toContain("/admin/settings");
  });
});

describe("renderDashboardPage — structural invariants", () => {
  test("returns a valid HTML document", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<html");
    expect(html).toContain("</html>");
  });

  test("includes the page title", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain("Metrics — Vitals OS");
  });

  test("includes the user name in the toolbar", () => {
    const html = renderDashboardPage({ userName: "Bob" });
    expect(html).toContain("Bob");
  });

  test("includes KPI card structure", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain("kpi-card");
    expect(html).toContain("Tasks Completed");
  });

  test("omits the removed pipeline queue section", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).not.toContain("Pipeline Queue");
    expect(html).not.toContain('aria-label="Pipeline queue"');
    expect(html).not.toContain("queue-grid");
    for (const id of [
      "queue-started",
      "queue-approved",
      "queue-merged",
      "queue-blocked",
      "queue-cycle-time",
      "queue-block-rate",
      "queue-review-findings",
    ]) {
      expect(html).not.toContain(`id="${id}"`);
    }
  });

  test("includes feature breakdown table on the Quality tab", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).toContain("Feature Breakdown");
    expect(html).toContain("features-table");
  });
});

describe("renderDashboardPage — token usage removed", () => {
  for (const [label, opts] of [
    ["signed-in", BASE_OPTS],
    ["owner", { ...BASE_OPTS, isOwner: true }],
    ["public", { userName: "Public", isOwner: false, readOnly: true }],
  ] as const) {
    test(`${label} page has no Token Usage section or token metric element`, () => {
      const html = renderDashboardPage(opts);
      expect(html).not.toContain("Token Usage");
      expect(html).not.toContain('aria-label="Token usage"');
      expect(html).not.toContain('id="token-section"');
      expect(html).not.toMatch(/data-metric="token-/);
      expect(html).not.toMatch(/id="token-(input|output|cache|cost)"/);
      expect(html).not.toContain("token-trends");
      expect(html).not.toContain("data-token-series");
      expect(html).not.toContain('data-section="tokens"');
    });
  }

  test("table markup shared by other sections keeps its token-table class", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('class="token-table" id="coverage-repo-table"');
    expect(html).toContain('class="token-table" id="system-crons-table"');
  });
});

describe("renderDashboardPage — info icons: present in every section", () => {
  test("Overview KPIs section has at least one info icon", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const overviewSection = html.slice(
      html.indexOf('aria-label="Key performance indicators"'),
      html.indexOf('aria-label="Merged PRs by repo"'),
    );
    expect(overviewSection).toContain('class="info-icon"');
  });

  test("Pipeline Quality section has at least one info icon", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    const qualitySection = html.slice(
      html.indexOf('aria-label="Pipeline quality"'),
      html.indexOf('aria-label="Feature breakdown"'),
    );
    expect(qualitySection).toContain('class="info-icon"');
  });

  test("Feature Breakdown section has at least one info icon", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    const featuresSection = html.slice(
      html.indexOf('aria-label="Feature breakdown"'),
      html.indexOf('aria-label="Trends"'),
    );
    expect(featuresSection).toContain('class="info-icon"');
  });

  test("Efficiency section has at least one info icon", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const efficiencySection = html.slice(
      html.indexOf('aria-label="Efficiency"'),
      html.indexOf('aria-label="Trends"'),
    );
    expect(efficiencySection).toContain('class="info-icon"');
  });
});

describe("renderDashboardPage — MG-1.2 clickable metrics: data-metric attributes", () => {
  test("the retired CI result rows are gone from Pipeline Quality", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).not.toContain('data-metric="ci-gates"');
    expect(html).not.toContain('data-metric="ci-first-pass-count"');
    expect(html).not.toContain('id="ci-total"');
    expect(html).not.toContain('id="ci-first"');
  });

  test("simplify-total stat-row has data-metric attribute", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).toContain('data-metric="simplify-total"');
  });

  test("cycle-time efficiency stat-block has data-metric attribute", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="cycle-time"');
  });

  test("avg-fix-attempts stat-row has data-metric attribute", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).toContain('data-metric="avg-fix-attempts"');
  });

  test("simplify bar-items have data-metric attributes", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).toContain('data-metric="simplify-dry"');
    expect(html).toContain('data-metric="simplify-dead"');
    expect(html).toContain('data-metric="simplify-naming"');
    expect(html).toContain('data-metric="simplify-complexity"');
    expect(html).toContain('data-metric="simplify-consistency"');
  });

  test("review labels: Clean first review replaces the SHIP IT metrics", () => {
    const html = renderDashboardPage(PUBLIC_ON_OPTS);
    expect(html).toContain("Clean first review");
    expect(html).toContain('data-metric="clean-first-review"');
    expect(html).toContain('id="kpi-review-meta"');
    for (const removed of [
      "SHIP IT",
      "Review Iterations",
      "Total reviews",
      'data-metric="reviews-total"',
      'data-metric="reviews-ship-it"',
      'data-metric="review-iterations"',
      'data-metric="review-ship-it"',
    ]) {
      expect(html).not.toContain(removed);
    }
  });

  test("feature table has a Clean first review column, not the old review column", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    const table = html.slice(
      html.indexOf('class="features-table"'),
      html.indexOf('id="features-tbody"'),
    );
    expect(table).toContain("CI Pass");
    expect(table).toContain("Clean first review");
    expect(table).not.toContain("SHIP IT");
  });

  test("Pipeline Quality has no clean-first-review or CI-first-pass rate", () => {
    for (const opts of [QUALITY_OPTS, PUBLIC_ON_OPTS]) {
      const html = renderDashboardPage(opts);
      const section = html.slice(
        html.indexOf('id="pipeline-quality-section"'),
        html.indexOf('id="features-section"'),
      );
      expect(section).toContain('id="ci-fix-avg"');
      for (const gone of [
        "Clean first review",
        'id="cfr-rate"',
        'id="cfr-clean"',
        'id="cfr-total"',
        "First-pass",
        'id="ci-first"',
        'id="ci-total"',
      ]) {
        expect(section).not.toContain(gone);
      }
    }
  });

  test("every element carrying data-metric=clean-first-review has a registry entry", () => {
    const html = renderDashboardPage(PUBLIC_ON_OPTS);
    expect(html).toContain('data-metric="clean-first-review"');
    expect(appJs).toContain('"clean-first-review": {');
  });

  test("public headline row has a clean first review tile with the switch on only", () => {
    expect(renderDashboardPage(PUBLIC_ON_OPTS)).toContain(
      'id="kpi-review-rate"',
    );
    expect(renderDashboardPage(PUBLIC_OFF_OPTS)).not.toContain(
      'id="kpi-review-rate"',
    );
  });

  test("efficiency stat-blocks have data-metric attributes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="avg-estimated-hours"');
  });
});

describe("renderDashboardPage — MG-1.2 modal scaffold", () => {
  test("includes the metric modal container with correct id", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('id="metric-modal"');
  });

  test("includes the metric-chart canvas", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('id="metric-chart"');
  });

  test("includes the metric-modal-title element", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('id="metric-modal-title"');
  });

  test("includes the metric-modal-backdrop element", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('class="metric-modal-backdrop"');
  });

  test("modal has hidden attribute by default", () => {
    const html = renderDashboardPage(BASE_OPTS);
    // The modal element should include the hidden attribute on the same opening tag
    expect(html).toContain(
      'id="metric-modal" class="metric-modal" role="dialog" aria-modal="true" aria-labelledby="metric-modal-title" hidden',
    );
  });

  test("modal has role=dialog for accessibility", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('role="dialog"');
  });

  test("modal has close button", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('class="metric-modal-close"');
  });
});

describe("renderDashboardPage — info icons: approved copy", () => {
  test("Tasks Completed has the approved tooltip text", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain(
      'data-tooltip="Tasks that reached merged, done, deployed or released status in the selected period"',
    );
  });

  test("Total fixes has the approved tooltip text", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).toContain(
      'data-tooltip="Total simplifications applied automatically after implementation in the selected period; the five categories below add up to this"',
    );
  });

  test("Cycle time has the approved tooltip text", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain(
      'data-tooltip="Mean wall-clock hours per task from start to merge, over tasks with a positive duration"',
    );
  });

  test("ratio tiles state what is counted out of what", () => {
    const html = renderDashboardPage(PUBLIC_ON_OPTS);
    expect(html).toContain(
      'data-tooltip="Tasks that passed CI on the first try, out of tasks with a CI result in the selected period"',
    );
    expect(html).toContain(
      'data-tooltip="Merged Shipwright PRs that needed no patch cycle after review, out of merged Shipwright PRs that were reviewed"',
    );
  });
});

describe("renderDashboardPage — MG-1.2 clickable metric graphs", () => {
  test("includes modal container markup", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('id="metric-modal"');
    expect(html).toContain('class="metric-modal"');
    expect(html).toContain('id="metric-chart"');
    expect(html).toContain('class="metric-modal-close"');
  });

  test("KPI cards have data-metric attributes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    // Operations headline: only the trend-backed tiles are clickable
    expect(html).toContain('data-metric="tasks-completed"');
    expect(html).toContain('data-metric="shipwright-prs-merged"');
  });

  test("stat-row values have data-metric attributes", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    // CI fix attempts
    expect(html).toContain('data-metric="avg-fix-attempts"');
    // Simplify
    expect(html).toContain('data-metric="simplify-total"');
    // Removed with the Pipeline Queue section
    for (const metric of [
      "tasks-started",
      "tasks-blocked",
      "avg-cycle-time",
      "block-rate",
      "avg-review-findings",
    ]) {
      expect(html).not.toContain(`data-metric="${metric}"`);
    }
  });

  test("efficiency stat-blocks have data-metric attributes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="cycle-time"');
    expect(html).toContain('data-metric="avg-estimated-hours"');
    expect(html).not.toContain('data-metric="avg-actual-hours"');
    expect(html).not.toContain('data-metric="avg-retries"');
    expect(html).not.toContain('data-metric="avg-files-changed"');
  });

  test("simplify category bar-vals have data-metric attributes", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).toContain('data-metric="simplify-dry"');
    expect(html).toContain('data-metric="simplify-dead"');
    expect(html).toContain('data-metric="simplify-naming"');
    expect(html).toContain('data-metric="simplify-complexity"');
    expect(html).toContain('data-metric="simplify-consistency"');
  });

  test("Coverage metrics do NOT have data-metric attributes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).not.toContain('data-metric="coverage-reports"');
    expect(html).not.toContain('data-metric="coverage-delta"');
  });

  test("snapshot matches after MG-1.2 changes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toMatchSnapshot();
  });

  test("Quality tab snapshot", () => {
    expect(renderDashboardPage(QUALITY_OPTS)).toMatchSnapshot();
  });
});

describe("renderDashboardPage — adminBaseUrl cross-origin nav (local stack)", () => {
  test("admin nav links are absolute when adminBaseUrl is set", () => {
    const html = renderDashboardPage({
      userName: "Alice",
      adminBaseUrl: "http://localhost:3001",
    });
    expect(html).toContain('href="http://localhost:3001/admin/agents"');
    // TBF-1.1: the Tasks nav link no longer hardcodes ?state=ready.
    expect(html).toContain('href="http://localhost:3001/admin/tasks"');
    expect(html).toContain('href="http://localhost:3001/admin/prs"');
  });

  test("admin nav links stay relative when adminBaseUrl is omitted (prod default unchanged)", () => {
    const html = renderDashboardPage({ userName: "Alice" });
    expect(html).toContain('href="/admin/agents"');
    expect(html).not.toContain('href="http://localhost:3001/admin/agents"');
  });

  test("the Metrics link stays same-origin even when adminBaseUrl is set", () => {
    const html = renderDashboardPage({
      userName: "Alice",
      adminBaseUrl: "http://localhost:3001",
    });
    // Metrics points back at this service's own /dashboard, not the admin host.
    expect(html).toContain('href="/dashboard"');
  });
});

describe("renderDashboardPage — basePath", () => {
  test("sets window.__METRICS_BASE__ to the provided basePath", () => {
    const html = renderDashboardPage({ userName: "Alice", basePath: "/sw" });
    expect(html).toContain('window.__METRICS_BASE__ = "/sw";');
  });

  test("prefixes the stylesheet href with basePath", () => {
    const html = renderDashboardPage({ userName: "Alice", basePath: "/sw" });
    expect(html).toContain('href="/sw/dashboard/styles.css"');
  });

  test("prefixes the app script src with basePath", () => {
    const html = renderDashboardPage({ userName: "Alice", basePath: "/sw" });
    expect(html).toContain('src="/sw/dashboard/app.js"');
  });
});

describe("renderDashboardPage — cost efficiency removed", () => {
  for (const readOnly of [true, false]) {
    test(`readOnly: ${readOnly} renders no Cost Efficiency section or cost figure`, () => {
      const html = renderDashboardPage({ userName: "Alice", readOnly });
      expect(html).not.toContain("cost-efficiency");
      expect(html).not.toContain("Cost Efficiency");
      expect(html).not.toContain("model-mix");
      expect(html).not.toContain("Routed Cost");
      expect(html).not.toContain("All-Opus");
      expect(html).not.toMatch(/id="ce-/);
    });
  }

  test("readOnly page snapshot matches", () => {
    const html = renderDashboardPage(PUBLIC_OFF_OPTS);
    expect(html).toMatchSnapshot();
  });

  test("readOnly page with the Quality switch on snapshot matches", () => {
    expect(renderDashboardPage(PUBLIC_ON_OPTS)).toMatchSnapshot();
  });
});

describe("renderDashboardPage — PPL-1.2 readOnly variant", () => {
  const html = renderDashboardPage({ ...PUBLIC_ON_OPTS, isOwner: false });

  test("renders no Token Usage section", () => {
    expect(html).not.toContain("Token Usage");
    expect(html).not.toContain('id="token-agent-table"');
  });

  test("keeps the pipeline KPI cards", () => {
    expect(html).toContain("Tasks Completed");
    expect(html).toContain("CI First-Pass Rate");
    expect(html).toContain("Shipwright PRs Merged");
    expect(html).toContain("Clean first review");
  });

  test("keeps the pipeline metric panels", () => {
    expect(html).not.toContain("Pipeline Queue");
    expect(html).toContain("Pipeline Quality");
    expect(html).toContain("Feature Breakdown");
    expect(html).toContain("Trends");
  });
});

describe("renderDashboardPage — CPP-1.4 PR Commits panel", () => {
  test("includes PR Commits panel in the Pipeline Quality section", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).toContain("PR Commits");
  });

  test("PR Commits panel has a total stat-row with the correct id", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).toContain('id="pr-commits-total"');
  });

  test("PR Commits panel has breakdown bar-items for the four phases", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).toContain('id="bar-pr-commits-docs-refresh"');
    expect(html).toContain('id="bar-pr-commits-review-patch"');
    expect(html).toContain('id="bar-pr-commits-ci-fix"');
    expect(html).toContain('id="bar-pr-commits-implementation"');
  });

  test("PR Commits panel has bar-values for the four phases", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).toContain('id="val-pr-commits-docs-refresh"');
    expect(html).toContain('id="val-pr-commits-review-patch"');
    expect(html).toContain('id="val-pr-commits-ci-fix"');
    expect(html).toContain('id="val-pr-commits-implementation"');
  });

  test("PR Commits panel has no clickable metric affordance (no trend series)", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).not.toContain('data-metric="pr-commits');
  });

  test("PR Commits panel is peer to the CI fix attempts and Simplify panels in quality grid", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    const qualitySection = html.slice(
      html.indexOf('aria-label="Pipeline quality"'),
      html.indexOf('aria-label="Feature breakdown"'),
    );
    expect(qualitySection).toContain("CI Fix Attempts");
    expect(qualitySection).toContain("Simplify Fixes");
    expect(qualitySection).not.toContain("Coverage");
    expect(qualitySection).toContain("PR Commits");
  });
});

describe("renderDashboardPage — CVT-3.2 Coverage by repo section", () => {
  test("renders table, picker, trend canvas and empty state on the authenticated page", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('aria-label="Coverage by repo"');
    expect(html).toContain("Coverage by repo");
    expect(html).toContain('id="coverage-repo-table"');
    expect(html).toContain('id="coverage-tbody"');
    expect(html).toContain('id="coverage-repo-picker"');
    expect(html).toContain('id="coverage-repo-select"');
    expect(html).toContain('id="coverage-trend-chart"');
    expect(html).toContain('id="coverage-empty"');
  });

  test("empty state explains how a repo starts reporting", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain("POST /coverage-snapshots");
  });

  test("omits the section from the read-only public variant", () => {
    const html = renderDashboardPage({ userName: "Public", readOnly: true });
    expect(html).not.toContain("Coverage by repo");
    expect(html).not.toContain('id="coverage-trend-chart"');
    expect(html).not.toContain('id="coverage-repo-select"');
  });

  test("drops the per-task Coverage delta panel in both variants", () => {
    for (const readOnly of [false, true]) {
      const html = renderDashboardPage({ userName: "X", readOnly });
      expect(html).not.toContain('id="coverage-reports"');
      expect(html).not.toContain('id="coverage-delta"');
    }
  });
});

describe("renderDashboardPage — RDY-5.1 Readiness by repo section", () => {
  test("renders the repo list and empty state, with no headline or trend chart", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('aria-label="Readiness by repo"');
    expect(html).toContain("Readiness by repo");
    expect(html).toContain('id="readiness-list"');
    expect(html).toContain('id="readiness-empty"');
    expect(html).not.toContain("readiness-headline");
    expect(html).not.toContain("readiness-trend-chart");
    expect(html).not.toContain("Level 3+");
  });

  test("sits right after Coverage by repo", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html.indexOf("Coverage by repo")).toBeLessThan(
      html.indexOf("Readiness by repo"),
    );
  });

  test("empty state explains a repo starts reporting once agent-readiness runs", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain("agent-readiness");
  });

  test("omits the section from the read-only public variant", () => {
    const html = renderDashboardPage({ userName: "Public", readOnly: true });
    expect(html).not.toContain("Readiness by repo");
    expect(html).not.toContain('id="readiness-section"');
    expect(html).not.toContain('id="readiness-list"');
  });
});

describe("renderDashboardPage system crons tile (SCM-8.4)", () => {
  test("renders the section with table, meta and empty state for authenticated viewers", () => {
    const html = renderDashboardPage({ userName: "T" });
    expect(html).toContain('id="system-crons-section"');
    expect(html).toContain('id="system-crons-table"');
    expect(html).toContain('id="system-crons-tbody"');
    expect(html).toContain('id="system-crons-meta"');
    expect(html).toContain('id="system-crons-empty"');
  });

  test("has Fired, Tasks created and Outcome columns", () => {
    const html = renderDashboardPage({ userName: "T" });
    const from = html.indexOf('id="system-crons-table"');
    const head = html.slice(from, html.indexOf("</thead>", from));
    for (const col of ["Fired", "Tasks created", "Outcome"]) {
      expect(head).toContain(col);
    }
  });

  test("repo health renders a no-coverage line, omitted from the public page", () => {
    expect(renderDashboardPage({ userName: "T" })).toContain(
      'id="no-coverage-line"',
    );
    expect(
      renderDashboardPage({ userName: "T", readOnly: true }),
    ).not.toContain('id="no-coverage-line"');
  });

  test("is omitted from the read-only public variant", () => {
    const html = renderDashboardPage({ userName: "T", readOnly: true });
    expect(html).not.toContain('id="system-crons-section"');
  });

  test("exposes adminBaseUrl to app.js as window.__ADMIN_BASE__", () => {
    expect(
      renderDashboardPage({ userName: "T", adminBaseUrl: "http://a:3001" }),
    ).toContain('window.__ADMIN_BASE__ = "http://a:3001";');
    expect(renderDashboardPage({ userName: "T" })).toContain(
      'window.__ADMIN_BASE__ = "";',
    );
  });
});

describe("renderDashboardPage — viewer role flag (RDY-15.2)", () => {
  test("window.__IS_ADMIN__ is true for the admin audience only", () => {
    expect(renderDashboardPage({ userName: "T", audience: "admin" })).toContain(
      "window.__IS_ADMIN__ = true;",
    );
    expect(
      renderDashboardPage({ userName: "T", audience: "member" }),
    ).toContain("window.__IS_ADMIN__ = false;");
    expect(renderDashboardPage({ userName: "T", readOnly: true })).toContain(
      "window.__IS_ADMIN__ = false;",
    );
  });
});

describe("renderDashboardPage — light and dark theme", () => {
  test("sets data-theme in <head> before the stylesheet loads", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const boot = html.indexOf('setAttribute("data-theme"');
    expect(boot).toBeGreaterThan(-1);
    expect(boot).toBeLessThan(html.indexOf('rel="stylesheet"'));
    expect(boot).toBeLessThan(html.indexOf("</head>"));
  });

  test("boot script reads the saved choice, then the system preference", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain(`localStorage.getItem("${THEME_STORAGE_KEY}")`);
    expect(html).toContain("(prefers-color-scheme: dark)");
  });

  test("renders a toggle button that exposes its state", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain(
      '<button id="theme-toggle" class="theme-toggle" type="button" aria-pressed="false">Dark mode</button>',
    );
  });

  test("the public read-only page gets the toggle too", () => {
    const html = renderDashboardPage({ ...BASE_OPTS, readOnly: true });
    expect(html).toContain('id="theme-toggle"');
    expect(html).toContain('setAttribute("data-theme"');
  });

  test("declares support for both colour schemes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
  });
});

describe("renderDashboardPage — staged section markers", () => {
  const stagedKeys = (html: string) =>
    [...html.matchAll(/data-section="(\w+)"/g)].map((m) => m[1]);

  test("authenticated page stages every below-the-fold section with a placeholder and retry button", () => {
    const html = renderDashboardPage({ userName: "Alice" });
    expect(stagedKeys(html).sort()).toEqual(
      ["coverage", "mergedPrs", "readiness", "systemCrons"].sort(),
    );
    const retries = html.match(/<button type="button" class="section-retry"/g);
    expect(retries?.length).toBe(4);
    expect(html).toContain("--section-min-height:");
  });

  test("public page stages the same sections it renders (no admin-only ones)", () => {
    expect(stagedKeys(renderDashboardPage(PUBLIC_OFF_OPTS))).toEqual([
      "mergedPrs",
    ]);
    expect(stagedKeys(renderDashboardPage(PUBLIC_ON_OPTS)).sort()).toEqual(
      ["features", "mergedPrs"].sort(),
    );
  });

  test("the Quality tab stages the perfect-PR section, the feature table, the reviewers table and back to the plan", () => {
    expect(stagedKeys(renderDashboardPage(QUALITY_OPTS)).sort()).toEqual([
      "adherence",
      "blockedWork",
      "features",
      "perfectPr",
      "plan",
      "reviewers",
      "stages",
    ]);
  });

  test("summary KPIs, trends and summary-derived panels are not staged", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).not.toMatch(/aria-label="Trends"[^>]*data-section/);
    expect(html).not.toMatch(
      /aria-label="Key performance indicators"[^>]*data-section/,
    );
    expect(html).toContain('id="pipeline-quality-section"');
  });
});

describe("renderDashboardPage — navbar account selector", () => {
  const ACCOUNTS = [
    { id: "acct_1", name: "Acme" },
    { id: "acct_2", name: "Bolt <b>" },
  ];
  const ADMIN = {
    ...BASE_OPTS,
    isOwner: true,
    audience: "admin" as const,
    accounts: ACCOUNTS,
  };

  test("omits the selector when no accounts are supplied (pinned / member)", () => {
    const html = renderDashboardPage({ ...BASE_OPTS, isOwner: true });
    expect(html).not.toContain("account-select");
    expect(html).not.toContain("dashboard-account");
  });

  test("omits the selector in the read-only public variant", () => {
    const html = renderDashboardPage({
      ...BASE_OPTS,
      readOnly: true,
      accounts: ACCOUNTS,
    });
    expect(html).not.toContain("account-select");
  });

  test("renders the shared selector in the toolbar slot, All plus each account, escaped", () => {
    const html = renderDashboardPage(ADMIN);
    const slot = html.slice(html.indexOf("vos-toolbar-slot"));
    expect(slot).toContain('id="account-select"');
    expect(slot).toContain('<option value="all">All accounts</option>');
    expect(slot).toContain('<option value="acct_1">Acme</option>');
    expect(html).toContain("Bolt &lt;b&gt;");
    expect(html).not.toContain("Bolt <b>");
  });

  test("no inline picker markup remains in the page controls", () => {
    const html = renderDashboardPage(ADMIN);
    expect(html).not.toContain("account-picker");
    expect(html).not.toContain('aria-label="Account"');
  });

  test("the selector markup is exactly the shared renderAccountSelector output", () => {
    const html = renderDashboardPage(ADMIN);
    expect(html).toContain(renderAccountSelector({ accounts: ACCOUNTS }));
  });

  test("emits the resolved-account marker for a single resolved account", () => {
    const html = renderDashboardPage({ ...ADMIN, resolvedAccount: "acct_2" });
    expect(html).toContain(renderResolvedAccountMarker("acct_2"));
    expect(html).toContain('id="dashboard-account" data-account="acct_2"');
  });

  test("all accounts: no selector marker, dashboard marker says all", () => {
    const html = renderDashboardPage({ ...ADMIN, resolvedAccount: null });
    expect(html).not.toContain("data-resolved-account=");
    expect(html).toContain('id="dashboard-account" data-account="all"');
  });
});

describe("renderDashboardPage — corrected metric labels", () => {
  const RETIRED = [
    "Total gates",
    "Avg actual hours",
    "Avg retries",
    "Avg files changed",
    "shipwright_task_completed events",
    "CI Gates",
  ];

  test("retired labels do not appear in either variant", () => {
    for (const readOnly of [false, true]) {
      const html = renderDashboardPage({ userName: "X", readOnly });
      for (const label of RETIRED) {
        expect(html).not.toContain(label);
      }
    }
  });

  test("renders the corrected labels", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain("Cycle time (start to merge)");
  });

  test("ratio tiles render numerator and denominator slots", () => {
    const pub = renderDashboardPage(PUBLIC_ON_OPTS);
    expect(pub).toContain('id="kpi-ci-meta"');
    expect(pub).toContain('id="kpi-review-meta"');
  });

  test("Tasks Completed caption describes the real definition", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain("merged, done, deployed or released in the period");
  });
});

describe("renderDashboardPage — tab bar", () => {
  const TWO_TABS = [
    { id: "operations", label: "Operations" },
    { id: "delivery", label: "Delivery" },
  ];

  test("with two tabs renders a bar of links preserving account and range", () => {
    const html = renderDashboardPage({
      ...BASE_OPTS,
      tabs: TWO_TABS,
      range: "30d",
      accounts: [{ id: "acme", name: "Acme" }],
      resolvedAccount: "acme",
    });
    const bar = /<nav class="tab-bar"[^>]*>(.*?)<\/nav>/s.exec(html)?.[1] ?? "";
    const hrefs = [...bar.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([
      "/dashboard?tab=operations&amp;range=30d&amp;account=acme",
      "/dashboard?tab=delivery&amp;range=30d&amp;account=acme",
    ]);
    expect(bar).toContain('aria-current="page"');
  });

  test("with one tab no tab bar is present", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).not.toContain("tab-bar");
  });

  test("read-only (public) page never has a tab bar", () => {
    const html = renderDashboardPage({
      ...BASE_OPTS,
      readOnly: true,
      tabs: TWO_TABS,
    });
    expect(html).not.toContain('class="tab-bar"');
  });

  test("an unavailable active tab resolves to Operations", () => {
    const html = renderDashboardPage({
      ...BASE_OPTS,
      tabs: TWO_TABS,
      activeTab: "nope",
    });
    expect(html).toMatch(
      /class="tab-link active" href="[^"]*tab=operations[^"]*" aria-current/,
    );
  });

  test("range option marks the matching picker button active", () => {
    const html = renderDashboardPage({ ...BASE_OPTS, range: "90d" });
    expect(html).toContain('<button class="date-btn active" data-range="90d"');
  });
});

const tileCount = (html: string) =>
  (html.match(/class="kpi-card"/g) ?? []).length;

describe("renderDashboardPage — headline row", () => {
  test("operations headline has exactly four tiles with tooltips", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(tileCount(html)).toBe(4);
    for (const id of [
      "kpi-shipwright-prs",
      "kpi-merged-7d",
      "kpi-tasks",
      "kpi-cron-created",
      "kpi-cron-meta",
      "kpi-share",
      "kpi-share-meta",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    const grid = html.slice(
      html.indexOf('data-headline="operations"'),
      html.indexOf('data-row="speed"'),
    );
    expect((grid.match(/class="info-icon"/g) ?? []).length).toBe(4);
  });

  test("operations headline drops the CI first-pass and clean-review tiles", () => {
    const html = renderDashboardPage(BASE_OPTS);
    for (const id of ["kpi-ci-rate", "kpi-review-rate", "kpi-ci-meta"]) {
      expect(html).not.toContain(`id="${id}"`);
    }
    expect(html).not.toContain('data-metric="ci-first-pass"');
    expect(html).not.toContain('data-metric="clean-first-review"');
  });

  test("operations never renders the quality sections, switch on or off", () => {
    for (const opts of [
      BASE_OPTS,
      { ...BASE_OPTS, tabs: buildDashboardTabs(true) },
      { ...BASE_OPTS, tabs: buildDashboardTabs(true), activeTab: "operations" },
    ]) {
      const html = renderDashboardPage(opts);
      for (const gone of [
        'id="pipeline-quality-section"',
        'id="features-section"',
        'id="trends-chart"',
        'aria-label="Trends"',
        "Pipeline Quality",
        "Feature Breakdown",
      ]) {
        expect(html).not.toContain(gone);
      }
    }
  });

  test("Quality tab renders all three sections", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    for (const present of [
      'id="pipeline-quality-section"',
      'id="features-section"',
      'id="trends-chart"',
    ]) {
      expect(html).toContain(present);
    }
  });

  test("public headline has exactly two tiles and no quality sections with the switch off", () => {
    const html = renderDashboardPage(PUBLIC_OFF_OPTS);
    expect(tileCount(html)).toBe(2);
    for (const m of ["tasks-completed", "shipwright-prs-merged"]) {
      expect(html).toContain(`<div class="kpi-card" data-metric="${m}">`);
    }
    for (const gone of [
      'data-metric="ci-first-pass"',
      'data-metric="clean-first-review"',
      'id="pipeline-quality-section"',
      'id="features-section"',
      'id="trends-chart"',
    ]) {
      expect(html).not.toContain(gone);
    }
  });

  test("public headline has four tiles plus the three sections with the switch on", () => {
    const html = renderDashboardPage(PUBLIC_ON_OPTS);
    expect(tileCount(html)).toBe(4);
    for (const m of [
      "tasks-completed",
      "ci-first-pass",
      "shipwright-prs-merged",
      "clean-first-review",
    ]) {
      expect(html).toContain(`<div class="kpi-card" data-metric="${m}">`);
    }
    for (const id of ["kpi-cron-created", "kpi-share", "kpi-merged-7d"]) {
      expect(html).not.toContain(`id="${id}"`);
    }
    for (const sec of [
      "coverage-section",
      "readiness-section",
      "system-crons-section",
    ]) {
      expect(html).not.toContain(`id="${sec}"`);
    }
    for (const present of [
      'id="pipeline-quality-section"',
      'id="features-section"',
      'id="trends-chart"',
    ]) {
      expect(html).toContain(present);
    }
  });

  test("section order: headline, merged PRs, coverage, readiness, crons, efficiency", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const marks = [
      'aria-label="Key performance indicators"',
      'id="merged-prs-section"',
      'id="coverage-section"',
      'id="readiness-section"',
      'id="system-crons-section"',
      'aria-label="Efficiency"',
    ].map((m) => html.indexOf(m));
    expect(marks.every((i) => i >= 0)).toBe(true);
    expect([...marks].sort((a, b) => a - b)).toEqual(marks);
  });
});

describe("renderDashboardPage — speed and waiting row", () => {
  const row = (html: string) =>
    html.slice(
      html.indexOf('data-row="speed"'),
      html.indexOf('aria-label="Merged PRs by repo"'),
    );

  test("operations renders three tiles with tooltips after the headline", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const r = row(html);
    expect((r.match(/class="speed-card"/g) ?? []).length).toBe(3);
    for (const id of [
      "kpi-cycle-time",
      "kpi-merge-to-deployed",
      "kpi-merge-to-deployed-meta",
      "kpi-waiting",
    ]) {
      expect(r).toContain(`id="${id}"`);
    }
    expect((r.match(/class="info-icon"/g) ?? []).length).toBe(3);
    expect(html.indexOf('data-row="speed"')).toBeGreaterThan(
      html.indexOf('data-headline="operations"'),
    );
    // the headline keeps exactly four tiles
    expect(tileCount(html)).toBe(4);
  });

  test("waiting tile links to the sessions list and states the session-scoped limit", () => {
    const html = renderDashboardPage({
      ...BASE_OPTS,
      adminBaseUrl: "https://admin.example.com",
    });
    const r = row(html);
    expect(r).toContain('href="https://admin.example.com/admin/sessions"');
    expect(r).toContain("no session");
  });

  test("waiting tile link is relative without an admin base URL", () => {
    expect(row(renderDashboardPage(BASE_OPTS))).toContain(
      'href="/admin/sessions"',
    );
  });

  test("public surface has no speed row", () => {
    const html = renderDashboardPage({ ...BASE_OPTS, readOnly: true });
    expect(html).not.toContain('data-row="speed"');
    for (const id of [
      "kpi-cycle-time",
      "kpi-merge-to-deployed",
      "kpi-waiting",
    ]) {
      expect(html).not.toContain(`id="${id}"`);
    }
  });
});

describe("renderDashboardPage — export buttons", () => {
  const GROUPS = [
    "headline",
    "merged-prs",
    "system-crons",
    "coverage",
    "readiness",
  ];
  const buttons = (html: string) =>
    [
      ...html.matchAll(
        /<a class="export-btn" data-export="([^"]+)" href="([^"]+)"/g,
      ),
    ].map((m) => ({ group: m[1], href: m[2] }));

  test("each of the five groups has one button linking to its route and range", () => {
    const found = buttons(renderDashboardPage({ ...BASE_OPTS, range: "30d" }));
    expect(found.map((b) => b.group).sort()).toEqual([...GROUPS].sort());
    for (const b of found) {
      expect(b.href).toBe(`/metrics/export/${b.group}?preset=30d`);
    }
  });

  test("buttons carry the base path and a platform admin's account selection", () => {
    const accounts = [{ id: "acme", name: "Acme" }];
    const one = buttons(
      renderDashboardPage({
        ...BASE_OPTS,
        basePath: "/m",
        accounts,
        resolvedAccount: "acme",
      }),
    );
    expect(one).toHaveLength(5);
    expect(one[0].href).toContain("/m/metrics/export/");
    expect(one[0].href).toContain("accountId=acme");
    const all = buttons(
      renderDashboardPage({ ...BASE_OPTS, accounts, resolvedAccount: null }),
    );
    expect(all[0].href).toContain("accountId=all");
  });

  test("public dashboard contains no export button or export link", () => {
    const html = renderDashboardPage({ ...BASE_OPTS, readOnly: true });
    expect(html).not.toContain("export-btn");
    expect(html).not.toContain("/export/");
  });
});

describe("renderDashboardPage — Quality tab", () => {
  test("buildDashboardTabs offers Quality only when enabled", () => {
    expect(buildDashboardTabs(false).map((t) => t.id)).toEqual(["operations"]);
    expect(buildDashboardTabs(true)).toEqual([
      { id: "operations", label: "Operations" },
      { id: "quality", label: "Quality" },
    ]);
  });

  test("the bar has exactly two links and the Quality link is current", () => {
    const html = renderDashboardPage({
      ...BASE_OPTS,
      tabs: buildDashboardTabs(true),
      activeTab: "quality",
    });
    const bar = /<nav class="tab-bar"[^>]*>(.*?)<\/nav>/s.exec(html)?.[1] ?? "";
    expect([...bar.matchAll(/<a /g)]).toHaveLength(2);
    expect(bar).toMatch(/class="tab-link active"[^>]*>Quality</);
  });

  test("Quality renders its container and no Operations sections", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    expect(html).toContain('id="quality-tab"');
    expect(html).toContain('window.__ACTIVE_TAB__ = "quality"');
    for (const id of [
      "kpi-tasks",
      "merged-prs-section",
      "coverage-section",
      "readiness-section",
      "system-crons-section",
    ]) {
      expect(html).not.toContain(`id="${id}"`);
    }
  });

  test("Operations renders no Quality container", () => {
    const html = renderDashboardPage({
      ...BASE_OPTS,
      tabs: buildDashboardTabs(true),
    });
    expect(html).not.toContain('id="quality-tab"');
    expect(html).toContain('id="kpi-tasks"');
    expect(html).toContain('window.__ACTIVE_TAB__ = "operations"');
  });

  test("the public page never shows a bar or Quality content", () => {
    const html = renderDashboardPage({
      ...BASE_OPTS,
      readOnly: true,
      tabs: buildDashboardTabs(true),
      activeTab: "quality",
    });
    expect(html).not.toContain('class="tab-bar"');
    expect(html).not.toContain('id="quality-tab"');
  });
});

describe("renderDashboardPage — perfect-PR section", () => {
  const html = renderDashboardPage(QUALITY_OPTS);
  const start = html.indexOf('id="perfect-pr-section"');
  const section = html.slice(start, html.indexOf("</section>", start));

  test("is the first section on the Quality tab, above Pipeline Quality", () => {
    expect(start).toBeGreaterThan(-1);
    expect(start).toBeLessThan(html.indexOf('id="pipeline-quality-section"'));
    expect(start).toBeGreaterThan(html.indexOf('id="quality-tab"'));
  });

  test("has slots for the headline, parts, counts, strict figure and trend", () => {
    for (const id of [
      "perfect-pr-headline",
      "perfect-pr-parts-tbody",
      "perfect-pr-blank",
      "perfect-pr-closed",
      "perfect-pr-strict",
      "perfect-pr-strict-note",
      "perfect-pr-trend",
      "perfect-pr-trend-tbody",
    ]) {
      expect(section).toContain(`id="${id}"`);
    }
    expect(section).toContain("Not yet known");
  });

  test("has an export button for the perfect-PR export", () => {
    expect(section).toContain(
      '<a class="export-btn" data-export="quality/perfect-pr" href="/metrics/export/quality/perfect-pr?preset=',
    );
    expect(section).toContain('aria-label="Export perfect PRs as CSV"');
  });

  test("a failed section says not available and offers retry", () => {
    expect(section).toContain("data-section-error");
    expect(section).toContain("Perfect PR: not available.");
    expect(section).toContain("data-section-retry");
  });

  test("Operations and the public page have no perfect-PR section", () => {
    for (const opts of [PUBLIC_ON_OPTS, PUBLIC_OFF_OPTS]) {
      expect(renderDashboardPage(opts)).not.toContain("perfect-pr-section");
    }
    expect(
      renderDashboardPage({
        ...QUALITY_OPTS,
        tabs: undefined,
        activeTab: undefined,
      }),
    ).not.toContain("perfect-pr-section");
  });
});

describe("renderDashboardPage — blocked-work section", () => {
  const html = renderDashboardPage(QUALITY_OPTS);
  const start = html.indexOf('id="blocked-work-section"');
  const section = html.slice(start, html.indexOf("</section>", start));

  test("sits on the Quality tab directly after Perfect PR", () => {
    const perfect = html.indexOf('id="perfect-pr-section"');
    expect(start).toBeGreaterThan(perfect);
    expect(html.slice(perfect, start).match(/<section /g)?.length).toBe(1);
    expect(section).toContain(">Blocked work</h2>");
    expect(section).toContain('data-section="blockedWork"');
  });

  test("has slots for the headline, both charts, tables and the waiting line", () => {
    for (const id of [
      "blocked-work-blocks",
      "blocked-work-open",
      "blocked-work-named",
      "blocked-work-trend",
      "blocked-work-trend-tbody",
      "blocked-work-bars",
      "blocked-work-bars-tbody",
      "blocked-work-categories-tbody",
      "blocked-work-unnamed-tbody",
      "blocked-work-empty",
      "blocked-work-waiting",
    ]) {
      expect(section).toContain(`id="${id}"`);
    }
  });

  test("has slots for how the reasons arrived, with data tables", () => {
    for (const id of [
      "blocked-work-sources",
      "blocked-work-sources-tbody",
      "blocked-work-sources-note",
      "blocked-work-methods",
      "blocked-work-methods-tbody",
    ]) {
      expect(section).toContain(`id="${id}"`);
    }
    expect(section).toContain("How reasons arrived");
  });

  test("offers the kind filter with both selected and the measure switch", () => {
    expect(section).toContain('data-kind="" aria-pressed="true">Both<');
    expect(section).toContain('data-kind="task" aria-pressed="false">');
    expect(section).toContain('data-kind="pull_request" aria-pressed="false">');
    expect(section).toContain('data-measure="blocks" aria-pressed="true">');
    expect(section).toContain('data-measure="time" aria-pressed="false">');
  });

  test("has an export button and a not-available state with retry", () => {
    expect(section).toContain(
      '<a class="export-btn" data-export="quality/blocks" href="/metrics/export/quality/blocks?preset=',
    );
    expect(section).toContain("Blocked work: not available.");
    expect(section).toContain("data-section-retry");
  });

  test("Operations, the public page and a switched-off tab have no section", () => {
    for (const opts of [
      PUBLIC_ON_OPTS,
      PUBLIC_OFF_OPTS,
      { ...QUALITY_OPTS, activeTab: "operations" as const },
      { ...QUALITY_OPTS, tabs: undefined, activeTab: undefined },
    ]) {
      expect(renderDashboardPage(opts)).not.toContain("blocked-work-section");
    }
  });
});

describe("renderDashboardPage — stage cards", () => {
  const html = renderDashboardPage(QUALITY_OPTS);
  const start = html.indexOf('id="stages-section"');
  const section = html.slice(start, html.indexOf("</section>", start));

  test("the Quality tab renders the six stage cards", () => {
    expect(start).toBeGreaterThan(-1);
    for (const id of [
      "prd",
      "plan-session",
      "dev-task",
      "review",
      "patch",
      "ship",
    ]) {
      expect(section).toContain(`id="stage-card-${id}"`);
    }
    expect(section.match(/data-stage-card=/g)).toHaveLength(6);
  });

  test("every number has a tooltip and starts as not yet loaded", () => {
    const total = STAGE_CARDS.reduce((n, c) => n + c.numbers.length, 0);
    expect(section.match(/data-stage-value=/g)).toHaveLength(total);
    expect(section.match(/class="info-icon"/g)).toHaveLength(total);
    for (const n of STAGE_CARDS.flatMap((c) => c.numbers)) {
      expect(n.tip.length).toBeGreaterThan(0);
      expect(section).toContain(`data-stage-value="${n.key}"`);
    }
  });

  test("ratio tooltips state numerator and denominator", () => {
    const tip = (key: string) =>
      STAGE_CARDS.flatMap((c) => c.numbers).find((n) => n.key === key)?.tip;
    expect(tip("review.cleanFirstReview")).toContain("out of");
    expect(tip("devTask.zeroCiFixAttempts")).toContain("out of");
  });

  test("a failed section says not available and offers retry", () => {
    expect(section).toContain("Stage by stage is not available.");
    expect(section).toContain("data-section-retry");
  });

  test("Operations and the public page have no stage cards", () => {
    for (const opts of [PUBLIC_ON_OPTS, PUBLIC_OFF_OPTS]) {
      expect(renderDashboardPage(opts)).not.toContain("stages-section");
    }
  });
});

describe("renderDashboardPage — reviewers table", () => {
  test("has an export button for the reviewer findings export", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    const start = html.indexOf('id="reviewers-section"');
    const section = html.slice(start, html.indexOf("</section>", start));
    expect(section).toContain(
      '<a class="export-btn" data-export="quality/reviewers" href="/metrics/export/quality/reviewers?preset=',
    );
    expect(section).toContain('aria-label="Export reviewer findings as CSV"');
  });

  test("the Quality tab renders the reviewers table with its columns", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    const start = html.indexOf('id="reviewers-section"');
    expect(start).toBeGreaterThan(-1);
    const section = html.slice(start, html.indexOf("</section>", start));
    expect(section).toContain('id="reviewers-tbody"');
    for (const col of [
      "Reviewer",
      "Findings per pass",
      "Share upheld",
      "Caught alone",
      "Also raised by another",
      "Ran when configured",
    ]) {
      expect(section).toContain(col);
    }
    expect(section).toContain('id="reviewers-empty"');
  });

  test("a failed section says not available and offers retry", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    const start = html.indexOf('id="reviewers-section"');
    const section = html.slice(start, html.indexOf("</section>", start));
    expect(section).toContain("data-section-error");
    expect(section).toContain("not available");
    expect(section).toContain("data-section-retry");
  });

  test("Operations and the public page have no reviewers table", () => {
    for (const opts of [PUBLIC_ON_OPTS, PUBLIC_OFF_OPTS]) {
      expect(renderDashboardPage(opts)).not.toContain("reviewers-section");
    }
    expect(
      renderDashboardPage({
        ...QUALITY_OPTS,
        tabs: undefined,
        activeTab: undefined,
      }),
    ).not.toContain("reviewers-section");
  });
});

describe("renderDashboardPage — back to the plan", () => {
  const html = renderDashboardPage(QUALITY_OPTS);
  const section = html.slice(html.indexOf('id="plan-section"'));

  test("the Quality tab renders the three tables", () => {
    for (const id of [
      "plan-complexity-table",
      "plan-model-table",
      "plan-entry-point-table",
      "plan-plans-table",
      "plan-entry-point-tbody",
      "plan-complexity-tbody",
      "plan-model-tbody",
      "plan-plans-tbody",
    ]) {
      expect(section).toContain(`id="${id}"`);
    }
    expect(section).toContain("By planned complexity");
    expect(section).toContain("By planned model");
    expect(section).toContain("By starting point");
    expect(section).toContain("Plans that miss most");
  });

  test("the plans table has the stamp columns and share perfect", () => {
    const head = section.slice(section.indexOf('id="plan-plans-table"'));
    for (const col of [
      "Plan",
      "Plugin version",
      "Model",
      "Ran by",
      "Tasks",
      "Share perfect",
      "Edited after planning",
    ]) {
      expect(head).toContain(`<th>${col}`);
    }
  });

  test("a failed section reads not available and keeps a retry", () => {
    const err = section.slice(section.indexOf("data-section-error"));
    expect(err).toContain("Back to the plan is not available.");
    expect(err).toContain("data-section-retry");
  });

  test("Operations and the public page never render it", () => {
    expect(renderDashboardPage(BASE_OPTS)).not.toContain('id="plan-section"');
    expect(renderDashboardPage(PUBLIC_ON_OPTS)).not.toContain(
      'id="plan-section"',
    );
  });
});

describe("renderDashboardPage — back-to-the-plan export button", () => {
  test("the plan section has an export button for the plan export", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    const section = html.slice(html.indexOf('id="plan-section"'));
    expect(section).toContain(
      '<a class="export-btn" data-export="quality/plan" href="/metrics/export/quality/plan?preset=',
    );
    expect(section).toContain('aria-label="Export back to the plan as CSV"');
  });
});

describe("renderDashboardPage — adherence export button", () => {
  test("the adherence section has an export button for the adherence export", () => {
    const html = renderDashboardPage(QUALITY_OPTS);
    const section = html.slice(html.indexOf('id="adherence-section"'));
    expect(section).toContain(
      '<a class="export-btn" data-export="quality/adherence" href="/metrics/export/quality/adherence?preset=',
    );
    expect(section).toContain('aria-label="Export adherence as CSV"');
  });
});

describe("renderDashboardPage — adherence section", () => {
  const section = (html: string) => {
    const start = html.indexOf('id="adherence-section"');
    return start < 0
      ? ""
      : html.slice(start, html.indexOf("</section>", start));
  };

  test("the Quality tab renders one rate and one step table per command", () => {
    const s = section(renderDashboardPage(QUALITY_OPTS));
    expect(s.length).toBeGreaterThan(0);
    for (const command of ["dev-task", "review", "patch"]) {
      expect(s).toContain(`data-command="${command}"`);
      expect(s).toContain(`id="adherence-${command}-tbody"`);
      expect(s).toContain(`id="adherence-${command}-rate"`);
    }
    expect((s.match(/<table/g) ?? []).length).toBe(3);
    for (const col of ["Step", "Followed", "Skipped", "Unmeasured"]) {
      expect(s).toContain(col);
    }
  });

  test("each command has a hidden not-judged line, filled by the page script", () => {
    const s = section(renderDashboardPage(QUALITY_OPTS));
    for (const command of ["dev-task", "review", "patch"]) {
      expect(s).toMatch(
        new RegExp(
          `id="adherence-${command}-notjudged"[^>]*style="display:none"></p>`,
        ),
      );
    }
  });

  test("shows no skip reason column", () => {
    expect(section(renderDashboardPage(QUALITY_OPTS))).not.toMatch(/reason/i);
  });

  test("a failed section says not available and offers retry", () => {
    const s = section(renderDashboardPage(QUALITY_OPTS));
    expect(s).toContain("data-section-error");
    expect(s).toContain("Adherence: not available.");
    expect(s).toContain("data-section-retry");
  });

  test("Operations and the public page have no adherence section", () => {
    for (const opts of [PUBLIC_ON_OPTS, PUBLIC_OFF_OPTS]) {
      expect(renderDashboardPage(opts)).not.toContain("adherence-section");
    }
  });
});
