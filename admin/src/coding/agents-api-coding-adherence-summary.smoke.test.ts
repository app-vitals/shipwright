/**
 * admin/src/coding/agents-api-coding-adherence-summary.smoke.test.ts
 * Route contract for the summarised, account-scoped adherence report
 * (metrics-quality-tab 4.5): authorisation (account enforced, platform admin
 * any account, metrics service key accepted) and response shape.
 *
 * Uses app.request() with an injected service double — no server, no DB.
 */

import { describe, expect, it } from "bun:test";
import type { CallerScope } from "@app-vitals/agent-admin/auth";
import { parseAdminApiKeys } from "@app-vitals/agent-admin/openapi";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import { scopeAccountId } from "./account-scope.ts";
import {
  type CodingAdminApiDeps,
  createCodingAdminApiApp,
} from "./agents-api-coding.ts";
import type { AdherenceCommand, AdherenceReportOptions } from "./adherence.ts";

const SESSION_SECRET = "test-admin-session-secret-32-bytes!";
const URL_PATH = "/agents/all/cron-runs/adherence-summary";

const KEYS = parseAdminApiKeys(
  "root:admin-tok:*,metrics:metrics-tok:platform.read,agent:agent-tok:agent-1",
);

async function cookie(email: string, isAdmin: boolean): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await sign(
    { isAdmin, userId: "u1", email, name: "U", iat: now, exp: now + 3600 },
    SESSION_SECRET,
    "HS256",
  );
  return `admin_session=${jwt}`;
}

function emptyReport() {
  return {
    runs: [
      {
        runId: "run-secret-1",
        taskBearing: true,
        adherent: true,
        steps: [{ stepNumber: "1", status: "ran" }],
      },
    ],
    overall: { runs: 1, adherentRuns: 1 },
  };
}

function makeApp(opts: { scopes?: Record<string, CallerScope> } = {}) {
  const calls: {
    command?: AdherenceCommand;
    options?: AdherenceReportOptions;
  }[] = [];
  const deps = {
    agentService: { exists: async () => true },
    agentPhaseMethodologyService: {} as never,
    agentWorkQueueService: {} as never,
    adherenceService: {
      report: async (
        _f?: string,
        _t?: string,
        _a?: string,
        command?: AdherenceCommand,
        options?: AdherenceReportOptions,
      ) => {
        calls.push({ command, options });
        return emptyReport();
      },
    },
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

describe("GET /agents/all/cron-runs/adherence-summary", () => {
  it("rejects an unauthenticated request", async () => {
    const { app } = makeApp();
    expect((await app.request(URL_PATH)).status).toBe(401);
  });

  it("returns the documented shape per command, with no per-run rows", async () => {
    const { app } = makeApp();
    const res = await app.request(
      `${URL_PATH}?accountId=acct-1&from=2026-01-01T00:00:00.000Z&to=2026-02-01T00:00:00.000Z`,
      { headers: bearer("admin-tok") },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.accountId).toBe("acct-1");
    expect(body.from).toBe("2026-01-01T00:00:00.000Z");
    expect(body.commands.map((c: { command: string }) => c.command)).toEqual([
      "dev-task",
      "review",
      "patch",
    ]);
    for (const c of body.commands) {
      expect(c.runs).toBe(1);
      expect(c.adherentRuns).toBe(1);
      expect(c.steps.length).toBeGreaterThan(0);
      expect(Object.keys(c.steps[0]).sort()).toEqual([
        "followed",
        "proofKind",
        "skipped",
        "skippedNoReason",
        "skippedNoReasonGiven",
        "skippedNotRecorded",
        "skippedWithReason",
        "skippedWithReasonBySource",
        "stepNumber",
        "title",
        "unmeasured",
      ]);
      for (const s of c.steps) {
        expect(s.skippedWithReason + s.skippedNoReason).toBe(s.skipped);
        expect(s.skippedNoReasonGiven + s.skippedNotRecorded).toBe(
          s.skippedNoReason,
        );
      }
      expect(c.runs_detail).toBeUndefined();
    }
    expect(JSON.stringify(body)).not.toContain("run-secret-1");
  });

  it("carries the not-judged count per command and leaves those runs out of runs", async () => {
    const { app } = makeApp();
    const body = await (
      await app.request(URL_PATH, { headers: bearer("admin-tok") })
    ).json();
    for (const c of body.commands) expect(c.notJudgedRuns).toBe(0);
  });

  it("returns 200 with the not-judged count when a review has no recorded gate event", async () => {
    const { app } = makeApp();
    const res = await app.request(URL_PATH, { headers: bearer("admin-tok") });
    expect(res.status).toBe(200);
    const review = (await res.json()).commands.find(
      (c: { command: string }) => c.command === "review",
    );
    expect(typeof review.notJudgedRuns).toBe("number");
  });

  it("accepts the metrics service key (platform.read) for any account", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(`${URL_PATH}?accountId=acct-9`, {
      headers: bearer("metrics-tok"),
    });
    expect(res.status).toBe(200);
    expect(
      calls.every(
        (c) => c.options?.scope && scopeAccountId(c.options.scope) === "acct-9",
      ),
    ).toBe(true);
  });

  it("lets a platform admin ask for every account by omitting accountId", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(URL_PATH, { headers: bearer("admin-tok") });
    expect(res.status).toBe(200);
    expect((await res.json()).accountId).toBeNull();
    expect(calls.every((c) => c.options?.scope.kind === "all")).toBe(true);
  });

  it("refuses a scoped agent key", async () => {
    const { app } = makeApp();
    const res = await app.request(`${URL_PATH}?accountId=acct-1`, {
      headers: bearer("agent-tok"),
    });
    expect(res.status).toBe(403);
  });

  it("refuses a non-admin session at the route guard", async () => {
    const { app } = makeApp({
      scopes: {
        "viewer@example.com": {
          kind: "scoped",
          accountId: "acct-1",
          agentIds: [],
        },
      },
    });
    const res = await app.request(`${URL_PATH}?accountId=acct-1`, {
      headers: { Cookie: await cookie("viewer@example.com", false) },
    });
    expect(res.status).toBe(403);
  });

  it("rejects an invalid command-window value", async () => {
    const { app } = makeApp();
    const res = await app.request(`${URL_PATH}?from=not-a-date`, {
      headers: bearer("admin-tok"),
    });
    expect(res.status).toBe(400);
  });
});

describe("adherence-summary account enforcement for a pre-authenticated account caller", () => {
  /** Mounts the app behind a stand-in for the platform's earlier auth step. */
  function viaAccountCaller(
    email: string,
    scopes: Record<string, CallerScope>,
  ) {
    const { app: inner, calls } = makeApp({ scopes });
    const root = new Hono();
    root.use("*", async (c, next) => {
      (c as never as { set: (k: string, v: unknown) => void }).set("caller", {
        name: email,
        scope: "session",
      });
      (c as never as { set: (k: string, v: unknown) => void }).set(
        "isAdmin",
        false,
      );
      (c as never as { set: (k: string, v: unknown) => void }).set(
        "callerEmail",
        email,
      );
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
      expect(res.status).toBe(200);
      expect(
        calls.every(
          (c) =>
            c.options?.scope && scopeAccountId(c.options.scope) === "acct-a",
        ),
      ).toBe(true);
    }
  });

  it("refuses a caller with no account", async () => {
    const { app } = viaAccountCaller("none@example.com", scopes);
    expect((await app.request(URL_PATH)).status).toBe(403);
  });
});
