/**
 * task-store/src/tasks.create-unknown-field.smoke.test.ts
 *
 * POST /tasks, POST /tasks/bulk and POST /sessions/{slug}/plan reject body keys
 * that are not Task columns with a 400 naming the field, as PATCH does. Before,
 * an unknown key such as `specNumber` on a plain create reached
 * prisma.task.create() and surfaced as a raw 500.
 */

import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";
import type { DocumentServiceLike } from "./document-service.ts";
import type {
  SessionPlanInput,
  SessionPlanServiceLike,
} from "./session-plan-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TOKEN = "admin-token";

function makeApp() {
  const captured: {
    created: unknown[];
    bulk: unknown[];
    plans: SessionPlanInput[];
  } = { created: [], bulk: [], plans: [] };
  const taskService = {
    async create(_principal: unknown, data: unknown) {
      captured.created.push(data);
      return { id: "T-1" };
    },
    async bulk(_principal: unknown, tasks: unknown[]) {
      captured.bulk.push(...tasks);
      return { inserted: tasks.length, updated: 0, skipped: [] };
    },
  } as unknown as TaskServiceLike;
  const sessionPlanService: SessionPlanServiceLike = {
    async plan(input: SessionPlanInput) {
      captured.plans.push(input);
      return { session: input.session } as never;
    },
  };
  const tokenService = {
    async validate(raw: string) {
      return raw === TOKEN ? { id: "tok-1", agentId: null } : null;
    },
  } as unknown as TokenServiceLike;
  const app = createTaskStoreApp({
    taskService,
    tokenService,
    sessionService: {} as SessionServiceLike,
    documentService: {} as DocumentServiceLike,
    sessionPlanService,
  });
  return { app, captured };
}

async function post(
  app: ReturnType<typeof makeApp>["app"],
  path: string,
  body: unknown,
) {
  const res = await app.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    body: (await res.json()) as { error?: string },
  };
}

const task = (extra: Record<string, unknown> = {}) => ({
  id: "T-1",
  title: "A task",
  status: "pending",
  repo: "org/repo",
  ...extra,
});

/** Removed or ignored fields older clients still send. */
const legacy = {
  owner: "dev@example.com",
  ownerId: "m-1",
  ownerType: "user",
  reasonCode: "needs_decision",
  hitlNotifiedAt: "2026-01-01T00:00:00Z",
  requiresHumanApproval: true,
  deployingAt: "2026-01-01T00:00:00Z",
};

/** What the task service should receive once `legacy` has been handled. */
const afterLegacy = task({
  note: "n",
  metadata: { a: 1 },
  blockedReasonCode: "needs_decision",
});

const plan = (tasks: unknown[]) => ({
  plan: { repo: "org/repo", path: "planning/s/PLAN.md" },
  tasks,
  specs: [1],
});

describe("POST /tasks unknown field validation (smoke)", () => {
  it("returns 400 naming the field and creates nothing", async () => {
    const { app, captured } = makeApp();
    const res = await post(app, "/tasks", task({ notes: "x" }));
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("'notes'");
    expect(captured.created).toEqual([]);
  });

  it("rejects `specNumber`, which only the plan write accepts", async () => {
    const { app, captured } = makeApp();
    const res = await post(app, "/tasks", task({ specNumber: 1 }));
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("'specNumber'");
    expect(captured.created).toEqual([]);
  });

  it("still accepts columns and removed or ignored fields", async () => {
    const { app, captured } = makeApp();
    const res = await post(
      app,
      "/tasks",
      task({ note: "n", metadata: { a: 1 }, ...legacy }),
    );
    expect(res.status).toBe(201);
    expect(captured.created).toEqual([afterLegacy]);
  });
});

describe("POST /tasks/bulk unknown field validation (smoke)", () => {
  it("returns 400 naming the field and inserts none of the batch", async () => {
    const { app, captured } = makeApp();
    const res = await post(app, "/tasks/bulk", [
      task(),
      task({ id: "T-2", specNumber: 1 }),
    ]);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("'specNumber'");
    expect(captured.bulk).toEqual([]);
  });

  it("still accepts columns and removed or ignored fields", async () => {
    const { app, captured } = makeApp();
    const res = await post(app, "/tasks/bulk", [
      task({ note: "n", metadata: { a: 1 }, ...legacy }),
    ]);
    expect(res.status).toBe(200);
    expect(captured.bulk).toEqual([afterLegacy]);
  });
});

describe("POST /sessions/{slug}/plan unknown field validation (smoke)", () => {
  it("returns 400 naming the field and writes nothing", async () => {
    const { app, captured } = makeApp();
    const res = await post(
      app,
      "/sessions/s/plan",
      plan([task({ specNumber: 1, notes: "x" })]),
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("'notes'");
    expect(res.body.error).not.toContain("'specNumber'");
    expect(captured.plans).toEqual([]);
  });

  it("still passes `specNumber` through and accepts ignored fields", async () => {
    const { app, captured } = makeApp();
    const res = await post(
      app,
      "/sessions/s/plan",
      plan([task({ note: "n", metadata: { a: 1 }, specNumber: 1, ...legacy })]),
    );
    expect(res.status).toBe(200);
    expect(captured.plans[0]?.tasks).toEqual([
      { ...afterLegacy, specNumber: 1 },
    ] as never);
  });
});
