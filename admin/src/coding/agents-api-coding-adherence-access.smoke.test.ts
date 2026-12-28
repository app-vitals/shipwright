/**
 * admin/src/coding/agents-api-coding-adherence-access.smoke.test.ts
 * Pins who may call each adherence route, through the real route table:
 * the dev-task report's admin-only rule with its itemRuns=all platform-key
 * carve-out, the account rule of the other six reads, and the order of
 * checks (account check before the not-configured 404; period validation
 * before the account check on adherence-compare), and the self-serve
 * per-agent report's hold to the agent's own account.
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

const KEYS = parseAdminApiKeys(
  "root:admin-tok:*,reader:read-tok:platform.read,ops:ops-tok:platform.ops,agent:agent-tok:agent-1",
);
const BASE = "/agents/all/cron-runs";
const DEV_TASK = `${BASE}/adherence`;
/** The six account-scoped reads. */
const ACCOUNT_ROUTES = [
  "adherence-summary",
  "adherence-trend",
  "adherence-skipped",
  "adherence-runs?itemId=t-1",
  "adherence-compare",
  "summary",
];

function makeApp(opts: { configured?: boolean } = {}) {
  const configured = opts.configured ?? true;
  const calls: unknown[] = [];
  const emptyReport = { runs: [], overall: { runs: 0, adherentRuns: 0 } };
  const deps = {
    agentService: {
      exists: async () => true,
      getSummary: async (id: string) =>
        id === "agent-1" ? { id, accountId: "acct-1" } : null,
    },
    agentPhaseMethodologyService: {} as never,
    agentWorkQueueService: {} as never,
    adherenceService: configured
      ? {
          report: async (...args: unknown[]) => {
            calls.push(args);
            return emptyReport;
          },
        }
      : undefined,
    runsSummaryService: configured
      ? {
          summary: async (...args: unknown[]) => {
            calls.push(args);
            return {
              totals: { runs: 0, costUsd: 0, tokens: 0, durationMs: 0 },
              byCommand: [],
              byAgent: [],
              byDay: [],
            };
          },
        }
      : undefined,
    agentTokenService: { validate: async () => null },
    agentMemberService: { listByEmail: async () => [] },
    callerScopeResolver: async (email: string) =>
      email === "a@example.com"
        ? ({ kind: "scoped", accountId: "acct-a", agentIds: [] } as CallerScope)
        : ({ kind: "scoped", accountId: null, agentIds: [] } as CallerScope),
    sessionSecret: "test-admin-session-secret-32-bytes!",
    adminApiKeys: KEYS,
  } as unknown as CodingAdminApiDeps;
  const root = new Hono();
  root.route("/", createCodingAdminApiApp(deps));
  return { app: root, calls };
}

/** Mounts the app behind a stand-in for the platform's account-caller step. */
function viaAccountCaller(email: string, opts: { configured?: boolean } = {}) {
  const { app: inner, calls } = makeApp(opts);
  const root = new Hono();
  root.use("*", async (c, next) => {
    const set = (c as never as { set: (k: string, v: unknown) => void }).set;
    const ctx = c as never as { set: typeof set };
    ctx.set("caller", { name: email, scope: "session" });
    ctx.set("isAdmin", false);
    ctx.set("callerEmail", email);
    await next();
  });
  root.route("/", inner);
  return { app: root, calls };
}

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const get = (app: Hono, path: string, token: string) =>
  app.request(path, { headers: bearer(token) });
const WINDOW = "from=2026-01-15T00:00:00.000Z&to=2026-01-29T00:00:00.000Z";
const withQuery = (path: string, q: string) =>
  `${BASE}/${path}${path.includes("?") ? "&" : "?"}${q}`;

describe("adherence access", () => {
  it("lets an admin bearer read every shape", async () => {
    const { app } = makeApp();
    for (const q of [
      "",
      "?itemRuns=all",
      "?itemId=t-1",
      "?itemRuns=all&itemId=t-1",
    ]) {
      expect([
        q,
        (await get(app, `${DEV_TASK}${q}`, "admin-tok")).status,
      ]).toEqual([q, 200]);
    }
  });

  it("carve-out: platform-read and platform-ops keys may read itemRuns=all without itemId", async () => {
    for (const tok of ["read-tok", "ops-tok"]) {
      const { app, calls } = makeApp();
      const res = await get(app, `${DEV_TASK}?itemRuns=all`, tok);
      expect([tok, res.status]).toEqual([tok, 200]);
      expect(calls).toHaveLength(1);
    }
  });

  it("carve-out is narrow: platform keys are refused without itemRuns=all or with an itemId", async () => {
    for (const tok of ["read-tok", "ops-tok"]) {
      for (const q of ["", "?itemId=t-1", "?itemRuns=all&itemId=t-1"]) {
        const { app, calls } = makeApp();
        const res = await get(app, `${DEV_TASK}${q}`, tok);
        expect([tok, q, res.status]).toEqual([tok, q, 403]);
        expect(calls).toHaveLength(0);
      }
    }
  });

  it("refuses an agent key and an account session, even with itemRuns=all", async () => {
    const { app } = makeApp();
    expect(
      (await get(app, `${DEV_TASK}?itemRuns=all`, "agent-tok")).status,
    ).toBe(403);
    const acct = viaAccountCaller("a@example.com");
    expect((await acct.app.request(`${DEV_TASK}?itemRuns=all`)).status).toBe(
      403,
    );
  });

  it("checks access before the not-configured 404", async () => {
    const { app } = makeApp({ configured: false });
    expect((await get(app, DEV_TASK, "read-tok")).status).toBe(403);
    expect((await get(app, DEV_TASK, "admin-tok")).status).toBe(404);
    expect(
      (await get(app, `${DEV_TASK}?itemRuns=all`, "read-tok")).status,
    ).toBe(404);
  });
});

