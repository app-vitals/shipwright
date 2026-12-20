/**
 * task-store/src/principal-from-context.unit.test.ts
 *
 * principalFromContext(): the Principal every read/write route hands to its
 * service. Admin tokens are unrestricted (narrowed in account by ?accountId=),
 * agent tokens are pinned to their own repos and account.
 */

import { describe, expect, it } from "bun:test";
import type { Context } from "hono";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { principalFromContext } from "./account-scope.ts";
import type { TaskStoreAuthEnv } from "./auth.ts";

function ctx(
  auth: {
    agentId: string | null;
    repos: string[] | null;
    accountId: string | null;
  },
  query: Record<string, string> = {},
): Context<TaskStoreAuthEnv> {
  return {
    get: (key: string) => (auth as Record<string, unknown>)[key],
    req: { query: (key: string) => query[key] },
  } as unknown as Context<TaskStoreAuthEnv>;
}

describe("principalFromContext", () => {
  it("is the unrestricted SYSTEM_PRINCIPAL for an admin token", () => {
    const p = principalFromContext(
      ctx({ agentId: null, repos: null, accountId: null }),
    );
    expect(p).toBe(SYSTEM_PRINCIPAL);
  });

  it("narrows an admin token to ?accountId= without restricting repos", () => {
    const p = principalFromContext(
      ctx({ agentId: null, repos: null, accountId: null }, { accountId: "a1" }),
    );
    expect(p).toEqual({ agentId: null, repos: null, accountId: "a1" });
    expect(SYSTEM_PRINCIPAL.accountId).toBeNull();
  });

  it("pins an agent token to its repos and account, ignoring ?accountId=", () => {
    const p = principalFromContext(
      ctx(
        { agentId: "ag", repos: ["org/a"], accountId: "mine" },
        { accountId: "other" },
      ),
    );
    expect(p).toEqual({ agentId: "ag", repos: ["org/a"], accountId: "mine" });
  });

  it("fails closed for an agent with no resolved scope", () => {
    const p = principalFromContext(
      ctx({ agentId: "ag", repos: null, accountId: null }),
    );
    expect(p.repos).toEqual([]);
    expect(p.accountId).toBe("");
  });
});
