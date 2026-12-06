/**
 * metrics/src/api.account-data.smoke.test.ts
 * Smoke (account-consistency-4.3): through app.request() with the real
 * TaskStoreProvider over the task-store stand-in. A pinned member's reads are
 * always scoped to their own account on the task store, the platform stats and
 * the name lookups; a bearer admin with no selection sends no account.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import { createMetricsApp } from "./api.ts";
import {
  type StandIn,
  startTaskStoreStandIn,
} from "./fixtures/task-store-standin.ts";
import type { AdminMetricsClient } from "./lib/admin-metrics-client.ts";
import { HttpTaskStoreClient } from "./lib/task-store-client.ts";
import { FixedClock, makeAccountsClientMock } from "./lib/test-helpers.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";

const SECRET = "test-session-secret-at-least-32-chars!!";
const BEARER = "sk_test_all";
const ANCHOR = "2026-06-10T12:00:00.000Z";
const AGENTS: Record<
  string,
  Array<{ id: string; name: string; accountId?: string }>
> = {
  // A misbehaving upstream: acc-a's list also leaks a foreign-account agent.
  "acc-a": [
    { id: "agent-a", name: "Alpha Agent", accountId: "acc-a" },
    { id: "agent-b", name: "Leaked Beta", accountId: "acc-b" },
  ],
  "acc-b": [{ id: "agent-b", name: "Beta Agent", accountId: "acc-b" }],
};
const ZERO = { input: 1, output: 1, cacheRead: 0, cacheCreation: 0, total: 2 };

let standIn: StandIn;
beforeAll(() => {
  standIn = startTaskStoreStandIn({
    anchor: ANCHOR,
    accounts: ["acc-a", "acc-b"],
  });
});
afterAll(() => standIn.stop());

function build(principal: { accountId: string; role: "owner" | "member" }) {
  const platformCalls: Array<{ method: string; accountId?: string }> = [];
  const admin: AdminMetricsClient = {
    cronRunTokenStats: async (p) => {
      platformCalls.push({ method: "cron", accountId: p.accountId });
      return {
        totals: ZERO,
        byAgent: [
          { key: "agent-a", ...ZERO },
          { key: "agent-b", ...ZERO },
        ],
        byCron: [{ key1: "agent-a", key2: "cron-a", ...ZERO, phase: null }],
        byModel: [],
        daily: [],
        byCronModel: [],
        byPhase: [],
      };
    },
    chatTokenStats: async (p) => {
      platformCalls.push({ method: "chat", accountId: p.accountId });
      return { totals: ZERO, byAgent: [], byModel: [], daily: [] };
    },
  };
  const lookups: Array<{ method: string; accountId?: string }> = [];
  const accounts = {
    ...makeAccountsClientMock(async () => []),
    lookupPrincipal: async (id: string) => ({ id, ...principal }),
    listAccounts: async () => [
      { id: "acc-a", name: "A" },
      { id: "acc-b", name: "B" },
    ],
    listAgents: async (p?: { accountId?: string }) => {
      lookups.push({ method: "listAgents", accountId: p?.accountId });
      return p?.accountId ? AGENTS[p.accountId] : Object.values(AGENTS).flat();
    },
    listAgentCronJobs: async (_agentId: string, p?: { accountId?: string }) => {
      lookups.push({ method: "listAgentCronJobs", accountId: p?.accountId });
      return p?.accountId === "acc-a"
        ? [{ id: "cron-a", name: "Alpha Cron", prompt: "p" }]
        : [];
    },
  };
  const provider = new TaskStoreProvider(
    new HttpTaskStoreClient(standIn.url, standIn.token),
    admin,
    FixedClock(ANCHOR),
    undefined,
    0,
  );
  const app = createMetricsApp(
    new Map([[BEARER, { name: "svc", scope: "*" }]]),
    accounts,
    { provider, sessionSecret: SECRET },
  );
  return { app, platformCalls, lookups };
}

async function memberHeaders() {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await sign(
    { userId: "u1", email: "u@example.com", iat: now, exp: now + 3600 },
    SECRET,
    "HS256",
  );
  return { Cookie: `admin_session=${jwt}` };
}
const bearer = { Authorization: `Bearer ${BEARER}` };

const accountIdsSeen = () =>
  standIn.requestQueries().map((q) => new URLSearchParams(q).get("accountId"));

describe("pinned member", () => {
  test("task-store reads are scoped to the pinned account", async () => {
    const { app } = build({ accountId: "acc-a", role: "member" });
    standIn.resetRequestCounts();
    const res = await app.request("/metrics/summary?preset=30d", {
      headers: await memberHeaders(),
    });
    expect(res.status).toBe(200);
    const seen = accountIdsSeen();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((a) => a === "acc-a")).toBe(true);
  });

  test("the pinned account is sent whatever the query says", async () => {
    const { app } = build({ accountId: "acc-a", role: "member" });
    standIn.resetRequestCounts();
    const blank = await app.request("/metrics/summary?accountId=all", {
      headers: await memberHeaders(),
    });
    expect(blank.status).toBe(200);
    expect(accountIdsSeen().every((a) => a === "acc-a")).toBe(true);
    const other = await app.request("/metrics/summary?accountId=acc-b", {
      headers: await memberHeaders(),
    });
    expect(other.status).toBe(403);
  });

  test("tokens: platform stats and name lookups carry the account", async () => {
    const { app, platformCalls, lookups } = build({
      accountId: "acc-a",
      role: "member",
    });
    const res = await app.request("/metrics/tokens?preset=7d", {
      headers: await memberHeaders(),
    });
    expect(res.status).toBe(200);
    expect(platformCalls.length).toBe(2);
    expect(platformCalls.every((c) => c.accountId === "acc-a")).toBe(true);
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups.every((l) => l.accountId === "acc-a")).toBe(true);

    const { data } = (await res.json()) as {
      data: {
        byAgent: Array<{ agentId: string; agentName?: string }>;
        byAgentCron: Array<{ cronName: string }>;
      };
    };
    const names = Object.fromEntries(
      data.byAgent.map((a) => [a.agentId, a.agentName]),
    );
    expect(names["agent-a"]).toBe("Alpha Agent");
    // Another account's agent never resolves a name.
    expect(names["agent-b"]).toBeUndefined();
    expect(data.byAgentCron[0].cronName).toBe("Alpha Cron");
  });
});

describe("admin", () => {
  test("all accounts send none; a selected account is sent", async () => {
    const { app, platformCalls, lookups } = build({
      accountId: "acc-a",
      role: "owner",
    });
    standIn.resetRequestCounts();
    const all = await app.request("/metrics/tokens?preset=7d", {
      headers: bearer,
    });
    expect(all.status).toBe(200);
    await app.request("/metrics/summary?preset=30d", { headers: bearer });
    expect(accountIdsSeen().every((a) => a === null)).toBe(true);
    expect(platformCalls.every((c) => c.accountId === undefined)).toBe(true);
    expect(lookups.every((l) => l.accountId === undefined)).toBe(true);

    standIn.resetRequestCounts();
    platformCalls.length = 0;
    await app.request("/metrics/summary?preset=30d&accountId=acc-b", {
      headers: bearer,
    });
    await app.request("/metrics/tokens?preset=7d&accountId=acc-b", {
      headers: bearer,
    });
    expect(accountIdsSeen().every((a) => a === "acc-b")).toBe(true);
    expect(platformCalls.every((c) => c.accountId === "acc-b")).toBe(true);
  });
});
