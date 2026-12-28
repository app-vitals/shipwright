/**
 * task-store/src/routes/ci-result-reads.smoke.test.ts
 *
 * Route contract for GET /ci-results and GET /ci-results/summary via
 * in-process app.request() with an in-memory read service: response shapes,
 * the scope the routes pass to the service, filter parsing and 400s.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "../access-policy.ts";
import { createTaskStoreApp } from "../app.ts";
import type {
  CiResultListFilter,
  CiResultReadServiceLike,
  CiSummaryFilter,
} from "../ci-result-read-service.ts";
import type { SessionServiceLike } from "../session-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";

function notImplemented<T extends object>(overrides: Partial<T>): T {
  return new Proxy(overrides as T, {
    get(target, name) {
      if (name in target) return target[name as keyof T];
      return async () => {
        throw new Error(`${String(name)} not implemented`);
      };
    },
  });
}

function makeApp() {
  const calls: {
    list: Array<{ scope: Principal; filter: CiResultListFilter }>;
    summary: Array<{ scope: Principal; filter: CiSummaryFilter }>;
  } = { list: [], summary: [] };
  const service: CiResultReadServiceLike = {
    async list(scope, filter) {
      calls.list.push({ scope, filter });
      return {
        results: [
          {
            id: "r1",
            accountId: "acct-a",
            prRecordId: null,
            repo: "org/repo",
            commitSha: "abc",
            workflowName: "CI",
            phase: "pre_merge",
            firstConclusion: "failure",
            finalConclusion: "success",
            attemptCount: 2,
            verdict: "flake",
            classification: null,
            failedJobNames: null,
            createdAt: new Date("2026-12-12T12:00:00Z"),
            updatedAt: new Date("2026-12-12T12:00:00Z"),
          },
        ],
        total: 1,
        nextCursor: null,
      };
    },
    async summary(scope, filter) {
      calls.summary.push({ scope, filter });
      return {
        groups: [
          {
            workflowName: "CI",
            phase: "pre_merge",
            failedFirstAttempt: 3,
            flake: 1,
            real: 1,
            unknown: 1,
            flakeRate: 0.5,
            denominator: 2,
            unknownShare: 1 / 3,
          },
        ],
      };
    },
  };
  const app = createTaskStoreApp({
    taskService: notImplemented<TaskServiceLike>({}),
    tokenService: notImplemented<TokenServiceLike>({
      async validate(raw: string) {
        if (raw === ADMIN_TOKEN) return { id: "tok-1", agentId: null };
        if (raw === AGENT_TOKEN) return { id: "tok-2", agentId: "agent-1" };
        return null;
      },
    }),
    sessionService: notImplemented<SessionServiceLike>({}),
    ciResultReadService: service,
    scopeResolver: async () => ({
      repos: ["org/repo"],
      accountId: "acct-a",
    }),
  });
  return { app, calls };
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

describe("GET /ci-results", () => {
  it("returns { results, total, limit, nextCursor } and scopes an agent to its account and repos", async () => {
    const { app, calls } = makeApp();
    const res = await app.request("/ci-results", {
      headers: auth(AGENT_TOKEN),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "limit",
      "nextCursor",
      "results",
      "total",
    ]);
    const row = (body.results as Array<Record<string, unknown>>)[0];
    expect(row).toMatchObject({
      workflowName: "CI",
      phase: "pre_merge",
      verdict: "flake",
      attemptCount: 2,
    });
    expect(calls.list[0]?.scope).toMatchObject({
      accountId: "acct-a",
      repos: ["org/repo"],
    });
  });

  it("passes every filter through", async () => {
    const { app, calls } = makeApp();
    const q = new URLSearchParams({
      repo: "org/repo",
      workflowName: "CI",
      phase: "post_merge",
      verdict: "real",
      since: "2026-12-01T00:00:00Z",
      until: "2026-12-10T00:00:00Z",
      limit: "5",
    });
    const res = await app.request(`/ci-results?${q}`, {
      headers: auth(ADMIN_TOKEN),
    });
    expect(res.status).toBe(200);
    expect(calls.list[0]?.filter).toMatchObject({
      repo: "org/repo",
      workflowName: "CI",
      phase: "post_merge",
      verdict: "real",
      since: "2026-12-01T00:00:00Z",
      until: "2026-12-10T00:00:00Z",
      limit: 5,
    });
    expect(calls.list[0]?.scope).toMatchObject({
      agentId: null,
      accountId: null,
      repos: null,
    });
  });

  it("rejects a bad phase, verdict or timestamp with 400", async () => {
    const { app, calls } = makeApp();
    for (const q of ["phase=nope", "verdict=nope", "since=yesterday"]) {
      const res = await app.request(`/ci-results?${q}`, {
        headers: auth(ADMIN_TOKEN),
      });
      expect(res.status).toBe(400);
    }
    expect(calls.list).toHaveLength(0);
  });

  it("requires a token", async () => {
    const { app } = makeApp();
    expect((await app.request("/ci-results")).status).toBe(401);
  });
});

describe("GET /ci-results/summary", () => {
  it("returns { groups } with the rate, denominator and unknown share", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      "/ci-results/summary?repo=org/repo&workflowName=CI&phase=pre_merge",
      { headers: auth(AGENT_TOKEN) },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      groups: Array<Record<string, unknown>>;
    };
    expect(Object.keys(body)).toEqual(["groups"]);
    expect(Object.keys(body.groups[0] ?? {}).sort()).toEqual([
      "denominator",
      "failedFirstAttempt",
      "flake",
      "flakeRate",
      "phase",
      "real",
      "unknown",
      "unknownShare",
      "workflowName",
    ]);
    expect(calls.summary[0]?.filter).toMatchObject({
      repo: "org/repo",
      workflowName: "CI",
      phase: "pre_merge",
    });
    expect(calls.summary[0]?.scope.accountId).toBe("acct-a");
  });

  it("rejects a bad phase with 400", async () => {
    const { app } = makeApp();
    const res = await app.request("/ci-results/summary?phase=nope", {
      headers: auth(ADMIN_TOKEN),
    });
    expect(res.status).toBe(400);
  });
});
