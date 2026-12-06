/**
 * metrics/src/lib/account-scope.clients.unit.test.ts
 * Unit (account-consistency-4.3): the platform clients put `accountId` on the
 * wire for a single account and nothing for all accounts.
 */

import { describe, expect, test } from "bun:test";
import { HttpAccountsClient } from "./accounts-client.ts";
import { HttpAdminMetricsClient } from "./admin-metrics-client.ts";

function recorder(body: unknown) {
  const urls: string[] = [];
  const fetchImpl = async (input: string) => {
    urls.push(input);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
      json: async () => body,
    };
  };
  return { urls, fetchImpl };
}

describe("HttpAdminMetricsClient", () => {
  test("cron and chat stats send accountId only when given", async () => {
    const { urls, fetchImpl } = recorder({});
    const c = new HttpAdminMetricsClient("http://admin", "k", fetchImpl);
    await c.cronRunTokenStats({ from: "2026-06-01", accountId: "acc-a" });
    await c.chatTokenStats({ from: "2026-06-01", accountId: "acc-a" });
    await c.cronRunTokenStats({ from: "2026-06-01" });
    await c.chatTokenStats({ from: "2026-06-01" });
    const ids = urls.map((u) => new URL(u).searchParams.get("accountId"));
    expect(ids).toEqual(["acc-a", "acc-a", null, null]);
  });
});

describe("HttpAccountsClient", () => {
  test("agent and cron-job lookups send accountId only when given", async () => {
    const { urls, fetchImpl } = recorder([]);
    const c = new HttpAccountsClient("http://accounts", "k", fetchImpl);
    await c.listAgents({ accountId: "acc a" });
    await c.listAgents();
    await c.listAgentCronJobs("ag-1", { accountId: "acc-a" });
    await c.listAgentCronJobs("ag-1");
    expect(urls.map((u) => u.replace("http://accounts", ""))).toEqual([
      "/agents?accountId=acc%20a",
      "/agents",
      "/agents/ag-1/crons?accountId=acc-a",
      "/agents/ag-1/crons",
    ]);
  });
});
