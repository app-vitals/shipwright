/**
 * metrics/src/lib/test-helpers.ts
 * Test doubles for the metrics package.
 * NOT exported from index.ts — test-only.
 */

import type { AccountsClient, AgentRecord } from "./accounts-client.ts";
import type { Clock } from "./clock.ts";
import type {
  ConsoleSessionClient,
  ConsoleSessionStatus,
} from "./console-session.ts";

// ─── FixedClock ───────────────────────────────────────────────────────────────

/**
 * Test double for the Clock interface.
 * Returns a frozen time that can be advanced deterministically via advance(ms).
 */
export function FixedClock(
  t: Date | string,
): Clock & { advance(ms: number): void } {
  const baseMs = typeof t === "string" ? new Date(t).getTime() : t.getTime();
  let offsetMs = 0;

  return {
    now(): Date {
      return new Date(baseMs + offsetMs);
    },
    advance(ms: number): void {
      offsetMs += ms;
    },
  };
}

// ─── makeAccountsClientMock ──────────────────────────────────────────────────

/**
 * Minimal AccountsClient stub for tests that need to control listAgents
 * output but don't exercise any other accounts methods. `listAgents`
 * defaults to an empty list; `lookupPrincipal` resolves to null.
 */
export function makeAccountsClientMock(
  listAgentsImpl: () => Promise<AgentRecord[]> = async () => [],
): AccountsClient {
  const notImplemented = async (): Promise<never> => {
    throw new Error("not implemented");
  };
  return {
    listAgents: listAgentsImpl,
    lookupPrincipal: async () => null,
    listAccounts: async () => [],
    createUser: notImplemented,
    updateUser: notImplemented,
    listClients: async () => [],
    getClient: notImplemented,
    createClient: notImplemented,
    updateClient: notImplemented,
    deleteClient: notImplemented,
    listEngagements: async () => [],
    getEngagement: notImplemented,
    createEngagement: notImplemented,
    updateEngagement: notImplemented,
    deleteEngagement: notImplemented,
    listOAuthConnections: async () => [],
    getOAuthConnection: async () => null,
    deleteOAuthConnection: notImplemented,
    getOAuthToken: notImplemented,
    listConnections: async () => [],
    getConnectionToken: notImplemented,
    getAgentEnv: notImplemented,
    upsertAgentEnv: notImplemented,
    patchAgentEnv: notImplemented,
    getAgentConfigBundle: notImplemented,
    listAgentEnvs: async () => [],
    createAgentToken: notImplemented,
    getTeam: async () => null,
    listTeams: async () => [],
    listEnabledCronJobs: async () => [],
    listAgentCronJobs: async () => [],
    createAgentCronJob: notImplemented,
    deleteAgentCronJob: notImplemented,
    setAgentCronJobEnabled: notImplemented,
    reconcileSystemCrons: async () => ({ created: 0, updated: 0, deleted: 0 }),
    validateAgentToken: async () => null,
  };
}

// ─── makeConsoleSessionsFake ─────────────────────────────────────────────────

/**
 * ConsoleSessionClient stub: answers every check with `status` (live by
 * default) and records the tokens it was asked about.
 */
export function makeConsoleSessionsFake(
  status: ConsoleSessionStatus = "live",
): ConsoleSessionClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async check(token: string): Promise<ConsoleSessionStatus> {
      calls.push(token);
      return status;
    },
  };
}

// ─── Spawned-server helpers ───────────────────────────────────────────────────

/** A port that was free a moment ago, for booting server.ts in a subprocess. */
export function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const p = s.port as number;
  s.stop(true);
  return p;
}

/** Resolve once GET /health answers on the port; throw after ~10s. */
export async function waitHealthy(port: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://localhost:${port}/health`)).ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error("server did not become healthy");
}
