/**
 * task-store/src/reason-code-field.smoke.test.ts
 *
 * The optional `reasonCode` request field (pipeline-friction 1.3): accepted on
 * task and PR writes, optional so an older plugin keeps working, mapped onto the
 * stored `blockedReasonCode`, and present in the OpenAPI request schemas.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { ownedGet } from "./fake-owned-get.ts";
import { buildTaskStoreSpec } from "./generate-spec.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TOKEN = "valid-token";

const tokenService = {
  async validate(raw: string) {
    return raw === TOKEN ? { id: "tok-1", agentId: null } : null;
  },
} as unknown as TokenServiceLike;

const task = (id: string, extra: object = {}) => ({
  id,
  title: "t",
  status: "blocked",
  blockedBy: [],
  ...extra,
});

function makeApp() {
  const calls: { update: unknown[]; fail: unknown[] } = {
    update: [],
    fail: [],
  };
  const taskService = {
    get: ownedGet(async (id: string) => {
      return task(id);
    }),
    async update(_principal: Principal, id: string, data: unknown) {
      calls.update.push(data);
      return task(id);
    },
    async fail(
      _principal: Principal,
      id: string,
      reason?: string,
      reasonCode?: string,
    ) {
      calls.fail.push({ reason, reasonCode });
      return task(id);
    },
  } as unknown as TaskServiceLike;
  const app = createTaskStoreApp({
    taskService,
    tokenService,
    sessionService: {} as SessionServiceLike,
  });
  return { app, calls };
}

function send(
  app: ReturnType<typeof makeApp>["app"],
  method: string,
  path: string,
  body?: unknown,
) {
  return app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("reasonCode request field (smoke)", () => {
  it("PATCH /tasks/:id maps reasonCode onto blockedReasonCode", async () => {
    const { app, calls } = makeApp();
    const res = await send(app, "PATCH", "/tasks/t-1", {
      status: "blocked",
      blockedReason: "x",
      reasonCode: "needs_decision",
    });
    expect(res.status).toBe(200);
    expect(calls.update[0]).toMatchObject({
      blockedReasonCode: "needs_decision",
    });
    expect(calls.update[0]).not.toHaveProperty("reasonCode");
  });

  it("PATCH /tasks/:id without reasonCode still works and writes no code", async () => {
    const { app, calls } = makeApp();
    const res = await send(app, "PATCH", "/tasks/t-1", {
      status: "blocked",
      blockedReason: "x",
    });
    expect(res.status).toBe(200);
    expect(calls.update[0]).not.toHaveProperty("blockedReasonCode");
  });

  it("rejects a non-string reasonCode with 400", async () => {
    const { app } = makeApp();
    const res = await send(app, "PATCH", "/tasks/t-1", { reasonCode: 5 });
    expect(res.status).toBe(400);
  });

  it("POST /tasks/:id/fail passes reasonCode through and stays optional", async () => {
    const { app, calls } = makeApp();
    expect(
      (await send(app, "POST", "/tasks/t-1/fail", { reason: "r" })).status,
    ).toBe(200);
    expect(
      (
        await send(app, "POST", "/tasks/t-1/fail", {
          reason: "r",
          reasonCode: "access_required",
        })
      ).status,
    ).toBe(200);
    expect(calls.fail).toEqual([
      { reason: "r", reasonCode: undefined },
      { reason: "r", reasonCode: "access_required" },
    ]);
  });

  it("the OpenAPI request schemas list reasonCode as optional", async () => {
    const doc = buildTaskStoreSpec() as unknown as {
      components: {
        schemas: Record<
          string,
          { properties: Record<string, unknown>; required?: string[] }
        >;
      };
    };
    for (const name of [
      "UpdateTaskBody",
      "CreateTaskBody",
      "FailBody",
      "UpdatePrBody",
    ]) {
      const schema = doc.components.schemas[name];
      expect(schema?.properties).toHaveProperty("reasonCode");
      expect(schema?.required ?? []).not.toContain("reasonCode");
    }
  });
});
