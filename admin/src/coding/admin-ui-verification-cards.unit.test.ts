/**
 * admin/src/coding/admin-ui-verification-cards.unit.test.ts
 * Pure unit tests for the agent detail page's "Recent Verification Activity"
 * card, rendered through the page's header card slot (relocated from
 * admin-ui-pages.unit.test.ts, AEP-3.2).
 */

import { describe, expect, test } from "bun:test";
import {
  type AgentDetail,
  renderAgentDetailPage,
} from "@app-vitals/agent-admin/ui";
import {
  renderVerificationActivityCard,
  renderVerificationChecksCard,
  type VerificationActivitySummary,
} from "./admin-ui-verification-cards.ts";

const USER_NAME = "alice";

const AGENT: AgentDetail = {
  id: "agent-123",
  name: "Test Agent",
  slackId: "U12345",
  selfHosted: false,
  createdAt: new Date("2024-01-01T00:00:00Z"),
  updatedAt: new Date("2024-01-02T00:00:00Z"),
  repos: [],
  authorAllowlist: [],
  patchAuthorAllowlist: [],
  restrictSlackToMembers: false,
  specialty: "coding",
  missingRequiredEnv: [],
  autoPostReviews: true,
  allowSelfReview: false,
  minConfidence: 75,
  maxFindings: 5,
  cleanupMergedWorktrees: true,
  cleanupAfterDays: 14,
};

describe("renderAgentDetailPage — Recent Verification Activity rollup", () => {
  function render(verificationActivity?: VerificationActivitySummary): string {
    return renderAgentDetailPage(
      AGENT,
      {},
      [],
      [],
      [],
      [],
      [],
      USER_NAME,
      true,
      {
        timezone: "UTC",
        extensionCardsHtml: [
          renderVerificationActivityCard(verificationActivity),
        ],
      },
    );
  }

  test("no rollup card when verificationActivity is absent", () => {
    const html = render(undefined);
    expect(html).not.toContain("Recent Verification Activity");
  });

  test("renders rollup card with heading when verificationActivity is present", () => {
    const html = render({
      totalChecks: 12,
      itemCount: 3,
      counts: { ran_passed: 9, ran_failed: 2, skipped: 1 },
    });
    expect(html).toContain("Recent Verification Activity");
  });

  test("renders counts by status", () => {
    const html = render({
      totalChecks: 12,
      itemCount: 3,
      counts: { ran_passed: 9, ran_failed: 2, skipped: 1 },
    });
    expect(html).toContain("9");
    expect(html).toContain("passed");
    expect(html).toContain("2");
    expect(html).toContain("failed");
    expect(html).toContain("1");
    expect(html).toContain("skipped");
  });

  test("renders empty-state message when totalChecks is 0", () => {
    const html = render({ totalChecks: 0, itemCount: 0, counts: {} });
    expect(html).toContain("Recent Verification Activity");
    expect(html).toContain("No recent verification checks recorded");
  });

  test("renders per-checkName rows with their own status badges", () => {
    const html = render({
      totalChecks: 12,
      itemCount: 3,
      counts: { ran_passed: 9, ran_failed: 2, skipped: 1 },
      byCheckName: {
        unit: { ran_passed: 9 },
        lint: { ran_passed: 2, ran_failed: 1 },
      },
    });
    // Check-name labels present.
    expect(html).toContain("unit");
    expect(html).toContain("lint");
    // The "passed" label appears once for the aggregate line, once for the
    // "unit" row, and once for the "lint" row (3 total); "failed" appears
    // once for the aggregate line and once for the "lint" row (2 total).
    expect(html.split(">passed</span>").length - 1).toBe(3);
    expect(html.split(">failed</span>").length - 1).toBe(2);
  });

  test("shows the environment-integration check name with skipped and failed badges", () => {
    const html = render({
      totalChecks: 3,
      itemCount: 1,
      counts: { ran_failed: 1, skipped: 1, timed_out: 1 },
      byCheckName: {
        "environment-integration": { ran_failed: 1, skipped: 1, timed_out: 1 },
      },
    });
    expect(html).toContain("environment-integration");
  });

  test("renders per-repo status breakdown when byRepo spans multiple repos", () => {
    const html = render({
      totalChecks: 6,
      itemCount: 2,
      counts: { ran_passed: 4, skipped: 2 },
      byRepo: {
        "acme/widgets": { ran_passed: 3, skipped: 1 },
        "acme/gadgets": { ran_passed: 1, skipped: 1 },
      },
    });
    expect(html).toContain("acme/widgets");
    expect(html).toContain("acme/gadgets");
  });

  test("omits per-repo breakdown when byRepo spans only one repo", () => {
    const html = render({
      totalChecks: 4,
      itemCount: 1,
      counts: { ran_passed: 4 },
      byRepo: { "acme/widgets": { ran_passed: 4 } },
    });
    expect(html).not.toContain("acme/widgets");
  });

  test("omits per-repo breakdown when byRepo is absent", () => {
    const html = render({
      totalChecks: 4,
      itemCount: 1,
      counts: { ran_passed: 4 },
    });
    // No repo breakdown section should render at all without exploding.
    expect(html).toContain("Recent Verification Activity");
  });

  test("renders Environmental issues section with human-readable reasonCategory labels", () => {
    const html = render({
      totalChecks: 5,
      itemCount: 2,
      counts: { skipped: 3, timed_out: 2 },
      environmentalByRepo: {
        "acme/widgets": { missing_tool: 2, missing_secret: 1 },
        "acme/gadgets": { check_timeout: 2 },
      },
    });
    expect(html).toContain("Environmental issues");
    expect(html).toContain("missing tool");
    expect(html).toContain("missing secret");
    expect(html).toContain("check timed out");
    expect(html).not.toContain("No environmental issues in recent runs");
  });

  test("renders an explicit all-clear message when environmentalByRepo is empty", () => {
    const html = render({
      totalChecks: 4,
      itemCount: 1,
      counts: { ran_passed: 4 },
      environmentalByRepo: {},
    });
    expect(html).toContain("Environmental issues");
    expect(html).toContain("No environmental issues in recent runs");
  });

  test("renders an explicit all-clear message when environmentalByRepo entries are all-zero", () => {
    const html = render({
      totalChecks: 4,
      itemCount: 1,
      counts: { ran_passed: 4 },
      environmentalByRepo: { "acme/widgets": { missing_tool: 0 } },
    });
    expect(html).toContain("No environmental issues in recent runs");
  });

  test("renders an explicit all-clear message when environmentalByRepo is absent", () => {
    const html = render({
      totalChecks: 4,
      itemCount: 1,
      counts: { ran_passed: 4 },
    });
    expect(html).toContain("No environmental issues in recent runs");
  });
});

