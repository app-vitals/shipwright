/**
 * metrics/src/dashboard/dashboard-page.test.ts
 * Snapshot tests for renderDashboardPage.
 *
 * To regenerate snapshots after intentional template changes:
 *   bun test --update-snapshots metrics/src/dashboard/dashboard-page.test.ts
 */

import { describe, expect, test } from "bun:test";
import {
  renderAccountSelector,
  renderResolvedAccountMarker,
} from "../../../admin/src/coding/account-selector-ui.ts";
import {
  type DashboardPageOptions,
  renderDashboardPage,
  THEME_STORAGE_KEY,
} from "./dashboard-page.ts";

const BASE_OPTS: DashboardPageOptions = {
  userName: "Alice",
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
    expect(html).toContain("CI First-Pass Rate");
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

  test("includes feature breakdown table", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain("Feature Breakdown");
    expect(html).toContain("features-table");
  });
});

describe("renderDashboardPage — Token Usage section", () => {
  test("includes Token Usage section heading", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain("Token Usage");
  });

  test("includes token KPI card elements", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('id="token-input"');
    expect(html).toContain('id="token-output"');
    expect(html).toContain('id="token-cache"');
  });

  test("does not include session type breakdown table", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).not.toContain('id="token-session-table"');
    expect(html).not.toContain('id="token-session-tbody"');
  });

  test("includes agent breakdown table", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('id="token-agent-table"');
    expect(html).toContain('id="token-agent-tbody"');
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
    const html = renderDashboardPage(BASE_OPTS);
    const qualitySection = html.slice(
      html.indexOf('aria-label="Pipeline quality"'),
      html.indexOf('aria-label="Feature breakdown"'),
    );
    expect(qualitySection).toContain('class="info-icon"');
  });

  test("Feature Breakdown section has at least one info icon", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const featuresSection = html.slice(
      html.indexOf('aria-label="Feature breakdown"'),
      html.indexOf('aria-label="Efficiency"'),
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
  test("ci-gates stat-row has data-metric attribute", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="ci-gates"');
  });

  test("simplify-total stat-row has data-metric attribute", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="simplify-total"');
  });

  test("avg-actual-hours efficiency stat-block has data-metric attribute", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="avg-actual-hours"');
  });

  test("ci-first-pass-count stat-row has data-metric attribute", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="ci-first-pass-count"');
  });

  test("avg-fix-attempts stat-row has data-metric attribute", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="avg-fix-attempts"');
  });

  test("simplify bar-items have data-metric attributes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="simplify-dry"');
    expect(html).toContain('data-metric="simplify-dead"');
    expect(html).toContain('data-metric="simplify-naming"');
    expect(html).toContain('data-metric="simplify-complexity"');
    expect(html).toContain('data-metric="simplify-consistency"');
  });

  test("reviews-total and reviews-ship-it stat-rows have data-metric attributes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="reviews-total"');
    expect(html).toContain('data-metric="reviews-ship-it"');
  });

  test("review-iterations stat-row is labeled honestly as an iteration proxy", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="review-iterations"');
    expect(html).toContain("Review Iterations");
    const iterationsRow = html
      .split('data-metric="review-iterations"')[1]
      ?.split("</div>")[0];
    expect(iterationsRow).not.toContain("Findings");
  });

  test("efficiency stat-blocks have data-metric attributes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="avg-estimated-hours"');
    expect(html).toContain('data-metric="avg-retries"');
    expect(html).toContain('data-metric="avg-files-changed"');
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
      'data-tooltip="Total tasks shipped as merged PRs in the selected period"',
    );
  });

  test("Total fixes has the approved tooltip text", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain(
      'data-tooltip="Code simplifications applied automatically after implementation"',
    );
  });

  test("Avg actual hours has the approved tooltip text", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain(
      'data-tooltip="Mean wall-clock hours per task from start to PR merge"',
    );
  });
});

