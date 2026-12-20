/**
 * admin/src/coding/agents-api-coding-adherence-skipped.smoke.test.ts
 * Route contract for GET /agents/all/cron-runs/adherence-skipped and
 * /adherence-runs (readonly-mcp-server 6.3): authorisation like
 * adherence-summary, paging, filters and validation.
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

const SKIPPED = "/agents/all/cron-runs/adherence-skipped";
const RUNS = "/agents/all/cron-runs/adherence-runs";
const KEYS = parseAdminApiKeys(
  "root:admin-tok:*,metrics:metrics-tok:platform.read,agent:agent-tok:agent-1",
);

const step = (n: string, status: string, reason?: string) => ({
  stepNumber: n,
  title: `Step ${n}`,
  status,
  ...(reason ? { reason } : {}),
});

function makeApp(
  opts: { scopes?: Record<string, CallerScope>; configured?: boolean } = {},
) {
  const calls: {
    agent?: string;
    command?: AdherenceCommand;
    options?: AdherenceReportOptions;
  }[] = [];
  const deps = {
    agentService: { exists: async () => true },
    agentPhaseMethodologyService: {} as never,
    agentWorkQueueService: {} as never,
    devTaskAdherenceService:
      opts.configured === false
        ? undefined
        : {
            report: async (
              _f?: string,
              _t?: string,
              agent?: string,
              command?: AdherenceCommand,
              options?: AdherenceReportOptions,
            ) => {
              calls.push({ agent, command, options });
              return {
                itemRuns: [
                  {
                    runId: `run-${command}`,
                    command,
                    startedAt: "2026-01-05T09:00:00.000Z",
                    pr: { repo: "org/a", number: 1 },
                    state: "counted",
                    steps: [
                      step("1", "skipped", "no need"),
                      step("2", "skipped", "not recorded"),
                      step("3", "ran"),
                    ],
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

describe("GET /agents/all/cron-runs/adherence-skipped", () => {
  it("rejects an unauthenticated request", async () => {
    expect((await makeApp().app.request(SKIPPED)).status).toBe(401);
  });

  it("returns skipped rows as JSON for an admin key", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${SKIPPED}?accountId=acct-1`, {
      headers: bearer("admin-tok"),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Two skipped steps per command, three commands.
    expect(body.total).toBe(6);
    expect(body.nextOffset).toBeNull();
    expect(body.rows[0]).toMatchObject({
      command: "dev-task",
      runId: "run-dev-task",
      repo: "org/a",
      prNumber: 1,
      stepNumber: "1",
      status: "skipped",
      reason: "no need",
    });
    expect(calls.map((c) => c.command)).toEqual([
      "dev-task",
      "review",
      "patch",
    ]);
    expect(calls.every((c) => c.options?.allItemRuns === true)).toBe(true);
  });

  it("pages, filters and accepts the platform key", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      `${SKIPPED}?command=review&agent=agent-7&repo=org/a&limit=1&offset=0`,
      { headers: bearer("metrics-tok") },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect([body.total, body.rows.length, body.nextOffset]).toEqual([2, 1, 1]);
    expect(body.rows[0].command).toBe("review");
    expect(calls).toHaveLength(1);
    expect(calls[0].agent).toBe("agent-7");
    const other = await app.request(`${SKIPPED}?repo=org/zzz`, {
      headers: bearer("metrics-tok"),
    });
    expect((await other.json()).total).toBe(0);
  });

  it("refuses a scoped agent key and rejects bad query values", async () => {
    const { app } = makeApp();
    const agent = await app.request(`${SKIPPED}?accountId=acct-1`, {
      headers: bearer("agent-tok"),
    });
    expect(agent.status).toBe(403);
    for (const q of ["limit=0", "limit=5000", "offset=-1", "command=deploy"]) {
      const res = await app.request(`${SKIPPED}?${q}`, {
        headers: bearer("admin-tok"),
      });
      expect([q, res.status]).toEqual([q, 400]);
    }
  });

  it("answers 404 when adherence reporting is not configured", async () => {
    const { app } = makeApp({ configured: false });
    const res = await app.request(SKIPPED, { headers: bearer("admin-tok") });
    expect(res.status).toBe(404);
  });
});

describe("GET /agents/all/cron-runs/adherence-runs", () => {
  it("requires an itemId", async () => {
    const { app } = makeApp();
    const res = await app.request(RUNS, { headers: bearer("admin-tok") });
    expect(res.status).toBe(400);
  });

  it("rejects an unauthenticated request and refuses an agent key", async () => {
    const { app } = makeApp();
    expect((await app.request(`${RUNS}?itemId=T-1`)).status).toBe(401);
    const res = await app.request(`${RUNS}?itemId=T-1&accountId=acct-1`, {
      headers: bearer("agent-tok"),
    });
    expect(res.status).toBe(403);
  });

  it("returns every command's runs on the item, steps included", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${RUNS}?itemId=T-1&accountId=acct-1`, {
      headers: bearer("metrics-tok"),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.itemId).toBe("T-1");
    expect(body.runs).toHaveLength(3);
    expect(body.runs[0].steps).toHaveLength(3);
    expect(calls.map((c) => c.command)).toEqual([
      "dev-task",
      "review",
      "patch",
    ]);
    expect(calls.every((c) => c.options?.itemId === "T-1")).toBe(true);
    expect(
      calls.every(
        (c) => c.options?.scope && scopeAccountId(c.options.scope) === "acct-1",
      ),
    ).toBe(true);
  });

  it("narrows to one command", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${RUNS}?itemId=T-1&command=patch`, {
      headers: bearer("admin-tok"),
    });
    expect((await res.json()).runs).toHaveLength(1);
    expect(calls.map((c) => c.command)).toEqual(["patch"]);
  });
});

describe("adherence-skipped account enforcement for an account caller", () => {
  function viaAccountCaller(email: string) {
    const scopes: Record<string, CallerScope> = {
      "a@example.com": { kind: "scoped", accountId: "acct-a", agentIds: [] },
    };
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

  it("refuses another account on both routes", async () => {
    const { app, calls } = viaAccountCaller("a@example.com");
    expect((await app.request(`${SKIPPED}?accountId=acct-b`)).status).toBe(403);
    expect(
      (await app.request(`${RUNS}?itemId=T-1&accountId=acct-b`)).status,
    ).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("holds the read to the caller's own account", async () => {
    const { app, calls } = viaAccountCaller("a@example.com");
    expect((await app.request(SKIPPED)).status).toBe(200);
    expect((await app.request(`${RUNS}?itemId=T-1`)).status).toBe(200);
    expect(
      calls.every(
        (c) => c.options?.scope && scopeAccountId(c.options.scope) === "acct-a",
      ),
    ).toBe(true);
  });
});
