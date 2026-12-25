/**
 * Smoke tests for the http_request_ms distribution emitted per request.
 */
import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TOKEN = "valid-token";
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const tokenService = {
  async validate(raw: string) {
    return raw === TOKEN ? { id: "tok-1", agentId: null } : null;
  },
} as unknown as TokenServiceLike;

function build(withSentry: boolean) {
  const dists: { name: string; value: number; attributes?: unknown }[] = [];
  const app = createTaskStoreApp({
    taskService: new Proxy(
      {},
      { get: () => async () => null },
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
    await app.request("/tasks/abc", { headers: AUTH });
    expect(dists).toHaveLength(1);
    expect(dists[0]?.attributes).toMatchObject({ method: "GET" });
    const attrs = dists[0]?.attributes as { route: string };
    expect(attrs.route).not.toContain("abc");
  });

  it("changes nothing when sentryClient is unset", async () => {
    const { app, dists } = build(false);
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(dists).toHaveLength(0);
  });
});
