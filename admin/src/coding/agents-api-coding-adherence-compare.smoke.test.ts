/**
 * admin/src/coding/agents-api-coding-adherence-compare.smoke.test.ts
 * Route contract for GET /agents/all/cron-runs/adherence-compare
 * (readonly-mcp-server 6.2): same authorisation as adherence-summary, query
 * validation, filters and the default baseline period.
 *
 * Uses app.request() with an injected service double — no server, no DB.
 */

import { describe, expect, it } from "bun:test";
import type { CallerScope } from "@app-vitals/agent-admin/auth";
import { parseAdminApiKeys } from "@app-vitals/agent-admin/openapi";
import { Hono } from "hono";
import { scopeAccountId } from "./account-scope.ts";
import {
  type CodingAdminApiDeps,
  createCodingAdminApiApp,
} from "./agents-api-coding.ts";
import type {
  AdherenceCommand,
  AdherenceReportOptions,
} from "./dev-task-adherence.ts";

const URL_PATH = "/agents/all/cron-runs/adherence-compare";
const WINDOW = "from=2026-01-15T00:00:00.000Z&to=2026-01-29T00:00:00.000Z";
const KEYS = parseAdminApiKeys(
  "root:admin-tok:*,metrics:metrics-tok:platform.read,agent:agent-tok:agent-1",
);

function makeApp(opts: { scopes?: Record<string, CallerScope> } = {}) {
  const calls: {
    from?: string;
    to?: string;
    agent?: string;
    command?: AdherenceCommand;
    options?: AdherenceReportOptions;
  }[] = [];
  const deps = {
    agentService: { exists: async () => true },
    agentPhaseMethodologyService: {} as never,
    agentWorkQueueService: {} as never,
    devTaskAdherenceService: {
      report: async (
        from?: string,
        to?: string,
        agent?: string,
        command?: AdherenceCommand,
        options?: AdherenceReportOptions,
      ) => {
        calls.push({ from, to, agent, command, options });
        return {
          runs: [
            {
              runId: "run-secret-1",
              taskBearing: true,
              adherent: true,
              startedAt: "2026-01-05T09:00:00.000Z",
              repo: "org/a",
              steps: [{ stepNumber: "1", status: "ran" }],
            },
          ],
        };
      },
    },
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    callerScopeResolver: async (email: string) =>
      opts.scopes?.[email] ??
      ({ kind: "scoped", accountId: null, agentIds: [] } as CallerScope),
    sessionSecret: "test-admin-session-secret-32-bytes!",
    adminApiKeys: KEYS,
  } as unknown as CodingAdminApiDeps;
  const root = new Hono();
  root.route("/", createCodingAdminApiApp(deps));
  return { app: root, calls };
}

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

