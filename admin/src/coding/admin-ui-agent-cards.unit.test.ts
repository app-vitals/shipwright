/**
 * admin/src/coding/admin-ui-agent-cards.unit.test.ts
 * Pure unit tests for the coding extension's agent detail cards
 * (relocated from admin-ui-pages.unit.test.ts, AEP-3.2).
 */

import { describe, expect, test } from "bun:test";
import {
  type CodingAgentDetailCardDeps,
  codingAgentDetailCards,
  renderGitHubInstallationsCard,
  renderPhaseMethodologyCard,
} from "./admin-ui-agent-cards.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";

// ─── renderGitHubInstallationsCard (MGI-4.3) ─────────────────────────────────

describe("renderGitHubInstallationsCard", () => {
  const NOW = new Date("2026-01-15T12:00:00.000Z");
  const FRESH = new Date("2026-01-15T11:30:00.000Z");

  test("omitted when there is no snapshot", () => {
    expect(renderGitHubInstallationsCard(null, NOW, "UTC")).toBe("");
    expect(renderGitHubInstallationsCard(undefined, NOW, "UTC")).toBe("");
  });

  test("renders in-scope, not-in-scope, pinned and broken states with last error", () => {
    const html = renderGitHubInstallationsCard(
      {
        reportedAt: FRESH,
        installations: [
          { owner: "in-org", installationId: 1, state: "ok" },
          { owner: "other-org", installationId: 2, state: "not_in_scope" },
          { owner: "pin-org", installationId: 3, state: "pinned" },
          {
            owner: "bad-org",
            installationId: 4,
            state: "broken",
            lastError: "installation token mint rejected",
          },
        ],
      },
      NOW,
      "UTC",
    );
    expect(html).toContain("in scope");
    expect(html).toContain("discovered, not in scope");
    expect(html).toContain("pinned");
    expect(html).toContain("broken");
    expect(html).toContain("installation token mint rejected");
    expect(html).not.toContain("Stale");
  });

  test("renders an empty state when the snapshot has no installations", () => {
    const html = renderGitHubInstallationsCard(
      { reportedAt: FRESH, installations: [] },
      NOW,
      "UTC",
    );
    expect(html).toContain("No installations reported");
  });

  test("warns when reportedAt is older than 90 minutes, not at exactly 90", () => {
    const stale = renderGitHubInstallationsCard(
      {
        reportedAt: new Date(NOW.getTime() - 91 * 60 * 1000),
        installations: [],
      },
      NOW,
      "UTC",
    );
    expect(stale).toContain("Stale");
    const edge = renderGitHubInstallationsCard(
      {
        reportedAt: new Date(NOW.getTime() - 90 * 60 * 1000),
        installations: [],
      },
      NOW,
      "UTC",
    );
    expect(edge).not.toContain("Stale");
  });

  test("escapes owner and error text", () => {
    const html = renderGitHubInstallationsCard(
      {
        reportedAt: FRESH,
        installations: [
          {
            owner: "<script>x</script>",
            installationId: 1,
            state: "broken",
            lastError: "<b>boom</b>",
          },
        ],
      },
      NOW,
      "UTC",
    );
    expect(html).not.toContain("<script>x");
    expect(html).not.toContain("<b>boom");
  });
});

// ─── verification-activity card account scope (SSP-6.8) ─────────────────────

describe("codingAgentDetailCards — verification-activity account scope", () => {
  /** Renders the verification-activity slot for a caller and returns the accountId each check fetch was scoped to. */
  async function rollupAccountIds(
    ctx: { isAdmin: boolean; accountId: string | null },
  ): Promise<(string | undefined)[]> {
    const scoped: (string | undefined)[] = [];
    const slot = codingAgentDetailCards({
      agentCronRunService: {
        listForAgent: async () => ({
          items: [{ itemType: "task", itemId: "T-1" }],
          total: 1,
          limit: 20,
          offset: 0,
        }),
      } as unknown as CodingAgentDetailCardDeps["agentCronRunService"],
      agentPhaseMethodologyService: { list: async () => [] },
      fetchVerificationChecks: async (_params, accountId) => {
        scoped.push(accountId);
        return { checks: [], total: 0 };
      },
    }).find((s) => s.name === "verification-activity");
    if (!slot) throw new Error("verification-activity slot missing");
    await slot.render({
      agentId: "agt-b",
      userEmail: "someone@example.com",
      timezone: "UTC",
      ...ctx,
    });
    return scoped;
  }

  test("an admin's rollup reads only the agent's own account, not every account", async () => {
    expect(
      await rollupAccountIds({ isAdmin: true, accountId: "acct-b" }),
    ).toEqual(["acct-b"]);
  });

  test("an admin's rollup for an unassigned agent reads the default account", async () => {
    expect(
      await rollupAccountIds({ isAdmin: true, accountId: null }),
    ).toEqual([DEFAULT_ACCOUNT_ID]);
  });

  test("a non-admin's rollup reads the agent's own account", async () => {
    expect(
      await rollupAccountIds({ isAdmin: false, accountId: "acct-b" }),
    ).toEqual(["acct-b"]);
  });
});

describe("agent card help tooltips (admin-ui-tooltips-8.1)", () => {
  test("GitHub Installations card outputs a tooltip for each state once", () => {
    const html = renderGitHubInstallationsCard(
      {
        reportedAt: new Date("2026-01-15T11:30:00.000Z"),
        installations: [
          { owner: "a", installationId: 1, state: "ok" },
          { owner: "b", installationId: 2, state: "ok" },
        ],
      },
      new Date("2026-01-15T12:00:00.000Z"),
      "UTC",
    );
    for (const id of [
      "github-installation-in-scope",
      "github-installation-not-in-scope",
      "github-installation-broken",
      "github-installation-pinned",
    ]) {
      expect(html.split(`id="help-${id}"`).length - 1).toBe(1);
    }
  });

  test("Phase Methodology card outputs Phase and Subagent Type tooltips once", () => {
    const html = renderPhaseMethodologyCard("agent-1", []);
    for (const id of ["phase-methodology-phase", "phase-methodology-subagent-type"]) {
      expect(html.split(`id="help-${id}"`).length - 1).toBe(1);
    }
  });
});
