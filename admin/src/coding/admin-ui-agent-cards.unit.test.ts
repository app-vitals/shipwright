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

// ─── renderGitHubInstallationsCard (MGI-4.3) ─────────────────────────────────

describe("renderGitHubInstallationsCard", () => {
  const NOW = new Date("2026-01-15T12:00:00.000Z");
  const FRESH = new Date("2026-01-15T11:30:00.000Z");

  test("omitted when there is no snapshot", () => {
    expect(renderGitHubInstallationsCard("a1", null, NOW, "UTC")).toBe("");
    expect(renderGitHubInstallationsCard("a1", undefined, NOW, "UTC")).toBe("");
  });

  test("renders a one-line summary linking to Access & identity, with no table", () => {
    const html = renderGitHubInstallationsCard(
      "agent 1",
      {
        reportedAt: FRESH,
        installations: [
          { owner: "o1", installationId: 1, state: "ok", appId: "10" },
          { owner: "o2", installationId: 2, state: "broken", appId: "10" },
          { owner: "o3", installationId: 3, state: "ok", appId: "20" },
        ],
      },
      NOW,
      "UTC",
    );
    expect(html).toContain("2 Apps, 3 installations");
    expect(html).toContain('href="/admin/agents/agent%201/access"');
    expect(html).toContain("View on Access &amp; identity");
    expect(html).not.toContain("<table");
    expect(html).not.toContain("o1");
    expect(html).not.toContain("Stale");
  });

  test("treats installations without an appId as one legacy App and pluralizes", () => {
    const html = renderGitHubInstallationsCard(
      "a1",
      {
        reportedAt: FRESH,
        installations: [{ owner: "o1", installationId: 1, state: "ok" }],
      },
      NOW,
      "UTC",
    );
    expect(html).toContain("1 App, 1 installation");
    expect(html).not.toContain("1 installations");
  });

  test("an empty snapshot still renders the summary", () => {
    const html = renderGitHubInstallationsCard(
      "a1",
      { reportedAt: FRESH, installations: [] },
      NOW,
      "UTC",
    );
    expect(html).toContain("0 Apps, 0 installations");
  });

  test("warns when reportedAt is older than 90 minutes, not at exactly 90", () => {
    const stale = renderGitHubInstallationsCard(
      "a1",
      {
        reportedAt: new Date(NOW.getTime() - 91 * 60 * 1000),
        installations: [],
      },
      NOW,
      "UTC",
    );
    expect(stale).toContain("Stale");
    expect(stale).toContain("/admin/agents/a1/access");
    const edge = renderGitHubInstallationsCard(
      "a1",
      {
        reportedAt: new Date(NOW.getTime() - 90 * 60 * 1000),
        installations: [],
      },
      NOW,
      "UTC",
    );
    expect(edge).not.toContain("Stale");
  });
});

// ─── verification-activity card account scope (SSP-6.8) ─────────────────────

describe("codingAgentDetailCards — verification-activity account scope", () => {
  /** Renders the verification-activity slot for a caller and returns the accountId each check fetch was scoped to. */
  async function rollupAccountIds(ctx: {
    isAdmin: boolean;
    accountId: string | null;
  }): Promise<(string | undefined)[]> {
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
      agentPhaseMethodologyService: { listAll: async () => [] },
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

  test("an admin's rollup for an unassigned agent reads no account", async () => {
    expect(await rollupAccountIds({ isAdmin: true, accountId: null })).toEqual(
      [],
    );
  });

  test("a non-admin's rollup reads the agent's own account", async () => {
    expect(
      await rollupAccountIds({ isAdmin: false, accountId: "acct-b" }),
    ).toEqual(["acct-b"]);
  });
});

describe("agent card help tooltips (admin-ui-tooltips-8.1)", () => {
  test("Phase Methodology card outputs Phase and Subagent Type tooltips once", () => {
    const html = renderPhaseMethodologyCard("agent-1", []);
    for (const id of [
      "phase-methodology-phase",
      "phase-methodology-subagent-type",
    ]) {
      expect(html.split(`id="help-${id}"`).length - 1).toBe(1);
    }
  });
});