describe("GET /agents/all/cron-runs/adherence-compare", () => {
  it("rejects an unauthenticated request", async () => {
    expect((await makeApp().app.request(`${URL_PATH}?${WINDOW}`)).status).toBe(
      401,
    );
  });

  it("compares the period with the one before, with no per-run rows below the minimum", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${URL_PATH}?accountId=acct-1&${WINDOW}`, {
      headers: bearer("admin-tok"),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      command: "dev-task",
      minRuns: 20,
      enoughData: false,
      current: {
        from: "2026-01-15T00:00:00.000Z",
        to: "2026-01-29T00:00:00.000Z",
        runs: 1,
        rate: 1,
      },
      baseline: {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-01-15T00:00:00.000Z",
        runs: 1,
      },
      change: { rate: 0, runs: 0 },
    });
    expect(body.steps).toBeUndefined();
    expect(calls.map((c) => [c.from, c.command])).toEqual([
      ["2026-01-15T00:00:00.000Z", "dev-task"],
      ["2026-01-01T00:00:00.000Z", "dev-task"],
    ]);
    expect(JSON.stringify(body)).not.toContain("run-secret-1");
  });

  it("passes the filters through, accepts the platform key and returns steps and splits at the minimum", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      `${URL_PATH}?accountId=acct-9&${WINDOW}&baselineFrom=2025-12-01T00:00:00.000Z&baselineTo=2025-12-08T00:00:00.000Z&command=patch&agent=agent-7&repo=org/a&minRuns=1`,
      { headers: bearer("metrics-tok") },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect([body.command, body.repo, body.agent, body.minRuns]).toEqual([
      "patch",
      "org/a",
      "agent-7",
      1,
    ]);
    expect(body.enoughData).toBe(true);
    expect(body.baseline.from).toBe("2025-12-01T00:00:00.000Z");
    expect(body.steps.length).toBeGreaterThan(0);
    expect(body.splits.byRepo[0].key).toBe("org/a");
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.agent === "agent-7")).toBe(true);
    expect(
      calls.every(
        (c) => c.options?.scope && scopeAccountId(c.options.scope) === "acct-9",
      ),
    ).toBe(true);
  });

  it("refuses a scoped agent key and rejects bad query values", async () => {
    const { app } = makeApp();
    const agent = await app.request(`${URL_PATH}?accountId=acct-1&${WINDOW}`, {
      headers: bearer("agent-tok"),
    });
    expect(agent.status).toBe(403);
    for (const q of [
      "",
      "from=2026-01-15T00:00:00.000Z",
      `${WINDOW}&command=deploy`,
      `${WINDOW}&minRuns=0`,
      `${WINDOW}&minRuns=abc`,
      "from=2026-01-29T00:00:00.000Z&to=2026-01-15T00:00:00.000Z",
      `${WINDOW}&baselineFrom=nope`,
      `${WINDOW}&baselineFrom=2026-01-10T00:00:00.000Z&baselineTo=2026-01-01T00:00:00.000Z`,
    ]) {
      const res = await app.request(`${URL_PATH}?${q}`, {
        headers: bearer("admin-tok"),
      });
      expect([q, res.status]).toEqual([q, 400]);
    }
  });
});

describe("adherence-compare account enforcement for a pre-authenticated account caller", () => {
  /** Mounts the app behind a stand-in for the platform's earlier auth step. */
  function viaAccountCaller(
    email: string,
    scopes: Record<string, CallerScope>,
  ) {
    const { app: inner, calls } = makeApp({ scopes });
    const root = new Hono();
    root.use("*", async (c, next) => {
      const set = (c as never as { set: (k: string, v: unknown) => void }).set;
      set.call(c, "caller", { name: email, scope: "session" });
      set.call(c, "isAdmin", false);
      set.call(c, "callerEmail", email);
      await next();
    });
    root.route("/", inner);
    return { app: root, calls };
  }
  const scopes: Record<string, CallerScope> = {
    "a@example.com": { kind: "scoped", accountId: "acct-a", agentIds: [] },
    "none@example.com": { kind: "scoped", accountId: null, agentIds: [] },
  };

  it("refuses a request for an account the caller may not see", async () => {
    const { app, calls } = viaAccountCaller("a@example.com", scopes);
    const res = await app.request(`${URL_PATH}?accountId=acct-b&${WINDOW}`);
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("defaults to, and allows, the caller's own account", async () => {
    const { app, calls } = viaAccountCaller("a@example.com", scopes);
    for (const q of [WINDOW, `accountId=acct-a&${WINDOW}`]) {
      calls.length = 0;
      const res = await app.request(`${URL_PATH}?${q}`);
      expect([q, res.status]).toEqual([q, 200]);
      expect(calls.length).toBe(2);
      expect(
        calls.every(
          (c) =>
            c.options?.scope && scopeAccountId(c.options.scope) === "acct-a",
        ),
      ).toBe(true);
    }
  });

  it("refuses a caller with no account", async () => {
    const { app, calls } = viaAccountCaller("none@example.com", scopes);
    expect((await app.request(`${URL_PATH}?${WINDOW}`)).status).toBe(403);
    expect(calls).toHaveLength(0);
  });
});
