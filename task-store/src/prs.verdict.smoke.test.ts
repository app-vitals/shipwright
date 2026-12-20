/**
 * task-store/src/prs.verdict.smoke.test.ts
 * HTTP-contract smoke tests: the quality verdict is returned on PR reads and
 * is not writable through PATCH /prs/:id. In-process via app.request().
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import type { PullRequestServiceLike } from "./pull-request-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const ADMIN = {
  Authorization: "Bearer admin-token",
  "Content-Type": "application/json",
};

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

type Row = Record<string, unknown>;

const VERDICT: Row = {
  verdictOutcome: "missed",
  verdictCommits: "miss",
  verdictCi: "pass",
  verdictReview: "unknown",
  verdictMissedParts: ["commits"],
  verdictEvaluatedAt: "2026-12-12T00:00:00.000Z",
};

function baseRow(over: Row = {}): Row {
  return {
    id: "p1",
    accountId: "acct",
    repo: "org/r",
    prNumber: 7,
    state: "merged",
    reviewState: "approved",
    commitsAtOpen: 1,
    commitsAtMerge: 3,
    verdictOutcome: null,
    verdictCommits: null,
    verdictCi: null,
    verdictReview: null,
    verdictMissedParts: [],
    verdictEvaluatedAt: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    findings: [],
    events: [],
    ...over,
  };
}

function makeApp(row: Row, updates: Row[] = []) {
  const prService = new Proxy(
    {
      async get() {
        return row;
      },
      async list() {
        return { prs: [row], total: 1, limit: 50, nextCursor: null };
      },
      async update(_p: Principal, _id: string, data: Row) {
        updates.push(data);
        return { ...row, ...data };
      },
    } as unknown as PullRequestServiceLike,
    {
      get(target, prop) {
        if (prop in target)
          return (target as unknown as Record<string | symbol, unknown>)[prop];
        return async () => {
          throw new Error(`not implemented: ${String(prop)}`);
        };
      },
    },
  );
  return createTaskStoreApp({
    taskService: {} as TaskServiceLike,
    tokenService,
    pullRequestService: prService,
    sessionService: {} as SessionServiceLike,
  });
}

describe("PR quality verdict (smoke)", () => {
  it("GET /prs/:id returns the verdict fields", async () => {
    const res = await makeApp(baseRow(VERDICT)).request("/prs/p1", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Row;
    expect(body).toMatchObject(VERDICT);
  });

  it("GET /prs/:id returns a never-evaluated verdict as null and []", async () => {
    const body = (await (
      await makeApp(baseRow()).request("/prs/p1", { headers: ADMIN })
    ).json()) as Row;
    expect(body.verdictOutcome).toBeNull();
    expect(body.verdictMissedParts).toEqual([]);
    expect(body.verdictEvaluatedAt).toBeNull();
  });

  it("GET /prs list includes the verdict on each record", async () => {
    const res = await makeApp(baseRow(VERDICT)).request("/prs", {
      headers: ADMIN,
    });
    const body = (await res.json()) as { prs: Row[] };
    expect(body.prs[0]).toMatchObject(VERDICT);
  });

  it("GET /prs?fields= can project the verdict columns", async () => {
    const res = await makeApp(baseRow(VERDICT)).request(
      "/prs?fields=verdictOutcome,verdictMissedParts",
      { headers: ADMIN },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { prs: Row[] };
    expect(body.prs[0]?.verdictOutcome).toBe("missed");
    expect(body.prs[0]?.verdictMissedParts).toEqual(["commits"]);
  });

  it("PATCH cannot write the verdict columns", async () => {
    const updates: Row[] = [];
    const res = await makeApp(baseRow(), updates).request("/prs/p1", {
      method: "PATCH",
      headers: ADMIN,
      body: JSON.stringify({ state: "merged", verdictOutcome: "perfect" }),
    });
    expect(res.status).toBe(200);
    expect(updates[0]).toEqual({ state: "merged" });
  });
});
