/**
 * HTTP-contract smoke tests for the admin-only ?scopeRepos= param on
 * GET /prs/:id (parsing and forwarding to the service). The visibility rule
 * itself is covered in pull-request-service.scoped-read.integration.test.ts.
 */
import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";
import type {
  GetPullRequestOptions,
  PullRequestServiceLike,
} from "./pull-request-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const tokenService: TokenServiceLike = {
  async create() {
    throw new Error("not implemented");
  },
  async validate(raw: string) {
    if (raw === "admin-token") return { id: "tok-1", agentId: null };
    if (raw === "agent-token") return { id: "tok-2", agentId: "agent-1" };
    return null;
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

const ADMIN = { Authorization: "Bearer admin-token" };
const AGENT = { Authorization: "Bearer agent-token" };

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

function makeApp(captured: Array<GetPullRequestOptions | undefined>) {
  const prService = {
    async get(_p: unknown, _id: string, opts?: GetPullRequestOptions) {
      captured.push(opts);
      return ROW;
    },
  } as unknown as PullRequestServiceLike;
  return createTaskStoreApp({
    taskService: {} as TaskServiceLike,
    tokenService,
    pullRequestService: prService,
    sessionService: {} as SessionServiceLike,
  });
}

describe("GET /prs/:id scopeRepos (smoke)", () => {
  it("forwards parsed scopeRepos to the service", async () => {
    const captured: Array<GetPullRequestOptions | undefined> = [];
    const res = await makeApp(captured).request(
      "/prs/p1?scopeRepos=org/a, org/b",
      { headers: ADMIN },
    );
    expect(res.status).toBe(200);
    expect(captured[0]?.scopeRepos).toEqual(["org/a", "org/b"]);
  });

  it("an empty scopeRepos is forwarded as [], never dropped", async () => {
    const captured: Array<GetPullRequestOptions | undefined> = [];
    await makeApp(captured).request("/prs/p1?scopeRepos=", { headers: ADMIN });
    expect(captured[0]?.scopeRepos).toEqual([]);
  });

  it("without the param no scope is forwarded", async () => {
    const captured: Array<GetPullRequestOptions | undefined> = [];
    const res = await makeApp(captured).request("/prs/p1", { headers: ADMIN });
    expect(res.status).toBe(200);
    expect(captured[0]?.scopeRepos).toBeUndefined();
  });

  it("an agent token's param reaches the service (which rejects it with 400)", async () => {
    const captured: Array<GetPullRequestOptions | undefined> = [];
    await makeApp(captured).request("/prs/p1?scopeRepos=org/a", {
      headers: AGENT,
    });
    expect(captured[0]?.scopeRepos).toEqual(["org/a"]);
  });
});
