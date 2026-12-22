/**
 * admin/src/coding/agents-api-coding-adherence-merge.smoke.test.ts
 * Route contract: GET /agents/all/cron-runs/adherence accepts command=merge
 * and still rejects an unknown command with a 400.
 *
 * Uses app.request() with an injected service double — no server, no DB.
 */

import { describe, expect, it } from "bun:test";
import { parseAdminApiKeys } from "@app-vitals/agent-admin/openapi";
import { Hono } from "hono";
import {
  type CodingAdminApiDeps,
  createCodingAdminApiApp,
} from "./agents-api-coding.ts";
import type { AdherenceCommand } from "./adherence.ts";

const URL_PATH = "/agents/all/cron-runs/adherence";
const KEYS = parseAdminApiKeys("root:admin-tok:*");

function makeApp() {
  const calls: (AdherenceCommand | undefined)[] = [];
  const deps = {
    agentService: { exists: async () => true },
    agentPhaseMethodologyService: {} as never,
    agentWorkQueueService: {} as never,
    adherenceService: {
      report: async (
        _f?: string,
        _t?: string,
        _agent?: string,
        command?: AdherenceCommand,
      ) => {
        calls.push(command);
        return { command, runs: [], byVariant: [], byCommandVariant: [] };
      },
    },
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    callerScopeResolver: async () => ({
      kind: "scoped",
      accountId: null,
      agentIds: [],
    }),
    sessionSecret: "test-admin-session-secret-32-bytes!",
    adminApiKeys: KEYS,
  } as unknown as CodingAdminApiDeps;
  const root = new Hono();
  root.route("/", createCodingAdminApiApp(deps));
  return { app: root, calls };
}

const auth = { Authorization: "Bearer admin-tok" };

describe("GET /agents/all/cron-runs/adherence command=merge", () => {
  it("accepts command=merge and passes it to the service", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${URL_PATH}?command=merge`, {
      headers: auth,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).command).toBe("merge");
    expect(calls).toEqual(["merge"]);
  });

  it("still rejects an unknown command", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${URL_PATH}?command=deploy`, {
      headers: auth,
    });
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });
});
