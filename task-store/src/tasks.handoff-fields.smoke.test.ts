/**
 * task-store/src/tasks.handoff-fields.smoke.test.ts
 *
 * Route contracts for the three optional dev-task hand-off fields on Task:
 * docsSkipReason, specComplianceResult and ciGateResult. POST/PATCH accept
 * them and a read returns them; omitting them still succeeds; a malformed
 * specComplianceResult is a 400.
 */

import { describe, expect, it } from "bun:test";
import { createStandaloneAccountLookup } from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import type { Task } from "./index.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TOKEN = "valid-token";
const tokenService: TokenServiceLike = {
  async create() {
    throw new Error("unused");
  },
  async validate(raw: string) {
    return raw === TOKEN ? { id: "tok-1", agentId: null } : null;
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

function makeApp() {
  const store = new Map<string, Record<string, unknown>>();
  const taskService = {
    async create(data: unknown) {
      const row = {
        ...(data as object),
        id: `t${store.size + 1}`,
        blockedBy: [],
      } as Record<string, unknown>;
      store.set(row.id as string, row);
      return row as unknown as Task;
    },
    async get(id: string) {
      return store.get(id) ?? null;
    },
    async update(id: string, data: unknown) {
      const next = { ...store.get(id), ...(data as object) };
      store.set(id, next);
      return next;
    },
  } as unknown as TaskServiceLike;
  const app = createTaskStoreApp({
    taskService,
    tokenService,
    sessionService: {} as SessionServiceLike,
    accountLookup: createStandaloneAccountLookup("default"),
  });
  return { app, store };
}

function send(
  app: ReturnType<typeof makeApp>["app"],
  path: string,
  method: string,
  payload?: unknown,
) {
  return app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

const SPEC = [
  { criterion: "accepts the fields", result: "met" },
  { criterion: "documents them", result: "partial" },
  { criterion: "migrates", result: "not_met" },
];
const base = { title: "T", status: "pending", repo: "example-org/repo" };

describe("dev-task hand-off fields", () => {
  it("POST accepts all three fields and GET returns them", async () => {
    const { app } = makeApp();
    const res = await send(app, "/tasks", "POST", {
      ...base,
      docsSkipReason: "no docs affected",
      specComplianceResult: SPEC,
      ciGateResult: "passed",
    });
    expect(res.status).toBe(201);
    const got = await (await send(app, "/tasks/t1", "GET")).json();
    expect(got.docsSkipReason).toBe("no docs affected");
    expect(got.specComplianceResult).toEqual(SPEC);
    expect(got.ciGateResult).toBe("passed");
  });

  it("POST without the fields succeeds", async () => {
    const { app } = makeApp();
    const res = await send(app, "/tasks", "POST", {
      ...base,
    });
    expect(res.status).toBe(201);
    const got = await (await send(app, "/tasks/t1", "GET")).json();
    expect(got.docsSkipReason ?? null).toBeNull();
    expect(got.specComplianceResult ?? null).toBeNull();
    expect(got.ciGateResult ?? null).toBeNull();
  });

  it("PATCH sets the fields; PATCH without them still succeeds; null clears", async () => {
    const { app } = makeApp();
    await send(app, "/tasks", "POST", {
      ...base,
    });
    const set = await send(app, "/tasks/t1", "PATCH", {
      docsSkipReason: "refactor only",
      specComplianceResult: SPEC,
      ciGateResult: "failed",
    });
    expect(set.status).toBe(200);
    const plain = await send(app, "/tasks/t1", "PATCH", { note: "x" });
    expect(plain.status).toBe(200);
    const got = await (await send(app, "/tasks/t1", "GET")).json();
    expect(got.ciGateResult).toBe("failed");
    expect(got.specComplianceResult).toEqual(SPEC);
    const clear = await send(app, "/tasks/t1", "PATCH", {
      docsSkipReason: null,
      specComplianceResult: null,
      ciGateResult: null,
    });
    expect(clear.status).toBe(200);
  });

  it("rejects a malformed specComplianceResult with 400", async () => {
    const { app } = makeApp();
    await send(app, "/tasks", "POST", {
      ...base,
    });
    for (const bad of [
      "met",
      { criterion: "a", result: "met" },
      [{ criterion: "a", result: "maybe" }],
      [{ result: "met" }],
      [{ criterion: 1, result: "met" }],
    ]) {
      const res = await send(app, "/tasks/t1", "PATCH", {
        specComplianceResult: bad,
      });
      expect(res.status).toBe(400);
      const post = await send(app, "/tasks", "POST", {
        ...base,
        specComplianceResult: bad,
      });
      expect(post.status).toBe(400);
    }
  });

  it("rejects non-string docsSkipReason / ciGateResult with 400", async () => {
    const { app } = makeApp();
    await send(app, "/tasks", "POST", {
      ...base,
    });
    for (const f of ["docsSkipReason", "ciGateResult"]) {
      const res = await send(app, "/tasks/t1", "PATCH", { [f]: 5 });
      expect(res.status).toBe(400);
    }
  });
});
