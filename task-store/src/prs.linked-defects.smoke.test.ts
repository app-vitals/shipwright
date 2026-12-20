/**
 * task-store/src/prs.linked-defects.smoke.test.ts
 *
 * quality-recording 7.1 route contract: GET /prs/:id and GET /prs ask the
 * service for the derived linkedDefects count and return it on the record.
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

type Calls = { get: unknown[]; list: unknown[] };
const fresh = (): Calls => ({ get: [], list: [] });

function makeApp(calls: Calls) {
  const row = (opts?: { withLinkedDefects?: boolean }) => ({
    id: "p1",
    accountId: "acct",
    repo: "org/r",
    prNumber: 12,
    state: "open",
    reviewState: "pending",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    findings: [],
    events: [],
    ...(opts?.withLinkedDefects ? { linkedDefects: 1 } : {}),
  });
  const prService = {
    async get(
      _p: Principal,
      _id: string,
      opts?: { withLinkedDefects?: boolean },
    ) {
      calls.get.push(opts);
      return row(opts);
    },
    async list(_p: Principal, filters?: { withLinkedDefects?: boolean }) {
      calls.list.push(filters?.withLinkedDefects);
      return {
        prs: [row(filters)],
        total: 1,
        limit: 50,
        nextCursor: null,
      };
    },
  } as unknown as PullRequestServiceLike;
  return createTaskStoreApp({
    taskService: {} as TaskServiceLike,
    tokenService,
    pullRequestService: prService,
    sessionService: {} as SessionServiceLike,
  });
}

describe("PR linkedDefects (smoke)", () => {
  it("GET /prs/:id returns linkedDefects from the service", async () => {
    const calls = fresh();
    const res = await makeApp(calls).request("/prs/p1", { headers: ADMIN });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>).linkedDefects).toBe(
      1,
    );
    expect(calls.get[0]).toMatchObject({ withLinkedDefects: true });
  });

  it("GET /prs returns linkedDefects on each record", async () => {
    const calls = fresh();
    const res = await makeApp(calls).request("/prs", { headers: ADMIN });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { prs: Record<string, unknown>[] };
    expect(body.prs[0]?.linkedDefects).toBe(1);
    expect(calls.list[0]).toBe(true);
  });
});
