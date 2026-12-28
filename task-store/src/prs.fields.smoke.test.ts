/**
 * task-store/src/prs.fields.smoke.test.ts
 *
 * HTTP-contract smoke tests for GET /prs?fields= (projection shape, unknown
 * field 400, limit rule, forwarding). In-process via app.request().
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import type {
  PullRequestListFilters,
  PullRequestServiceLike,
} from "./pull-request-service.ts";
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

/** A full-width row, as the service returns it (sort fields included). */
const ROW = {
  id: "p1",
  repo: "org/r",
  prNumber: 7,
  state: "open",
  reviewState: "pending",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  findings: [],
  events: [],
};

function makeApp(captured: PullRequestListFilters[] = []) {
  const prService = new Proxy(
    {
      async list(_p: Principal, filters?: PullRequestListFilters) {
        captured.push({ ...filters });
        return {
          prs: [{ ...ROW }],
          total: 1,
          limit: filters?.limit ?? 50,
          nextCursor: null,
        };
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

describe("GET /prs?fields= (smoke)", () => {
  it("returns exactly id plus the requested fields, envelope unchanged", async () => {
    const res = await makeApp().request("/prs?fields=state,repo", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "limit",
      "nextCursor",
      "prs",
      "total",
    ]);
    expect(body.prs).toEqual([{ id: "p1", state: "open", repo: "org/r" }]);
  });

  it("strips the internal cursor sort fields unless requested", async () => {
    const res = await makeApp().request("/prs?fields=createdAt", {
      headers: ADMIN,
    });
    const body = (await res.json()) as { prs: Record<string, unknown>[] };
    expect(Object.keys(body.prs[0] ?? {})).toEqual(["id", "createdAt"]);
  });

  it("forwards the parsed projection to list()", async () => {
    const captured: PullRequestListFilters[] = [];
    await makeApp(captured).request("/prs?fields=state,prNumber&blocked=true", {
      headers: ADMIN,
    });
    expect(captured[0]?.fields?.requested).toEqual(["state", "prNumber"]);
    expect(captured[0]?.blocked).toBe(true);
  });

  it("does not pass a projection without fields, and leaves records untouched", async () => {
    const captured: PullRequestListFilters[] = [];
    const res = await makeApp(captured).request("/prs", { headers: ADMIN });
    expect(captured[0]?.fields).toBeUndefined();
    const body = (await res.json()) as { prs: Record<string, unknown>[] };
    expect(Object.keys(body.prs[0] ?? {}).sort()).toEqual(
      Object.keys(ROW).sort(),
    );
  });

  it("400s on an unknown field and names it", async () => {
    const res = await makeApp().request("/prs?fields=state,notAField", {
      headers: ADMIN,
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("notAField");
  });

  it("accepts limit=1000 with fields and rejects 1001", async () => {
    const app = makeApp();
    expect(
      (await app.request("/prs?fields=state&limit=1000", { headers: ADMIN }))
        .status,
    ).toBe(200);
    expect(
      (await app.request("/prs?fields=state&limit=1001", { headers: ADMIN }))
        .status,
    ).toBe(400);
  });

  it("leaves the limit rule unchanged without fields", async () => {
    const captured: PullRequestListFilters[] = [];
    const res = await makeApp(captured).request("/prs?limit=5000", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    expect(captured[0]?.limit).toBe(5000);
  });
});
