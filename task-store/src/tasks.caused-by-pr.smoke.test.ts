/**
 * task-store/src/tasks.caused-by-pr.smoke.test.ts
 *
 * quality-recording 7.1 route contracts: POST /tasks, POST /tasks/bulk and
 * PATCH /tasks/:id accept a well-formed causedByPr (org/repo#number) and
 * reject a malformed one with a 400 before anything reaches the service.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createStandaloneAccountLookup } from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import { ownedGet } from "./fake-owned-get.ts";
import type { Task } from "./index.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import { scopeAll, scopeOne } from "./test-principal.ts";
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

type Cap = { created: unknown[]; bulk: unknown[]; updated: unknown[] };

function makeApp(cap: Cap) {
  const taskService = {
    async create(principal: Principal, data: unknown) {
      data = scopeOne(principal, data);
      cap.created.push(data);
      return { id: "c1", ...(data as object) } as unknown as Task;
    },
    async bulk(principal: Principal, tasks: unknown[]) {
      tasks = scopeAll(principal, tasks);
      cap.bulk.push(...tasks);
      return { inserted: tasks.length, updated: 0, skipped: [] };
    },
    get: ownedGet(async (id: string) => {
      return { id, assignee: null, claimedBy: null, repo: null, blockedBy: [] };
    }),
    async update(_principal: Principal, id: string, data: unknown) {
      cap.updated.push(data);
      return { id, ...(data as object) };
    },
  } as unknown as TaskServiceLike;
  return createTaskStoreApp({
    taskService,
    tokenService,
    sessionService: {} as SessionServiceLike,
    accountLookup: createStandaloneAccountLookup("default"),
  });
}

const fresh = (): Cap => ({ created: [], bulk: [], updated: [] });

function send(
  app: ReturnType<typeof makeApp>,
  path: string,
  method: string,
  payload: unknown,
) {
  return app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
}

const base = { title: "T", status: "pending", repo: null };
const MALFORMED = [
  "org/repo",
  "org/repo#",
  "org/repo#0",
  "org/repo#-1",
  "org/repo#1.5",
  "org/repo#abc",
  "repo#12",
  "#12",
  "org/repo/x#12",
  "https://github.com/org/repo/pull/12",
  "org/repo#99999999999",
  "",
  12,
  true,
];

describe("task causedByPr (smoke)", () => {
  it("POST /tasks accepts and forwards a well-formed causedByPr", async () => {
    const cap = fresh();
    const res = await send(makeApp(cap), "/tasks", "POST", {
      ...base,
      causedByPr: "org/repo#12",
    });
    expect(res.status).toBe(201);
    expect(cap.created[0]).toMatchObject({ causedByPr: "org/repo#12" });
    expect(await res.json()).toMatchObject({ causedByPr: "org/repo#12" });
  });

  it("POST /tasks rejects a malformed causedByPr with a clear 400 and writes nothing", async () => {
    for (const bad of MALFORMED) {
      const cap = fresh();
      const res = await send(makeApp(cap), "/tasks", "POST", {
        ...base,
        causedByPr: bad,
      });
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain("causedByPr");
      expect(cap.created).toHaveLength(0);
    }
  });

  it("400 message names the expected org/repo#number format", async () => {
    const res = await send(makeApp(fresh()), "/tasks", "POST", {
      ...base,
      causedByPr: "nope",
    });
    expect(JSON.stringify(await res.json())).toContain("org/repo#number");
  });

  it("POST /tasks accepts an explicit null causedByPr", async () => {
    const res = await send(makeApp(fresh()), "/tasks", "POST", {
      ...base,
      causedByPr: null,
    });
    expect(res.status).toBe(201);
  });

  it("POST /tasks/bulk rejects a malformed causedByPr and inserts nothing", async () => {
    const cap = fresh();
    const res = await send(makeApp(cap), "/tasks/bulk", "POST", {
      tasks: [
        { ...base, id: "ok", causedByPr: "org/repo#1" },
        { ...base, id: "bad", causedByPr: "org/repo" },
      ],
    });
    expect(res.status).toBe(400);
    expect(cap.bulk).toHaveLength(0);
  });

  it("PATCH /tasks/:id forwards a valid causedByPr and rejects a malformed one", async () => {
    const cap = fresh();
    const app = makeApp(cap);
    const ok = await send(app, "/tasks/t1", "PATCH", {
      causedByPr: "org/repo#12",
    });
    expect(ok.status).toBe(200);
    expect(cap.updated[0]).toMatchObject({ causedByPr: "org/repo#12" });
    const bad = await send(app, "/tasks/t1", "PATCH", { causedByPr: "x" });
    expect(bad.status).toBe(400);
    expect(cap.updated).toHaveLength(1);
  });
});
