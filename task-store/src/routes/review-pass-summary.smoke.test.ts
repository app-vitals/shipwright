/**
 * task-store/src/routes/review-pass-summary.smoke.test.ts
 *
 * Route contract for GET /review-passes/summary via in-process app.request()
 * with an in-memory service: response shape, the scope the route passes to
 * the service, filter parsing and 400s.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "../access-policy.ts";
import { createTaskStoreApp } from "../app.ts";
import type {
  ReviewPassSummaryFilter,
  ReviewPassSummaryServiceLike,
} from "../review-pass-summary-service.ts";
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
  const calls: Array<{
    scope: Principal;
    filter: ReviewPassSummaryFilter;
  }> = [];
  const service: ReviewPassSummaryServiceLike = {
    async summary(scope, filter) {
      calls.push({ scope, filter });
      return {
        reviewers: [
          {
            reviewerType: "shipwright:code-reviewer",
            passes: 3,
            returned: 5,
            survived: 4,
            posted: 3,
            caughtAlone: 2,
            alsoRaised: 1,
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
    reviewPassSummaryService: service,
    scopeResolver: async () => ({ repos: ["org/repo"], accountId: "acct-a" }),
  });
  return { app, calls };
}

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

describe("GET /review-passes/summary", () => {
  it("returns the six counts per reviewer type, scoped to the agent's account and repos", async () => {
    const { app, calls } = makeApp();
    const res = await app.request("/review-passes/summary", {
      headers: auth(AGENT_TOKEN),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      reviewers: Array<Record<string, unknown>>;
    };
    expect(body.reviewers[0]).toEqual({
      reviewerType: "shipwright:code-reviewer",
      passes: 3,
      returned: 5,
      survived: 4,
      posted: 3,
      caughtAlone: 2,
      alsoRaised: 1,
    });
    expect(calls[0]?.scope).toMatchObject({
      accountId: "acct-a",
      repos: ["org/repo"],
    });
  });

  it("passes repo, since and until through", async () => {
    const { app, calls } = makeApp();
    const q = new URLSearchParams({
      repo: "org/repo",
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-10T00:00:00.000Z",
    });
    const res = await app.request(`/review-passes/summary?${q}`, {
      headers: auth(AGENT_TOKEN),
    });
    expect(res.status).toBe(200);
    expect(calls[0]?.filter).toEqual({
      repo: "org/repo",
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-10T00:00:00.000Z",
    });
  });

  it("400s on a bad timestamp", async () => {
    const { app } = makeApp();
    const res = await app.request("/review-passes/summary?since=nope", {
      headers: auth(AGENT_TOKEN),
    });
    expect(res.status).toBe(400);
  });

  it("401s without a token", async () => {
    const { app } = makeApp();
    const res = await app.request("/review-passes/summary");
    expect(res.status).toBe(401);
  });

  it("lets an admin token through unscoped", async () => {
    const { app, calls } = makeApp();
    const res = await app.request("/review-passes/summary", {
      headers: auth(ADMIN_TOKEN),
    });
    expect(res.status).toBe(200);
    expect(calls[0]?.scope.accountId).toBeNull();
  });
});