describe("account-scoped adherence reads access", () => {
  for (const route of ACCOUNT_ROUTES) {
    const q = route === "adherence-compare" ? WINDOW : "";
    const url = (extra = "") =>
      withQuery(route, [q, extra].filter(Boolean).join("&") || "x=1");

    describe(route, () => {
      it("admin, platform-read and platform-ops may name any account", async () => {
        for (const tok of ["admin-tok", "read-tok", "ops-tok"]) {
          const { app } = makeApp();
          const res = await get(app, url("accountId=acct-z"), tok);
          expect([tok, res.status]).toEqual([tok, 200]);
        }
      });

      it("an account caller gets own account only", async () => {
        const own = viaAccountCaller("a@example.com");
        expect((await own.app.request(url())).status).toBe(200);
        expect((await own.app.request(url("accountId=acct-a"))).status).toBe(
          200,
        );
        expect((await own.app.request(url("accountId=acct-b"))).status).toBe(
          403,
        );
        const none = viaAccountCaller("none@example.com");
        expect((await none.app.request(url())).status).toBe(403);
      });

      it("refuses an agent key", async () => {
        const { app } = makeApp();
        expect((await get(app, url(), "agent-tok")).status).toBe(403);
      });

      it("checks the account before the not-configured 404", async () => {
        const denied = viaAccountCaller("none@example.com", {
          configured: false,
        });
        expect((await denied.app.request(url())).status).toBe(403);
        const { app } = makeApp({ configured: false });
        expect((await get(app, url(), "admin-tok")).status).toBe(404);
      });
    });
  }

  it("adherence-compare validates the period before the account check", async () => {
    const bad = `${WINDOW}&baselineFrom=2026-01-10T00:00:00.000Z&baselineTo=2026-01-01T00:00:00.000Z`;
    const denied = viaAccountCaller("none@example.com");
    expect(
      (await denied.app.request(`${BASE}/adherence-compare?${bad}`)).status,
    ).toBe(400);
    const wrongAccount = viaAccountCaller("a@example.com");
    expect(
      (
        await wrongAccount.app.request(
          `${BASE}/adherence-compare?${bad}&accountId=acct-b`,
        )
      ).status,
    ).toBe(400);
    // The same caller with a valid period is refused.
    expect(
      (await denied.app.request(`${BASE}/adherence-compare?${WINDOW}`)).status,
    ).toBe(403);
  });
});

describe("self-serve /agents/{id}/adherence scope", () => {
  const SELF = "/agents/agent-1/adherence";

  it("holds an agent key to the agent's own account", async () => {
    const { app, calls } = makeApp();
    expect((await get(app, SELF, "agent-tok")).status).toBe(200);
    expect(calls).toHaveLength(1);
    const [, , agentId, , opts] = calls[0] as unknown[];
    expect(agentId).toBe("agent-1");
    expect(opts).toEqual({ scope: { kind: "account", accountId: "acct-1" } });
  });

  it("scopes a platform admin's read to the agent's account too", async () => {
    const { app, calls } = makeApp();
    expect((await get(app, SELF, "admin-tok")).status).toBe(200);
    expect((calls[0] as unknown[])[4]).toEqual({
      scope: { kind: "account", accountId: "acct-1" },
    });
  });

  it("404s an unknown agent without reading", async () => {
    const { app, calls } = makeApp();
    const res = await get(app, "/agents/agent-x/adherence", "admin-tok");
    expect(res.status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});

describe("pre-rename dev-task-adherence routes", () => {
  it("404s the old fleet-wide and per-agent paths for an admin bearer", async () => {
    const { app, calls } = makeApp();
    for (const path of [
      `${BASE}/dev-task-adherence`,
      "/agents/agent-1/dev-task-adherence",
    ]) {
      expect([path, (await get(app, path, "admin-tok")).status]).toEqual([
        path,
        404,
      ]);
    }
    expect(calls).toHaveLength(0);
  });
});
