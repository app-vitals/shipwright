/**
 * admin/src/coding/agents-api-coding-adherence-trend.smoke.test.ts
 * Route contract for GET /agents/all/cron-runs/adherence-trend (readonly-mcp-server
 * 6.1): same authorisation as adherence-summary, query validation and filters.
 *
 * Uses app.request() with an injected service double — no server, no DB.
 */

import { describe, expect, it } from "bun:test";
import type { CallerScope } from "@app-vitals/agent-admin/auth";
import { parseAdminApiKeys } from "@app-vitals/agent-admin/openapi";
import { Hono } from "hono";
import { type AccountScope, scopeAccountId } from "./account-scope.ts";
import {
  type CodingAdminApiDeps,
  createCodingAdminApiApp,
} from "./agents-api-coding.ts";
import type {
  AdherenceCommand,
  AdherenceReportOptions,
} from "./dev-task-adherence.ts";

const URL_PATH = "/agents/all/cron-runs/adherence-trend";
const KEYS = parseAdminApiKeys(
  "root:admin-tok:*,metrics:metrics-tok:platform.read,agent:agent-tok:agent-1",
);

function makeApp(opts: { scopes?: Record<string, CallerScope> } = {}) {
  const calls: {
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
        _f?: string,
        _t?: string,
        agent?: string,
        command?: AdherenceCommand,
        options?: AdherenceReportOptions,
      ) => {
        calls.push({ agent, command, options });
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

describe("GET /agents/all/cron-runs/adherence-trend", () => {
  it("rejects an unauthenticated request", async () => {
    expect((await makeApp().app.request(URL_PATH)).status).toBe(401);
  });

  it("returns buckets per command with no per-run rows", async () => {
    const { app } = makeApp();
    const res = await app.request(`${URL_PATH}?accountId=acct-1`, {
      headers: bearer("admin-tok"),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.bucket).toBe("week");
    expect(body.commands).toHaveLength(3);
    const b = body.commands[0].buckets[0];
    expect(b).toMatchObject({
      bucketStart: "2026-01-05",
      runs: 1,
      adherentRuns: 1,
      notJudgedRuns: 0,
      rate: 1,
    });
    expect(b.steps.length).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toContain("run-secret-1");
  });

  it("passes the filters through and accepts the platform key", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      `${URL_PATH}?accountId=acct-9&command=patch&agent=agent-7&repo=org/a&bucket=day`,
      { headers: bearer("metrics-tok") },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect([body.bucket, body.repo, body.agent]).toEqual([
      "day",
      "org/a",
      "agent-7",
    ]);
    expect(body.commands.map((c: { command: string }) => c.command)).toEqual([
      "patch",
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].agent).toBe("agent-7");
    expect(scopeAccountId(calls[0].options?.scope as AccountScope)).toBe(
      "acct-9",
    );
  });

  it("refuses a scoped agent key and rejects bad query values", async () => {
    const { app } = makeApp();
    const agent = await app.request(`${URL_PATH}?accountId=acct-1`, {
      headers: bearer("agent-tok"),
    });
    expect(agent.status).toBe(403);
    for (const q of ["bucket=month", "command=deploy", "from=nope"]) {
      const res = await app.request(`${URL_PATH}?${q}`, {
        headers: bearer("admin-tok"),
      });
      expect([q, res.status]).toEqual([q, 400]);
    }
  });
});

describe("adherence-trend account enforcement for a pre-authenticated account caller", () => {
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
    const res = await app.request(`${URL_PATH}?accountId=acct-b`);
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("defaults to, and allows, the caller's own account", async () => {
    const { app, calls } = viaAccountCaller("a@example.com", scopes);
    for (const q of ["", "?accountId=acct-a"]) {
      calls.length = 0;
      const res = await app.request(`${URL_PATH}${q}`);
      expect([q, res.status]).toEqual([q, 200]);
      expect(calls.length).toBeGreaterThan(0);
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
    expect((await app.request(URL_PATH)).status).toBe(403);
    expect(calls).toHaveLength(0);
  });
});
