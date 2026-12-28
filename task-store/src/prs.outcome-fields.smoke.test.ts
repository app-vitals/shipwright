/**
 * task-store/src/prs.outcome-fields.smoke.test.ts
 *
 * quality-recording 8.2 route contract: GET /prs/:id asks the service for the
 * outcome fields plus coverage; GET /prs asks for the list-safe fields only.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import type { PullRequestServiceLike } from "./pull-request-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const ADMIN = { Authorization: "Bearer admin-token" };
const tokenService: TokenServiceLike = {
  async create() {
    throw new Error("not implemented");
  },
  async validate(raw: string) {
    return raw === "admin-token" ? { id: "tok-1", agentId: null } : null;
  },
  async revoke() {
    return null;
  },
  async list() {
    return [];
  },
  async update() {
    return null;
  },
};

type Opts = { withOutcomeFields?: boolean; withCoverage?: boolean };
const calls: { get: Opts[]; list: Opts[] } = { get: [], list: [] };

function makeApp() {
  const row = (opts?: Opts) => ({
    id: "p1",
    accountId: "acct",
    repo: "org/r",
    prNumber: 12,
    state: "merged",
    reviewState: "approved",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    findings: [],
    events: [],
    ...(opts?.withOutcomeFields
      ? {
          mainGreen: "pass",
          held: true,
          strictPerfect: true,
          coverageLinesDelta: opts.withCoverage ? 1.5 : null,
        }
      : {}),
  });
  const prService = {
    async get(_p: Principal, _id: string, opts?: Opts) {
      calls.get.push(opts ?? {});
      return row(opts);
    },
    async list(_p: Principal, filters?: Opts) {
      calls.list.push(filters ?? {});
      return { prs: [row(filters)], total: 1, limit: 50, nextCursor: null };
    },
  } as unknown as PullRequestServiceLike;
  return createTaskStoreApp({
    taskService: {} as TaskServiceLike,
    tokenService,
    pullRequestService: prService,
    sessionService: {} as SessionServiceLike,
  });
}

describe("PR outcome fields (smoke)", () => {
  it("GET /prs/:id returns all four fields, with coverage", async () => {
    const res = await makeApp().request("/prs/p1", { headers: ADMIN });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      mainGreen: "pass",
      held: true,
      strictPerfect: true,
      coverageLinesDelta: 1.5,
    });
    expect(calls.get.at(-1)).toMatchObject({
      withOutcomeFields: true,
      withCoverage: true,
    });
  });

  it("GET /prs returns the list-safe fields and null coverage", async () => {
    const res = await makeApp().request("/prs", { headers: ADMIN });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { prs: Record<string, unknown>[] };
    expect(body.prs[0]).toMatchObject({
      mainGreen: "pass",
      held: true,
      strictPerfect: true,
      coverageLinesDelta: null,
    });
    expect(calls.list.at(-1)?.withOutcomeFields).toBe(true);
    expect(calls.list.at(-1)?.withCoverage).toBeUndefined();
  });
});
