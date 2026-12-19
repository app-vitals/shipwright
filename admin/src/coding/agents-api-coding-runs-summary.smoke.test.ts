/**
 * admin/src/coding/agents-api-coding-runs-summary.smoke.test.ts
 * Route contract for GET /agents/all/cron-runs/summary: authorisation
 * (account enforced, platform admin any account, metrics service key
 * accepted), the 404 when unconfigured and the response shape.
 *
 * Uses app.request() with an injected service double — no server, no DB.
 */

import { describe, expect, it } from "bun:test";
import type { CallerScope } from "@app-vitals/agent-admin/auth";
import { parseAdminApiKeys } from "@app-vitals/agent-admin/openapi";
import { Hono } from "hono";
import {
  type CodingAdminApiDeps,
  createCodingAdminApiApp,
} from "./agents-api-coding.ts";
import type { RunsSummary } from "./runs-summary.ts";

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const URL_PATH = "/agents/all/cron-runs/summary";

const KEYS = parseAdminApiKeys(
  "root:admin-tok:*,metrics:metrics-tok:platform.read,agent:agent-tok:agent-1",
);

const group = {
  runs: 2,
  costUsd: 1.5,
  tokens: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4, total: 10 },
  durationMs: 600_000,
};

function makeApp(
  opts: { scopes?: Record<string, CallerScope>; configured?: boolean } = {},
) {
  const calls: { from?: string; to?: string; accountId?: string }[] = [];
  const deps = {
    agentService: { exists: async () => true },
    agentPhaseMethodologyService: {} as never,
    agentWorkQueueService: {} as never,
    ...(opts.configured === false
      ? {}
      : {
          runsSummaryService: {
            summary: async (w: {
              from?: string;
              to?: string;
              accountId?: string;
            }): Promise<RunsSummary> => {
              calls.push(w);
              return {
                from: w.from ?? null,
                to: w.to ?? null,
                accountId: w.accountId ?? null,
                totals: group,
                byCommand: [{ command: "shipwright-dev-task", ...group }],
                byAgent: [{ agentId: "a1", ...group }],
                byDay: [{ day: "2026-01-02", ...group }],
              };
            },
          },
        }),
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    callerScopeResolver: async (email: string, isAdmin: boolean) =>
      isAdmin
        ? ({ kind: "all" } as CallerScope)
        : (opts.scopes?.[email] ?? {
            kind: "scoped",
            accountId: null,
            agentIds: [],
          }),
    sessionSecret: SESSION_SECRET,
    adminApiKeys: KEYS,
  } as unknown as CodingAdminApiDeps;
  const root = new Hono();
  root.route("/", createCodingAdminApiApp(deps));
  return { app: root, calls };
}

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

describe("GET /agents/all/cron-runs/summary", () => {
  it("rejects an unauthenticated request", async () => {
    const { app } = makeApp();
    expect((await app.request(URL_PATH)).status).toBe(401);
  });

  it("returns totals and the by-command, by-agent and by-day groups", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      `${URL_PATH}?accountId=acct-1&from=2026-01-01T00:00:00.000Z&to=2026-02-01T00:00:00.000Z`,
      { headers: bearer("admin-tok") },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.accountId).toBe("acct-1");
    expect(body.totals).toEqual(group);
    expect(body.byCommand[0]).toEqual({
      command: "shipwright-dev-task",
      ...group,
    });
    expect(body.byAgent[0].agentId).toBe("a1");
    expect(body.byDay[0].day).toBe("2026-01-02");
    expect(calls).toEqual([
      {
        accountId: "acct-1",
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
      },
    ]);
  });

  it("accepts the metrics service key (platform.read) for any account", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${URL_PATH}?accountId=acct-9`, {
      headers: bearer("metrics-tok"),
    });
    expect(res.status).toBe(200);
    expect(calls[0]?.accountId).toBe("acct-9");
  });

  it("lets a platform admin ask for every account by omitting accountId", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(URL_PATH, { headers: bearer("admin-tok") });
    expect(res.status).toBe(200);
    expect(calls[0]?.accountId).toBeUndefined();
  });

  it("refuses a scoped agent key", async () => {
    const { app } = makeApp();
    const res = await app.request(`${URL_PATH}?accountId=acct-1`, {
      headers: bearer("agent-tok"),
    });
    expect(res.status).toBe(403);
  });

  it("answers 404 when run summaries are not configured", async () => {
    const { app } = makeApp({ configured: false });
    const res = await app.request(URL_PATH, { headers: bearer("admin-tok") });
    expect(res.status).toBe(404);
  });

  it("rejects an invalid window value", async () => {
    const { app } = makeApp();
    const res = await app.request(`${URL_PATH}?from=not-a-date`, {
      headers: bearer("admin-tok"),
    });
    expect(res.status).toBe(400);
  });
});

describe("runs summary account enforcement for a pre-authenticated account caller", () => {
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
    expect((await app.request(`${URL_PATH}?accountId=acct-b`)).status).toBe(
      403,
    );
    expect(calls).toHaveLength(0);
  });

  it("defaults to, and allows, the caller's own account", async () => {
    const { app, calls } = viaAccountCaller("a@example.com", scopes);
    for (const q of ["", "?accountId=acct-a"]) {
      calls.length = 0;
      expect((await app.request(`${URL_PATH}${q}`)).status).toBe(200);
      expect(calls[0]?.accountId).toBe("acct-a");
    }
  });

  it("refuses a caller with no account", async () => {
    const { app } = viaAccountCaller("none@example.com", scopes);
    expect((await app.request(URL_PATH)).status).toBe(403);
  });
});