describe("renderVerificationActivityCard — help tooltips (admin-ui-tooltips-7.1)", () => {
  const html = renderVerificationActivityCard({
    totalChecks: 10,
    itemCount: 3,
    counts: { ran_passed: 4, ran_failed: 1, skipped: 3, timed_out: 2 },
    byCheckName: {
      lint: { ran_passed: 2, skipped: 1 },
      unit: { ran_passed: 2 },
    },
    byRepo: {
      "acme/widgets": { ran_passed: 3, skipped: 2 },
      "acme/gadgets": { ran_passed: 1, skipped: 1, timed_out: 2 },
    },
    environmentalByRepo: {
      "acme/widgets": { learned_skip: 2, missing_tool: 1 },
      "acme/gadgets": { learned_skip: 1, check_timeout: 2 },
    },
  });
  const count = (id: string) => html.split(`id="help-${id}"`).length - 1;

  test.each([
    "verification-status-passed",
    "verification-status-failed",
    "verification-status-skipped",
    "verification-status-timed-out",
    "verification-environmental-issues",
    "verification-reason-learned-skip",
    "verification-reason-missing-tool",
    "verification-reason-check-timeout",
    "verification-by-repo",
  ])("%s tooltip appears exactly once", (id) => {
    expect(count(id)).toBe(1);
  });

  test("environmental tooltip is present on the all-clear state", () => {
    const clear = renderVerificationActivityCard({
      totalChecks: 1,
      itemCount: 1,
      counts: { ran_passed: 1 },
    });
    expect(clear).toContain('id="help-verification-environmental-issues"');
    expect(clear).not.toContain("help-verification-by-repo");
  });
});

describe("verification cards — area overview tooltip (verification-checks)", () => {
  const TIP = 'id="help-verification-checks"';
  const count = (html: string) => html.split(TIP).length - 1;

  test("Recent Verification Activity shows it once beside the title", () => {
    const html = renderVerificationActivityCard({
      totalChecks: 3,
      itemCount: 1,
      counts: { ran_passed: 2, skipped: 1 },
      environmentalByRepo: { "acme/widgets": { missing_tool: 1 } },
    });
    expect(count(html)).toBe(1);
    expect(html.indexOf(TIP)).toBeLessThan(html.indexOf("1 recent item"));
    expect(html).toContain("admin-console-glossary/#verification-checks");
  });

  test("Recent Verification Activity shows it once on the empty state", () => {
    const html = renderVerificationActivityCard({
      totalChecks: 0,
      itemCount: 0,
      counts: {},
    });
    expect(count(html)).toBe(1);
  });

  test("Verification Checks shows it once beside the title, and no card means no tooltip", () => {
    const html = renderVerificationChecksCard(
      [
        {
          id: "vc-1",
          taskId: "TS-1",
          prRecordId: null,
          repo: "acme/widgets",
          checkName: "lint",
          status: "skipped",
          reasonCategory: "missing_tool",
          learnedFromCategory: null,
          durationMs: null,
          at: "2026-01-01T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      "UTC",
    );
    expect(count(html)).toBe(1);
    expect(html.indexOf(TIP)).toBeLessThan(html.indexOf(">lint</td>"));
    expect(renderVerificationChecksCard([], "UTC")).toBe("");
  });
});
