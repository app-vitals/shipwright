/**
 * task-store/src/routes/ci-results.smoke.test.ts
 *
 * Route contract for the CI results on PATCH /prs/:id (`ciResults`,
 * `ciFinalize`), GET /prs/:id/ci-results and GET /prs?ciChecked (pipeline-
 * friction 2.2) via in-process app.request() with an in-memory PR service.
 *
 * Covers:
 *   - PATCH with ciResults reaches the service and returns the PR record
 *   - PATCH with only ciResults (even an empty batch) is not "no fields"
 *   - PATCH 400 on a malformed batch; the service is never called
 *   - PATCH with none of the new fields still succeeds (older callers)
 *   - GET /prs/:id/ci-results returns { results }; 404 for another account
 *   - GET /prs?ciChecked=false reaches the list filter
 */

import { describe, expect, it } from "bun:test";
import {
  assertCanAccessPullRequest,
  type Principal,
} from "../access-policy.ts";
import { createTaskStoreApp } from "../app.ts";
import { NotFoundError } from "../errors.ts";
import type { PullRequest } from "../index.ts";
import type {
  PullRequestServiceLike,
  PullRequestUpdate,
} from "../pull-request-service.ts";
import type { SessionServiceLike } from "../session-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";
const REPO = "org/repo";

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
  const pr = {
    id: "pr-a",
    accountId: "acct-a",
    repo: REPO,
    prNumber: 7,
    ciCheckedAt: null,
    ciBaseRed: null,
  } as unknown as PullRequest;
  const other = { ...pr, id: "pr-b", accountId: "acct-b" } as PullRequest;
  const updates: PullRequestUpdate[] = [];
  const listFilters: Array<{ ciChecked?: boolean }> = [];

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
    pullRequestService: notImplemented<PullRequestServiceLike>({
      async get(principal: Principal, id: string) {
        const row = [pr, other].find((p) => p.id === id) ?? null;
        if (row) assertCanAccessPullRequest(principal, row);
        return row;
      },
      async update(_p: Principal, _id: string, data: PullRequestUpdate) {
        updates.push(data);
        return {
          ...pr,
          ciCheckedAt: "2026-12-12T12:00:00.000Z",
          ciBaseRed: false,
        };
      },
      async listCiResults(principal: Principal, id: string) {
        const row = [pr, other].find((p) => p.id === id);
        if (!row) throw new NotFoundError("pr not found");
        assertCanAccessPullRequest(principal, row);
        return [
          {
            id: "r1",
            accountId: "acct-a",
            prRecordId: "pr-a",
            repo: REPO,
            commitSha: "abc",
            workflowName: "CI",
            phase: "post_merge",
            firstConclusion: "failure",
            finalConclusion: "success",
            attemptCount: 2,
            verdict: "flake",
            classification: null,
            failedJobNames: null,
            createdAt: new Date("2026-12-12T12:00:00.000Z"),
            updatedAt: new Date("2026-12-12T12:00:00.000Z"),
          },
        ];
      },
      async list(_p: Principal, filters?: { ciChecked?: boolean }) {
        listFilters.push({ ciChecked: filters?.ciChecked });
        return { prs: [], total: 0, limit: 50 };
      },
    }),
    scopeResolver: async () => ({ repos: [REPO], accountId: "acct-a" }),
  });
  return { app, updates, listFilters };
}

const headers = {
  Authorization: `Bearer ${ADMIN_TOKEN}`,
  "content-type": "application/json",
};

const RESULT = {
  commitSha: "abc",
  workflowName: "CI",
  phase: "post_merge",
  firstConclusion: "failure",
  finalConclusion: "success",
  attemptCount: 2,
};

function patch(app: ReturnType<typeof makeApp>["app"], body: unknown) {
  return app.request("/prs/pr-a", {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
}

describe("PATCH /prs/:id ciResults", () => {
  it("passes the batch and ciFinalize to the service and returns the PR", async () => {
    const { app, updates } = makeApp();
    const res = await patch(app, { ciResults: [RESULT], ciFinalize: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ciBaseRed).toBe(false);
    expect(body.ciCheckedAt).toBe("2026-12-12T12:00:00.000Z");
    expect(updates[0]?.ciResults).toEqual([RESULT] as never);
    expect(updates[0]?.ciFinalize).toBe(true);
  });

  it("accepts an empty batch alone (a PR with no runs)", async () => {
    const { app, updates } = makeApp();
    const res = await patch(app, { ciResults: [] });
    expect(res.status).toBe(200);
    expect(updates[0]?.ciResults).toEqual([]);
    expect(updates[0]?.ciFinalize).toBe(false);
  });

  it("400 on a malformed batch and never calls the service", async () => {
    const { app, updates } = makeApp();
    for (const ciResults of [
      "nope",
      [{ ...RESULT, phase: "later" }],
      [{ ...RESULT, attemptCount: 0 }],
      [RESULT, RESULT],
    ]) {
      const res = await patch(app, { ciResults });
      expect(res.status).toBe(400);
    }
    expect(updates).toHaveLength(0);
  });

  it("older callers sending none of the new fields still succeed", async () => {
    const { app, updates } = makeApp();
    const res = await patch(app, { commitsAtOpen: 2 });
    expect(res.status).toBe(200);
    expect(updates[0]?.ciResults).toBeUndefined();
  });
});

describe("GET /prs/:id/ci-results", () => {
  it("returns { results }", async () => {
    const { app } = makeApp();
    const res = await app.request("/prs/pr-a/ci-results", { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: Array<{ verdict: string }> };
    expect(body.results).toHaveLength(1);
    expect(body.results[0]?.verdict).toBe("flake");
  });

  it("404 for a PR in another account", async () => {
    const { app } = makeApp();
    const agentHeaders = { Authorization: `Bearer ${AGENT_TOKEN}` };
    const res = await app.request("/prs/pr-b/ci-results", {
      headers: agentHeaders,
    });
    expect(res.status).toBe(404);
  });
});

describe("GET /prs?ciChecked", () => {
  it("passes ciChecked=false to the list filter", async () => {
    const { app, listFilters } = makeApp();
    const res = await app.request("/prs?state=merged&ciChecked=false", {
      headers,
    });
    expect(res.status).toBe(200);
    expect(listFilters[0]?.ciChecked).toBe(false);
  });
});
