/**
 * admin/src/coding/coding-task-store-provisioning-client.unit.test.ts
 * The provisioning client only calls the account-less /tokens routes. A token
 * takes its account from the agent it is scoped to, and POST /tokens has no
 * accountId, so the client must not invent one (an unknown query param or body
 * field would be ignored at best and misleading at worst).
 */

import { describe, expect, it } from "bun:test";
import { HttpTaskStoreProvisioningClient } from "./coding-task-store-provisioning-client.ts";

function recorder(body: unknown) {
  const calls: { url: string; body?: string }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return new Response(JSON.stringify(body), { status: 201 });
  }) as typeof fetch;
  return { calls, fetchFn };
}

describe("HttpTaskStoreProvisioningClient account scope", () => {
  it("mints, lists and revokes with no accountId anywhere", async () => {
    const { calls, fetchFn } = recorder({ id: "t1", rawToken: "raw" });
    const client = new HttpTaskStoreProvisioningClient("http://store", "adm", {
      fetchFn,
    });
    await client.mintToken("label", "agent-1");
    await client.revokeToken("t1").catch(() => {});
    await client.listTokensForAgent("agent-1").catch(() => {});
    expect(calls.length).toBe(3);
    for (const c of calls) {
      expect(c.url).not.toContain("accountId");
      expect(c.body ?? "").not.toContain("accountId");
    }
  });
});