describe("renderDashboardPage — TK-1.1 token table columns", () => {
  test("agent table does not have Input or Output column headers (replaced by Cron/DM)", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const tokenSection = html.slice(
      html.indexOf('aria-label="Token usage"'),
      html.indexOf('aria-label="Feature breakdown"'),
    );
    const agentTable = tokenSection.slice(
      tokenSection.indexOf('id="token-agent-table"'),
    );
    expect(agentTable).not.toContain("<th>Input</th>");
    expect(agentTable).not.toContain("<th>Output</th>");
  });

  test("agent table Total column is labeled 'Total' not 'Total Tokens'", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const tokenSection = html.slice(
      html.indexOf('aria-label="Token usage"'),
      html.indexOf('aria-label="Feature breakdown"'),
    );
    const agentTable = tokenSection.slice(
      tokenSection.indexOf('id="token-agent-table"'),
    );
    expect(agentTable).not.toContain("<th>Total Tokens</th>");
    expect(agentTable).toContain("<th>Total</th>");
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
    // Overview KPI cards
    expect(html).toContain('data-metric="tasks-completed"');
    expect(html).toContain('data-metric="ci-first-pass"');
    expect(html).toContain('data-metric="shipwright-prs-merged"');
    expect(html).toContain('data-metric="review-ship-it"');
  });

  test("stat-row values have data-metric attributes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    // CI Gates
    expect(html).toContain('data-metric="ci-gates"');
    expect(html).toContain('data-metric="ci-first-pass-count"');
    expect(html).toContain('data-metric="avg-fix-attempts"');
    // Reviews
    expect(html).toContain('data-metric="reviews-total"');
    expect(html).toContain('data-metric="reviews-ship-it"');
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
    expect(html).toContain('data-metric="avg-actual-hours"');
    expect(html).toContain('data-metric="avg-estimated-hours"');
    expect(html).toContain('data-metric="avg-retries"');
    expect(html).toContain('data-metric="avg-files-changed"');
  });

  test("token KPI cards have data-metric attributes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="token-input"');
    expect(html).toContain('data-metric="token-output"');
    expect(html).toContain('data-metric="token-cache"');
  });

  test("simplify category bar-vals have data-metric attributes", () => {
    const html = renderDashboardPage(BASE_OPTS);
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
});

describe("renderDashboardPage — CCT-2.2 cost KPI and table columns", () => {
  test("Total Cost KPI card heading is present", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain("Total Cost");
  });

  test("session type table is absent (removed in ATB-2.2)", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).not.toContain('id="token-session-table"');
  });

  test("agent table has Cost ($) column header", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const tokenStart = html.indexOf('aria-label="Token usage"');
    const tokenEnd = html.indexOf("</section>", tokenStart);
    const tokenSection = html.slice(tokenStart, tokenEnd);
    const agentTable = tokenSection.slice(
      tokenSection.indexOf('id="token-agent-table"'),
    );
    expect(agentTable).toContain("<th>Cost ($)</th>");
  });

  test("Total Cost KPI card has id token-cost", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('id="token-cost"');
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

describe("renderDashboardPage — ATB-2.2 hierarchical token breakdown", () => {
  test("By Session Type panel is removed", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).not.toContain("By Session Type");
  });

  test("agent table has Agent Cron DM/Mention Total Cost columns", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const tokenStart = html.indexOf('aria-label="Token usage"');
    const tokenEnd = html.indexOf("</section>", tokenStart);
    const tokenSection = html.slice(tokenStart, tokenEnd);
    const agentTable = tokenSection.slice(
      tokenSection.indexOf('id="token-agent-table"'),
    );
    expect(agentTable).toContain("<th>Agent</th>");
    expect(agentTable).toContain("<th>Cron</th>");
    expect(agentTable).toContain("<th>DM/Mention</th>");
    expect(agentTable).toContain("<th>Total</th>");
    expect(agentTable).toContain("<th>Cost ($)</th>");
  });
});

describe("renderDashboardPage — TK-1.2 token trends chart", () => {
  test("includes token trends chart canvas in Token Usage section", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('id="token-trends-chart"');
  });

  test("includes token trends toggle button for Input", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-token-series="input"');
  });

  test("includes token trends toggle button for Output", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-token-series="output"');
  });

  test("includes token trends toggle button for Total", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-token-series="total"');
  });

  test("includes token trends toggle button for All", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-token-series="all"');
  });

  test("token trends chart container is inside the Token Usage section", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const tokenStart = html.indexOf('aria-label="Token usage"');
    const tokenEnd = html.indexOf("</section>", tokenStart);
    const tokenSection = html.slice(tokenStart, tokenEnd);
    expect(tokenSection).toContain('id="token-trends-chart"');
  });

  test("token trends toggle buttons are inside the Token Usage section", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const tokenStart = html.indexOf('aria-label="Token usage"');
    const tokenEnd = html.indexOf("</section>", tokenStart);
    const tokenSection = html.slice(tokenStart, tokenEnd);
    expect(tokenSection).toContain('data-token-series="input"');
    expect(tokenSection).toContain('data-token-series="output"');
    expect(tokenSection).toContain('data-token-series="total"');
    expect(tokenSection).toContain('data-token-series="all"');
  });

  test("snapshot matches after TK-1.2 changes", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toMatchSnapshot();
  });
});

