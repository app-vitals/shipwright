/**
 * task-store/src/prs.commits-after-open.smoke.test.ts
 *
 * HTTP-contract smoke tests for the commit-count fields on PATCH /prs/:id and
 * the derived commitsAfterOpen on GET /prs and GET /prs/:id. In-process via
 * app.request() against a stub service.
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

function baseRow(over: Row = {}): Row {
  return {
    id: "p1",
    accountId: "acct",
    repo: "org/r",
    prNumber: 7,
    state: "open",
    reviewState: "pending",
    commitsAtOpen: null,
    commitsAtMerge: null,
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

function patch(app: ReturnType<typeof makeApp>, body: unknown) {
  return app.request("/prs/p1", {
    method: "PATCH",
    headers: ADMIN,
    body: JSON.stringify(body),
  });
}

describe("PR commit counts (smoke)", () => {
  it("PATCH accepts both counts, forwards them, and returns commitsAfterOpen", async () => {
    const updates: Row[] = [];
    const res = await patch(makeApp(baseRow(), updates), {
      commitsAtOpen: 2,
      commitsAtMerge: 5,
    });
    expect(res.status).toBe(200);
    expect(updates[0]).toEqual({ commitsAtOpen: 2, commitsAtMerge: 5 });
    const body = (await res.json()) as Row;
    expect(body.commitsAtOpen).toBe(2);
    expect(body.commitsAtMerge).toBe(5);
    expect(body.commitsAfterOpen).toBe(3);
  });

  it("PATCH rejects a non-integer or negative count with 400", async () => {
    const app = makeApp(baseRow());
    for (const bad of [-1, 1.5, "3", true]) {
      const res = await patch(app, { commitsAtOpen: bad });
      expect(res.status).toBe(400);
    }
  });

  it("PATCH with a null count writes nothing (null is not stored)", async () => {
    const updates: Row[] = [];
    const res = await patch(makeApp(baseRow(), updates), {
      commitsAtMerge: null,
      state: "merged",
    });
    expect(res.status).toBe(200);
    expect(updates[0]).toEqual({ state: "merged" });
  });

  it("GET /prs/:id returns raw counts and commitsAfterOpen null when no count at open", async () => {
    const res = await makeApp(baseRow({ commitsAtMerge: 4 })).request(
      "/prs/p1",
      { headers: ADMIN },
    );
    const body = (await res.json()) as Row;
    expect(body.commitsAtOpen).toBeNull();
    expect(body.commitsAtMerge).toBe(4);
    expect(body.commitsAfterOpen).toBeNull();
  });

  it("GET /prs/:id returns 0 and both raw counts when merge is lower than open", async () => {
    const res = await makeApp(
      baseRow({ commitsAtOpen: 6, commitsAtMerge: 4 }),
    ).request("/prs/p1", { headers: ADMIN });
    const body = (await res.json()) as Row;
    expect(body.commitsAtOpen).toBe(6);
    expect(body.commitsAtMerge).toBe(4);
    expect(body.commitsAfterOpen).toBe(0);
  });

  it("GET /prs list includes commitsAfterOpen on each record", async () => {
    const res = await makeApp(
      baseRow({ commitsAtOpen: 1, commitsAtMerge: 3 }),
    ).request("/prs", { headers: ADMIN });
    const body = (await res.json()) as { prs: Row[] };
    expect(body.prs[0]?.commitsAfterOpen).toBe(2);
  });

  it("GET /prs?fields= with both raw counts projects commitsAfterOpen", async () => {
    const res = await makeApp(
      baseRow({ commitsAtOpen: 1, commitsAtMerge: 3 }),
    ).request("/prs?fields=commitsAtOpen,commitsAtMerge", { headers: ADMIN });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { prs: Row[] };
    expect(body.prs[0]?.commitsAtOpen).toBe(1);
    expect(body.prs[0]?.commitsAtMerge).toBe(3);
    expect(body.prs[0]?.commitsAfterOpen).toBe(2);
  });

  it("GET /prs?fields= with only one raw count omits commitsAfterOpen", async () => {
    const app = makeApp(baseRow({ commitsAtOpen: 1, commitsAtMerge: 3 }));
    for (const fields of ["commitsAtOpen", "commitsAtMerge"]) {
      const res = await app.request(`/prs?fields=${fields}`, {
        headers: ADMIN,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { prs: Row[] };
      expect(body.prs[0]).not.toHaveProperty("commitsAfterOpen");
    }
  });
});
