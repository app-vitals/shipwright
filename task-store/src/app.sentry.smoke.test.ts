/**
 * task-store/src/app.sentry.smoke.test.ts
 *
 * Smoke tests for the onError hook's Sentry wiring (SEN-1.2) and caller
 * logging (AOB-3.3).
 *
 * Asserts:
 *   - an unhandled (non-ApiError) error triggers sentryClient.captureException
 *     when a fake sentryClient is injected via TaskStoreDeps
 *   - ApiError instances (expected, typed errors mapped to real HTTP status
 *     codes) do NOT trigger captureException
 *   - with no sentryClient dep (undefined — Sentry not initialized), onError
 *     does not throw and behaves exactly as before
 *   - the unhandled-error console.error log line includes the resolved
 *     caller's label (via callerLabel()), for both admin and agent tokens
 */

import { describe, expect, it, spyOn } from "bun:test";
import { callerLabel } from "@app-vitals/agent-lib/request-context";
import type { ErrorCapturingClient } from "@app-vitals/agent-lib/sentry";
import type { Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  WebhookDeliveryError,
} from "./errors.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

/** No-op SessionService double — session routes aren't under test here. */
function fakeSessionService(): SessionServiceLike {
  return {
    async list() {
      return { sessions: [], total: 0, limit: 50 };
    },
    async get() {
      return null;
    },
    async update() {
      throw new Error("not implemented");
    },
    async acquirePlanningLock() {
      throw new Error("not implemented");
    },
    async releasePlanningLock() {
      throw new Error("not implemented");
    },
  };
}

const VALID_TOKEN = "valid-token";
const AGENT_TOKEN = "agent-token";
const AGENT_ID = "agent-42";

