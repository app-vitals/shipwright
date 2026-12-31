/**
 * Smoke tests for the http_request_ms distribution emitted per request.
 */
import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";
import { NotFoundError } from "./errors.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TOKEN = "valid-token";
const AGENT_TOKEN = "agent-token";
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const AGENT_AUTH = { Authorization: `Bearer ${AGENT_TOKEN}` };
const tokenService = {
  async validate(raw: string) {
    if (raw === TOKEN) return { id: "tok-1", agentId: null };
    if (raw === AGENT_TOKEN) return { id: "tok-2", agentId: "agent-1" };
    return null;
  },
} as unknown as TokenServiceLike;

function build(withSentry: boolean) {
  const dists: { name: string; value: number; attributes?: unknown }[] = [];
  const app = createTaskStoreApp({
    // `get` throws like the real service on a missing id, so the 404 is set
    // by onError (after the handler), not by the handler itself.
    taskService: new Proxy(
      {},
      {
        get: (_t, prop) =>
          prop === "get"
            ? async () => {
                throw new NotFoundError("Task not found");
              }
            : prop === "list"
              ? async () => ({
                  tasks: [],
                  total: 0,
                  limit: 50,
                  nextCursor: null,
                })
              : async () => null,
      },
    ) as TaskServiceLike,
    tokenService,
    sessionService: {} as SessionServiceLike,
    sentryClient: withSentry
      ? {
          captureException: () => {},
          metrics: {
            count: () => {},
            distribution: (name, value, o) =>
              dists.push({ name, value, attributes: o?.attributes }),
          },
        }
      : undefined,
  });
  return { app, dists };
}

describe("http_request_ms", () => {
  it("emits route, method and status_class for a matched route", async () => {
    const { app, dists } = build(true);
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(dists).toHaveLength(1);
    expect(dists[0]?.name).toBe("http_request_ms");
    expect(dists[0]?.attributes).toEqual({
      route: "/health",
      method: "GET",
      status_class: "2xx",
    });
  });

  it("uses a fixed placeholder for unmatched paths", async () => {
    const { app, dists } = build(true);
    const res = await app.request("/no/such/path/abc123", { headers: AUTH });
    expect(res.status).toBe(404);
    expect(dists[0]?.attributes).toEqual({
      route: "unmatched",
      method: "GET",
      status_class: "4xx",
    });
  });

  it("records the 404 class for a matched route (id param not in the route label)", async () => {
    const { app, dists } = build(true);
    const res = await app.request("/tasks/abc", { headers: AUTH });
    expect(res.status).toBe(404);
    expect(dists).toHaveLength(1);
    expect(dists[0]?.attributes).toEqual({
      route: "/tasks/:id",
      method: "GET",
      status_class: "4xx",
    });
  });

  it("changes nothing when sentryClient is unset", async () => {
    const { app, dists } = build(false);
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(dists).toHaveLength(0);
  });
});

describe("http_request_ms on GET /tasks", () => {
  async function listAttributes(
    path: string,
    headers: Record<string, string> = AUTH,
  ) {
    const { app, dists } = build(true);
    const res = await app.request(path, { headers });
    expect(dists).toHaveLength(1);
    return {
      status: res.status,
      attributes: dists[0]?.attributes as Record<string, unknown>,
    };
  }

  it("carries the admin caller and an empty query shape", async () => {
    const { status, attributes } = await listAttributes("/tasks");
    expect(status).toBe(200);
    expect(attributes).toEqual({
      route: "/tasks",
      method: "GET",
      status_class: "2xx",
      caller_type: "admin",
      limit: "unset",
      fields: false,
      filters: "none",
    });
  });

  it("carries the agent id, limit, fields flag and sorted filter names without values", async () => {
    const { status, attributes } = await listAttributes(
      "/tasks?status=pending&repo=org/secret-repo&repo=org/other&q=needle&limit=200&fields=status&sort=desc",
      AGENT_AUTH,
    );
    expect(status).toBe(200);
    expect(attributes).toEqual({
      route: "/tasks",
      method: "GET",
      status_class: "2xx",
      caller_type: "agent",
      agent_id: "agent-1",
      limit: "200",
      fields: true,
      filters: "q,repo,status",
    });
    expect(JSON.stringify(attributes)).not.toContain("needle");
    expect(JSON.stringify(attributes)).not.toContain("secret-repo");
  });

  it("never records unknown parameter names", async () => {
    const { status, attributes } = await listAttributes(
      "/tasks?surprise_name=1&session=s",
    );
    expect(status).toBe(400);
    expect(attributes.filters).toBe("session");
    expect(JSON.stringify(attributes)).not.toContain("surprise_name");
  });

  it("labels an unauthenticated request as anonymous", async () => {
    const { status, attributes } = await listAttributes("/tasks", {
      Authorization: "Bearer wrong-token",
    });
    expect(status).toBe(401);
    expect(attributes.caller_type).toBe("anonymous");
    expect(attributes.agent_id).toBeUndefined();
    expect(JSON.stringify(attributes)).not.toContain("wrong-token");
  });
});
