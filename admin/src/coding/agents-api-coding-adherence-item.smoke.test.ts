/**
 * admin/src/coding/agents-api-coding-adherence-item.smoke.test.ts
 * Route contract for the detailed adherence route's per-item parameters
 * (adherence-reasons 3.1): itemId/accountId reach the service, admin-only,
 * `itemRuns` is passed through, and the call is unchanged without them.
 */

import { describe, expect, it } from "bun:test";
import { parseAdminApiKeys } from "@app-vitals/agent-admin/openapi";
import { createCodingAdminApiApp } from "./agents-api-coding.ts";
import type { AdherenceReportOptions } from "./dev-task-adherence.ts";

const KEYS = parseAdminApiKeys(
  "root:admin-tok:*,metrics:metrics-tok:platform.read",
);
const PATH = "/agents/all/cron-runs/dev-task-adherence";

function makeApp() {
  const calls: (AdherenceReportOptions | undefined)[] = [];
  const itemRuns = [
    {
      runId: "r1",
      command: "dev-task",
      startedAt: "2026-12-01T00:00:00.000Z",
      pr: null,
      state: "counted",
      steps: [
        {
          stepNumber: "2",
          title: "t",
          status: "skipped",
          reason: "not recorded",
        },
      ],
    },
  ];
  const app = createCodingAdminApiApp({
    agentService: { exists: async () => true },
    agentPhaseMethodologyService: {} as never,
    agentWorkQueueService: {} as never,
    devTaskAdherenceService: {
      report: async (
        _f?: string,
        _t?: string,
        _a?: string,
        _c?: string,
        options?: AdherenceReportOptions,
      ) => {
        calls.push(options);
        return { runs: [], ...(options?.itemId ? { itemRuns } : {}) };
      },
    },
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    sessionSecret: "s".repeat(32),
    adminApiKeys: KEYS,
  } as never);
  return { app, calls };
}

const admin = { Authorization: "Bearer admin-tok" };

describe("GET dev-task-adherence with itemId", () => {
  it("passes itemId and accountId to the service and returns itemRuns", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${PATH}?itemId=T-1&accountId=acct-1`, {
      headers: admin,
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toEqual({ itemId: "T-1", accountId: "acct-1" });
    const body = await res.json();
    expect(body.itemRuns[0]).toMatchObject({ runId: "r1", state: "counted" });
    expect(body.itemRuns[0].steps[0]).toMatchObject({
      status: "skipped",
      reason: "not recorded",
    });
  });

  it("is unchanged without itemId: no itemRuns, empty options", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(PATH, { headers: admin });
    expect(res.status).toBe(200);
    expect(calls[0]).toEqual({});
    expect((await res.json()).itemRuns).toBeUndefined();
  });

  it("stays admin-only", async () => {
    const { app } = makeApp();
    expect((await app.request(`${PATH}?itemId=T-1`)).status).toBe(401);
    const res = await app.request(`${PATH}?itemId=T-1`, {
      headers: { Authorization: "Bearer metrics-tok" },
    });
    expect([401, 403]).toContain(res.status);
  });
});
