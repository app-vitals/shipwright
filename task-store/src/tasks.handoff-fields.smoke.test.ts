/**
 * task-store/src/tasks.handoff-fields.smoke.test.ts
 *
 * Route contracts for the three optional dev-task hand-off fields on Task:
 * docsSkipReason, specComplianceResult and ciGateResult. POST/PATCH accept
 * them and a read returns them; omitting them still succeeds; a malformed
 * value is a 400 on POST and, on PATCH, is ignored and named in ignoredFields.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createStandaloneAccountLookup } from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import { ownedGet } from "./fake-owned-get.ts";
import type { Task } from "./index.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import { scopeOne } from "./test-principal.ts";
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
    async create(principal: Principal, data: unknown) {
      data = scopeOne(principal, data);
      const row = {
        ...(data as object),
        id: `t${store.size + 1}`,
        blockedBy: [],
      } as Record<string, unknown>;
      store.set(row.id as string, row);
      return row as unknown as Task;
    },
    get: ownedGet(async (id: string) => {
      return store.get(id) ?? null;
    }),
    async update(_principal: Principal, id: string, data: unknown) {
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

  it("rejects a malformed specComplianceResult on POST with 400", async () => {
    const { app } = makeApp();
    for (const bad of [
      "met",
      { criterion: "a", result: "met" },
      [{ criterion: "a", result: "maybe" }],
      [{ result: "met" }],
      [{ criterion: 1, result: "met" }],
    ]) {
      const post = await send(app, "/tasks", "POST", {
        ...base,
        specComplianceResult: bad,
      });
      expect(post.status).toBe(400);
    }
  });

  it("PATCH with a malformed specComplianceResult applies the rest and names the field", async () => {
    const { app } = makeApp();
    await send(app, "/tasks", "POST", { ...base, specComplianceResult: SPEC });
    const res = await send(app, "/tasks/t1", "PATCH", {
      status: "pr_open",
      pr: 42,
      specComplianceResult: "MET",
    });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out.ignoredFields).toHaveLength(1);
    expect(out.ignoredFields[0].field).toBe("specComplianceResult");
    expect(out.ignoredFields[0].reason).toContain("array");
    const got = await (await send(app, "/tasks/t1", "GET")).json();
    expect(got.status).toBe("pr_open");
    expect(got.pr).toBe(42);
    expect(got.specComplianceResult).toEqual(SPEC);
  });

  it("PATCH ignores non-string ciGateResult / docsSkipReason and keeps stored values", async () => {
    const { app } = makeApp();
    await send(app, "/tasks", "POST", {
      ...base,
      ciGateResult: "passed",
      docsSkipReason: "none",
    });
    const res = await send(app, "/tasks/t1", "PATCH", {
      status: "pr_open",
      ciGateResult: 5,
      docsSkipReason: { a: 1 },
    });
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(
      out.ignoredFields.map((i: { field: string }) => i.field).sort(),
    ).toEqual(["ciGateResult", "docsSkipReason"]);
    const got = await (await send(app, "/tasks/t1", "GET")).json();
    expect(got.status).toBe("pr_open");
    expect(got.ciGateResult).toBe("passed");
    expect(got.docsSkipReason).toBe("none");
  });

  it("PATCH stores MET / PARTIAL / NOT MET as met / partial / not_met", async () => {
    const { app } = makeApp();
    await send(app, "/tasks", "POST", { ...base });
    const res = await send(app, "/tasks/t1", "PATCH", {
      specComplianceResult: [
        { criterion: "accepts the fields", result: "MET" },
        { criterion: "documents them", result: "PARTIAL" },
        { criterion: "migrates", result: "NOT MET" },
      ],
    });
    expect(res.status).toBe(200);
    expect((await res.json()).ignoredFields).toBeUndefined();
    const got = await (await send(app, "/tasks/t1", "GET")).json();
    expect(got.specComplianceResult).toEqual(SPEC);
  });

  it("PATCH ignores an array with an unknown result as a whole", async () => {
    const { app } = makeApp();
    await send(app, "/tasks", "POST", { ...base, specComplianceResult: SPEC });
    const res = await send(app, "/tasks/t1", "PATCH", {
      specComplianceResult: [
        { criterion: "a", result: "MET" },
        { criterion: "b", result: "maybe" },
      ],
    });
    expect(res.status).toBe(200);
    expect((await res.json()).ignoredFields[0].field).toBe(
      "specComplianceResult",
    );
    const got = await (await send(app, "/tasks/t1", "GET")).json();
    expect(got.specComplianceResult).toEqual(SPEC);
  });

  it("PATCH with valid reporting fields names no ignored fields", async () => {
    const { app } = makeApp();
    await send(app, "/tasks", "POST", { ...base });
    const res = await send(app, "/tasks/t1", "PATCH", {
      specComplianceResult: SPEC,
      ciGateResult: "passed",
      docsSkipReason: "x",
    });
    expect(res.status).toBe(200);
    expect((await res.json()).ignoredFields).toBeUndefined();
  });

  it("an invalid value in another field is still a 400 and changes nothing", async () => {
    const { app } = makeApp();
    await send(app, "/tasks", "POST", { ...base });
    const res = await send(app, "/tasks/t1", "PATCH", {
      status: "pr_open",
      ciGateResult: "passed",
      specComplianceResult: "MET",
      hitl: "yes",
    });
    expect(res.status).toBe(400);
    const got = await (await send(app, "/tasks/t1", "GET")).json();
    expect(got.status).toBe("pending");
    expect(got.ciGateResult ?? null).toBeNull();
  });

  it("rejects non-string docsSkipReason / ciGateResult on POST with 400", async () => {
    const { app } = makeApp();
    for (const f of ["docsSkipReason", "ciGateResult"]) {
      const res = await send(app, "/tasks", "POST", { ...base, [f]: 5 });
      expect(res.status).toBe(400);
    }
  });
});
