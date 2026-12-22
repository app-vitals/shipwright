/**
 * HTTP-contract smoke tests for the admin-only ?scopeAgentIds=/?scopeRepos=
 * params on GET /tasks/:id (parsing and forwarding to the service). The
 * visibility rule itself is covered in task-service.scoped-read.integration.test.ts.
 */
import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskReadScope, TaskServiceLike } from "./task-service.ts";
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

function makeApp(captured: Array<TaskReadScope | undefined>) {
  const taskService = {
    async get(_p: unknown, id: string, scope?: TaskReadScope) {
      captured.push(scope);
      return { id, title: "t", status: "pending", blockedBy: [] };
    },
  } as unknown as TaskServiceLike;
  return createTaskStoreApp({
    taskService,
    tokenService,
    sessionService: {} as SessionServiceLike,
  });
}

describe("GET /tasks/:id scope params (smoke)", () => {
  it("forwards parsed scopeAgentIds/scopeRepos to the service", async () => {
    const captured: Array<TaskReadScope | undefined> = [];
    const res = await makeApp(captured).request(
      "/tasks/t1?scopeAgentIds=a, b&scopeRepos=org/r1",
      { headers: ADMIN },
    );
    expect(res.status).toBe(200);
    expect(captured[0]).toEqual({ agentIds: ["a", "b"], repos: ["org/r1"] });
  });

  it("an empty scope is forwarded as an empty scope, never dropped", async () => {
    const captured: Array<TaskReadScope | undefined> = [];
    await makeApp(captured).request("/tasks/t1?scopeAgentIds=&scopeRepos=", {
      headers: ADMIN,
    });
    expect(captured[0]).toEqual({ agentIds: [], repos: [] });
  });

  it("either param alone activates the scope", async () => {
    const captured: Array<TaskReadScope | undefined> = [];
    await makeApp(captured).request("/tasks/t1?scopeRepos=org/r1", {
      headers: ADMIN,
    });
    expect(captured[0]).toEqual({ agentIds: [], repos: ["org/r1"] });
  });

  it("without the params no scope is forwarded", async () => {
    const captured: Array<TaskReadScope | undefined> = [];
    const res = await makeApp(captured).request("/tasks/t1", {
      headers: ADMIN,
    });
    expect(res.status).toBe(200);
    expect(captured).toEqual([undefined]);
  });

  it("an agent token's params reach the service (which rejects them with 400)", async () => {
    const captured: Array<TaskReadScope | undefined> = [];
    await makeApp(captured).request("/tasks/t1?scopeAgentIds=x", {
      headers: AGENT,
    });
    expect(captured[0]).toEqual({ agentIds: ["x"], repos: [] });
  });
});