function fakeTokenService(): TokenServiceLike {
  return {
    async create(_principal: Principal, label?: string) {
      return {
        token: {
          id: "tok-1",
          token: "hash",
          label: label ?? null,
          agentId: null,
          createdAt: new Date(),
          revokedAt: null,
          lastUsedAt: null,
        },
        rawToken: "raw",
      };
    },
    async validate(raw: string) {
      return raw === VALID_TOKEN ? { id: "tok-1", agentId: null } : null;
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
}

/** Same as fakeTokenService, but also validates an agent token — so onError
 *  caller-label coverage can assert both the admin and agent resolved caller. */
function fakeTokenServiceWithAgent(): TokenServiceLike {
  return {
    ...fakeTokenService(),
    async validate(raw: string) {
      if (raw === VALID_TOKEN) return { id: "tok-1", agentId: null };
      if (raw === AGENT_TOKEN) return { id: "tok-2", agentId: AGENT_ID };
      return null;
    },
  };
}

function fakeErrorCapturingClient(): ErrorCapturingClient & {
  capturedErrors: unknown[];
} {
  const capturedErrors: unknown[] = [];
  return {
    captureException: (err: unknown) => {
      capturedErrors.push(err);
    },
    capturedErrors,
  };
}

/** A task service whose single method throws an unhandled, non-ApiError error. */
function throwingTaskService(): TaskServiceLike {
  return new Proxy(
    {},
    {
      get() {
        return async () => {
          throw new Error("boom: unexpected failure");
        };
      },
    },
  ) as TaskServiceLike;
}

/** A task service whose single method throws a typed ApiError (NotFoundError). */
function apiErrorTaskService(): TaskServiceLike {
  return new Proxy(
    {},
    {
      get() {
        return async () => {
          throw new NotFoundError("task not found");
        };
      },
    },
  ) as TaskServiceLike;
}

describe("onError — Sentry capture wiring", () => {
  it("calls sentryClient.captureException for an unhandled (non-ApiError) error", async () => {
    const sentryClient = fakeErrorCapturingClient();
    const app = createTaskStoreApp({
      taskService: throwingTaskService(),
      tokenService: fakeTokenService(),
      sessionService: fakeSessionService(),
      sentryClient,
    });

    const res = await app.request("/tasks/abc", {
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });

    expect(res.status).toBe(500);
    expect(sentryClient.capturedErrors.length).toBe(1);
    expect((sentryClient.capturedErrors[0] as Error).message).toBe(
      "boom: unexpected failure",
    );
  });

  it("does NOT call sentryClient.captureException for a typed ApiError", async () => {
    const sentryClient = fakeErrorCapturingClient();
    const app = createTaskStoreApp({
      taskService: apiErrorTaskService(),
      tokenService: fakeTokenService(),
      sessionService: fakeSessionService(),
      sentryClient,
    });

    const res = await app.request("/tasks/abc", {
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });

    expect(res.status).toBe(404);
    expect(sentryClient.capturedErrors.length).toBe(0);
  });

  it("does not throw when sentryClient is undefined (Sentry not initialized)", async () => {
    const app = createTaskStoreApp({
      taskService: throwingTaskService(),
      tokenService: fakeTokenService(),
      sessionService: fakeSessionService(),
    });

    const res = await app.request("/tasks/abc", {
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });

    expect(res.status).toBe(500);
  });
});

describe("onError — malformed JSON request body", () => {
  it("returns 400 (not 500) and does not call sentryClient.captureException", async () => {
    const sentryClient = fakeErrorCapturingClient();
    const app = createTaskStoreApp({
      taskService: apiErrorTaskService(),
      tokenService: fakeTokenService(),
      sessionService: fakeSessionService(),
      sentryClient,
    });

    const res = await app.request("/tasks", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: "{not valid json",
    });

    expect(res.status).toBe(400);
    expect(sentryClient.capturedErrors.length).toBe(0);
  });
});

describe("onError — caller label logging (AOB-3.3)", () => {
  it("includes the admin caller label in the unhandled-error console.error line", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    try {
      const app = createTaskStoreApp({
        taskService: throwingTaskService(),
        tokenService: fakeTokenServiceWithAgent(),
        sessionService: fakeSessionService(),
      });

      const res = await app.request("/tasks/abc", {
        headers: { Authorization: `Bearer ${VALID_TOKEN}` },
      });

      expect(res.status).toBe(500);
      expect(consoleErrorSpy).toHaveBeenCalled();
      const loggedArgs = consoleErrorSpy.mock.calls.flat().join(" ");
      expect(loggedArgs).toContain(callerLabel({ name: "admin", scope: "*" }));
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("includes the agent caller label in the unhandled-error console.error line", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    try {
      const app = createTaskStoreApp({
        taskService: throwingTaskService(),
        tokenService: fakeTokenServiceWithAgent(),
        sessionService: fakeSessionService(),
      });

      const res = await app.request("/tasks/abc", {
        headers: { Authorization: `Bearer ${AGENT_TOKEN}` },
      });

      expect(res.status).toBe(500);
      expect(consoleErrorSpy).toHaveBeenCalled();
      const loggedArgs = consoleErrorSpy.mock.calls.flat().join(" ");
      expect(loggedArgs).toContain(
        callerLabel({ name: AGENT_ID, scope: AGENT_ID }),
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});

type CountCall = {
  name: string;
  value: number;
  attributes?: Record<string, string | number>;
};

function fakeMetricsClient() {
  const counts: CountCall[] = [];
  const client = {
    ...fakeErrorCapturingClient(),
    metrics: {
      count: (
        name: string,
        value: number,
        options?: { attributes?: Record<string, string | number> },
      ) => {
        counts.push({ name, value, attributes: options?.attributes });
      },
    },
  };
  return { client, counts };
}

function throwingWith(err: Error): TaskServiceLike {
  return new Proxy(
    {},
    {
      get() {
        return async () => {
          throw err;
        };
      },
    },
  ) as TaskServiceLike;
}

describe("onError — expected 4xx counter", () => {
  it.each([
    [new ConflictError("dup"), 409, "ConflictError"],
    [new ForbiddenError("nope"), 403, "ForbiddenError"],
  ])("counts api_client_error for %p", async (err, status, errorClass) => {
    const { client, counts } = fakeMetricsClient();
    const app = createTaskStoreApp({
      taskService: throwingWith(err),
      tokenService: fakeTokenService(),
      sessionService: fakeSessionService(),
      sentryClient: client,
    });

    const res = await app.request("/tasks/abc", {
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });

    expect(res.status).toBe(status);
    expect(counts).toEqual([
      {
        name: "api_client_error",
        value: 1,
        attributes: {
          route: "GET /tasks/:id",
          status,
          error_class: errorClass,
        },
      },
    ]);
    expect(client.capturedErrors.length).toBe(0);
  });

  it("does not count a 5xx ApiError as a client error", async () => {
    const { client, counts } = fakeMetricsClient();
    const app = createTaskStoreApp({
      taskService: throwingWith(new WebhookDeliveryError("x")),
      tokenService: fakeTokenService(),
      sessionService: fakeSessionService(),
      sentryClient: client,
    });

    const res = await app.request("/tasks/abc", {
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });

    expect(res.status).toBe(502);
    expect(counts).toEqual([]);
  });

  it("does not count or throw when sentryClient is undefined", async () => {
    const app = createTaskStoreApp({
      taskService: apiErrorTaskService(),
      tokenService: fakeTokenService(),
      sessionService: fakeSessionService(),
    });
    const res = await app.request("/tasks/abc", {
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(res.status).toBe(404);
  });
});
