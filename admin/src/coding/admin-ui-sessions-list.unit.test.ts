/**
 * resolveVisibilityScope (account-consistency-2.4): a member's repo-only scope
 * is bound to their account, so a same-named repo in another account never
 * widens it.
 */

import { describe, expect, it } from "bun:test";
import type { CallerScopeResolver } from "@app-vitals/agent-admin/caller-scope";
import {
  resolveVisibilityScope,
  type SessionsListAgentService,
} from "./admin-ui-sessions-list.ts";
import { isSessionVisible } from "./session-scope.ts";

const agentService = {
  listByIds: async () => [{ id: "agt-a", name: "A", repos: ["org/shared"] }],
} as unknown as SessionsListAgentService;

const resolver =
  (role: "owner" | "member"): CallerScopeResolver =>
  async () => ({
    kind: "scoped",
    accountId: "acct-a",
    agentIds: ["agt-a"],
    role,
  });

describe("resolveVisibilityScope", () => {
  it("binds a member's repo-only scope to their account", async () => {
    const scope = await resolveVisibilityScope(
      false,
      "m@example.com",
      resolver("member"),
      agentService,
    );
    expect(scope).toEqual({
      agentIds: ["agt-a"],
      repos: ["org/shared"],
      repoOnly: true,
      accountId: "acct-a",
    });
    // Same repo string, different account: hidden.
    expect(
      isSessionVisible(
        { agentIds: [], repos: ["org/shared"], accountId: "acct-b" },
        scope,
      ),
    ).toBe(false);
    expect(
      isSessionVisible(
        { agentIds: [], repos: ["org/shared"], accountId: "acct-a" },
        scope,
      ),
    ).toBe(true);
  });

  it("keeps an owner account-wide (no repoOnly)", async () => {
    const scope = await resolveVisibilityScope(
      false,
      "o@example.com",
      resolver("owner"),
      agentService,
    );
    expect(scope.accountId).toBe("acct-a");
    expect(scope.repoOnly).toBeUndefined();
  });
});
