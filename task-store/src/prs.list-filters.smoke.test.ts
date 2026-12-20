/**
 * HTTP-contract smoke tests for GET /prs?verdict=, ?session= and
 * ?blocked=false (parsing, forwarding, enum 400). In-process via app.request().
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

function makeApp(captured: PullRequestListFilters[]) {
  const prService = new Proxy(
    {
      async list(_p: Principal, filters?: PullRequestListFilters) {
        captured.push({ ...filters });
        return {
          prs: [],
          total: 0,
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

async function get(qs: string) {
  const captured: PullRequestListFilters[] = [];
  const res = await makeApp(captured).request(`/prs${qs}`, { headers: ADMIN });
  return { res, captured };
}

describe("GET /prs verdict/session/blocked=false (smoke)", () => {
  it.each(["perfect", "missed"])("forwards verdict=%s", async (v) => {
    const { res, captured } = await get(`?verdict=${v}`);
    expect(res.status).toBe(200);
    expect(captured[0]?.verdict).toBe(v as "perfect" | "missed");
  });

  it("400s on an invalid verdict", async () => {
    const { res, captured } = await get("?verdict=blank");
    expect(res.status).toBe(400);
    expect(captured).toHaveLength(0);
  });

  it("forwards session", async () => {
    const { res, captured } = await get("?session=sess-x");
    expect(res.status).toBe(200);
    expect(captured[0]?.session).toBe("sess-x");
  });

  it("forwards blocked=false as false and blocked=true as true", async () => {
    expect((await get("?blocked=false")).captured[0]?.blocked).toBe(false);
    expect((await get("?blocked=true")).captured[0]?.blocked).toBe(true);
  });

  it("leaves the new filters undefined when absent", async () => {
    const { captured } = await get("");
    expect(captured[0]?.verdict).toBeUndefined();
    expect(captured[0]?.session).toBeUndefined();
    expect(captured[0]?.blocked).toBeUndefined();
  });

  it("combines with repo", async () => {
    const { captured } = await get(
      "?repo=org/r&verdict=missed&session=s&blocked=false",
    );
    expect(captured[0]).toMatchObject({
      repo: ["org/r"],
      verdict: "missed",
      session: "s",
      blocked: false,
    });
  });
});