describe("renderDashboardPage — PCE-1.4 Cost Efficiency card", () => {
  test("renders Cost Efficiency section when readOnly: true", () => {
    const html = renderDashboardPage({ userName: "Public", readOnly: true });
    expect(html).toContain('id="cost-efficiency-section"');
    expect(html).toContain("Cost Efficiency");
  });

  test("does NOT render Cost Efficiency section when readOnly: false (default)", () => {
    const html = renderDashboardPage({ userName: "Alice" });
    expect(html).not.toContain('id="cost-efficiency-section"');
  });

  test("does NOT render Cost Efficiency section when readOnly is explicitly false", () => {
    const html = renderDashboardPage({ userName: "Alice", readOnly: false });
    expect(html).not.toContain('id="cost-efficiency-section"');
  });

  test("Cost Efficiency section contains model-mix bar", () => {
    const html = renderDashboardPage({ userName: "Public", readOnly: true });
    expect(html).toContain('class="model-mix-bar"');
  });

  test("Cost Efficiency section contains savings line elements", () => {
    const html = renderDashboardPage({ userName: "Public", readOnly: true });
    expect(html).toContain('id="ce-savings-line"');
  });

  test("Cost Efficiency section contains the static caveat", () => {
    const html = renderDashboardPage({ userName: "Public", readOnly: true });
    expect(html).toContain("all-Opus assumes identical token counts");
  });

  test("readOnly page snapshot matches", () => {
    const html = renderDashboardPage({ userName: "Public", readOnly: true });
    expect(html).toMatchSnapshot();
  });
});

describe("renderDashboardPage — PPL-1.2 readOnly variant", () => {
  const html = renderDashboardPage({
    userName: "Public",
    isOwner: false,
    readOnly: true,
  });

  test("omits the Token Usage section and by-agent table", () => {
    expect(html).not.toContain("Token Usage");
    expect(html).not.toContain('id="token-agent-table"');
    expect(html).not.toContain('id="token-input"');
  });

  test("keeps the pipeline KPI cards", () => {
    expect(html).toContain("Tasks Completed");
    expect(html).toContain("CI First-Pass Rate");
    expect(html).toContain("Shipwright PRs Merged");
    expect(html).toContain("Review SHIP IT Rate");
  });

  test("keeps the pipeline metric panels", () => {
    expect(html).not.toContain("Pipeline Queue");
    expect(html).toContain("Pipeline Quality");
    expect(html).toContain("Feature Breakdown");
    expect(html).toContain("Trends");
  });

  test("default (readOnly unset) still renders the Token Usage section", () => {
    const full = renderDashboardPage(BASE_OPTS);
    expect(full).toContain("Token Usage");
    expect(full).toContain('id="token-agent-table"');
  });
});

describe("renderDashboardPage — CPP-1.4 PR Commits panel", () => {
  test("includes PR Commits panel in the Pipeline Quality section", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain("PR Commits");
  });

  test("PR Commits panel has a total stat-row with the correct id", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('id="pr-commits-total"');
  });

  test("PR Commits panel has breakdown bar-items for the four phases", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('id="bar-pr-commits-docs-refresh"');
    expect(html).toContain('id="bar-pr-commits-review-patch"');
    expect(html).toContain('id="bar-pr-commits-ci-fix"');
    expect(html).toContain('id="bar-pr-commits-implementation"');
  });

  test("PR Commits panel has bar-values for the four phases", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('id="val-pr-commits-docs-refresh"');
    expect(html).toContain('id="val-pr-commits-review-patch"');
    expect(html).toContain('id="val-pr-commits-ci-fix"');
    expect(html).toContain('id="val-pr-commits-implementation"');
  });

  test("PR Commits panel has data-metric attribute on bar-items", () => {
    const html = renderDashboardPage(BASE_OPTS);
    expect(html).toContain('data-metric="pr-commits-docs-refresh"');
    expect(html).toContain('data-metric="pr-commits-review-patch"');
    expect(html).toContain('data-metric="pr-commits-ci-fix"');
    expect(html).toContain('data-metric="pr-commits-implementation"');
  });

  test("PR Commits panel is peer to CI Gates, Simplify, Reviews, Coverage in quality grid", () => {
    const html = renderDashboardPage(BASE_OPTS);
    const qualitySection = html.slice(
      html.indexOf('aria-label="Pipeline quality"'),
      html.indexOf('aria-label="Feature breakdown"'),
    );
    expect(qualitySection).toContain("CI Gates");
    expect(qualitySection).toContain("Simplify Fixes");
    expect(qualitySection).toContain("Reviews");
    expect(qualitySection).toContain("Coverage");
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

  test("keeps the existing per-task Coverage delta panel in both variants", () => {
    for (const readOnly of [false, true]) {
      const html = renderDashboardPage({ userName: "X", readOnly });
      expect(html).toContain('id="coverage-reports"');
      expect(html).toContain('id="coverage-delta"');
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
      [
        "coverage",
        "features",
        "mergedPrs",
        "readiness",
        "systemCrons",
        "tokens",
      ].sort(),
    );
    const retries = html.match(/<button type="button" class="section-retry"/g);
    expect(retries?.length).toBe(6);
    expect(html).toContain("--section-min-height:");
  });

  test("public page stages the same sections it renders (cost efficiency, no admin-only ones)", () => {
    const html = renderDashboardPage({ userName: "Public", readOnly: true });
    expect(stagedKeys(html).sort()).toEqual(
      ["costEfficiency", "features", "mergedPrs"].sort(),
    );
  });

  test("summary KPIs, trends and summary-derived panels are not staged", () => {
    const html = renderDashboardPage({ userName: "Alice" });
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
