/**
 * admin/src/coding/agents-api-coding-adherence-item.smoke.test.ts
 * Route contract for the detailed adherence route's per-item parameters
 * (adherence-reasons 3.1): itemId/accountId reach the service, admin-only,
 * `itemRuns` is passed through, and the call is unchanged without them.
 * `itemRuns=all` (3.2) reaches the service as `allItemRuns` and, without
 * `itemId`, also accepts the metrics service key (platform.read).
 */

import { describe, expect, it } from "bun:test";
import { parseAdminApiKeys } from "@app-vitals/agent-admin/openapi";
import { ALL_ACCOUNTS, accountScope } from "./account-scope.ts";
import { createCodingAdminApiApp } from "./agents-api-coding.ts";
import type { AdherenceReportOptions } from "./dev-task-adherence.ts";

const KEYS = parseAdminApiKeys(
  "root:admin-tok:*,metrics:metrics-tok:platform.read",
);
const PATH = "/agents/all/cron-runs/dev-task-adherence";

function makeApp() {
  const calls: (AdherenceReportOptions | undefined)[] = [];
  const commands: (string | undefined)[] = [];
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
        c?: string,
        options?: AdherenceReportOptions,
      ) => {
        calls.push(options);
        commands.push(c);
        return {
          runs: [],
          ...(options?.itemId || options?.allItemRuns ? { itemRuns } : {}),
        };
      },
    },
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    sessionSecret: "s".repeat(32),
    adminApiKeys: KEYS,
  } as never);
  return { app, calls, commands };
}

const admin = { Authorization: "Bearer admin-tok" };

describe("GET dev-task-adherence with itemId", () => {
  it("passes itemId and accountId to the service and returns itemRuns", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${PATH}?itemId=T-1&accountId=acct-1`, {
      headers: admin,
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toEqual({ itemId: "T-1", scope: accountScope("acct-1") });
    const body = await res.json();
    expect(body.itemRuns[0]).toMatchObject({ runId: "r1", state: "counted" });
    expect(body.itemRuns[0].steps[0]).toMatchObject({
      status: "skipped",
      reason: "not recorded",
    });
  });

  it("leaves command unset for an itemId lookup unless the caller names one", async () => {
    const { app, commands } = makeApp();
    await app.request(`${PATH}?itemId=pr-1`, { headers: admin });
    await app.request(`${PATH}?itemId=pr-1&command=review`, { headers: admin });
    expect(commands).toEqual([undefined, "review"]);
  });

  it("is unchanged without itemId: no itemRuns, empty options", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(PATH, { headers: admin });
    expect(res.status).toBe(200);
    expect(calls[0]).toEqual({ scope: ALL_ACCOUNTS });
    expect((await res.json()).itemRuns).toBeUndefined();
  });

  it("passes itemRuns=all to the service as allItemRuns", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${PATH}?itemRuns=all&accountId=acct-1`, {
      headers: admin,
    });
    expect(res.status).toBe(200);
    expect(calls[0]).toEqual({
      allItemRuns: true,
      scope: accountScope("acct-1"),
    });
    expect((await res.json()).itemRuns[0]).toMatchObject({ runId: "r1" });
  });

  it("accepts the metrics service key (platform.read) for itemRuns=all", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      `${PATH}?itemRuns=all&command=review&accountId=acct-1`,
      { headers: { Authorization: "Bearer metrics-tok" } },
    );
    expect(res.status).toBe(200);
    expect(calls[0]).toEqual({
      allItemRuns: true,
      scope: accountScope("acct-1"),
    });
    expect((await res.json()).itemRuns).toHaveLength(1);
  });

  it("refuses the metrics service key without itemRuns=all, or with itemId", async () => {
    const { app, calls } = makeApp();
    for (const q of ["", "?accountId=acct-1", "?itemRuns=all&itemId=T-1"]) {
      const res = await app.request(`${PATH}${q}`, {
        headers: { Authorization: "Bearer metrics-tok" },
      });
      expect([401, 403]).toContain(res.status);
    }
    expect(calls).toHaveLength(0);
    expect((await app.request(`${PATH}?itemRuns=all`)).status).toBe(401);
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
