/**
 * task-store/src/sessions.plan-priority.smoke.test.ts
 *
 * Smoke test: POST /sessions/:slug/plan stores the priority given per task and
 * defaults an absent/null priority to 'medium'. Wires the real
 * SessionPlanService + TaskService over a small in-memory Prisma double (no DB).
 */

import { describe, expect, it } from "bun:test";
import { createStandaloneAccountLookup } from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import { FixedClock } from "./clock.ts";
import { SessionPlanService } from "./session-plan-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const HEADERS = {
  Authorization: "Bearer admin-token",
  "content-type": "application/json",
};

const tokenService: TokenServiceLike = {
  async create() {
    throw new Error("not implemented");
  },
  async validate(raw: string) {
    return raw === "admin-token" ? { id: "tok", agentId: null } : null;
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
  const rows = new Map<string, Record<string, unknown>>();
  const tx = {
    session: {
      findFirst: async () => null,
      findUnique: async () => null,
      createMany: async () => ({ count: 1 }),
      updateMany: async () => ({ count: 1 }),
    },
    task: {
      async findFirst() {
        return null;
      },
      async create({ data }: { data: Record<string, unknown> }) {
        const row: Record<string, unknown> = {
          createdAt: new Date(),
          updatedAt: new Date(),
          accountId: "default",
          dependencies: [],
          acceptanceCriteria: [],
          ...data,
        };
        rows.set(row.id as string, row);
        return row;
      },
    },
    planDocument: { findUnique: async () => null },
  };
  const prisma = {
    $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
  };
  const clock = FixedClock(new Date("2026-12-08T00:00:00.000Z"));
  const taskService = new TaskService(prisma as never, clock);
  const documentService = {
    async register() {
      return { id: "doc-1" };
    },
  };
  const sessionPlanService = new SessionPlanService(
    prisma as never,
    taskService,
    documentService as never,
    clock,
  );
  const app = createTaskStoreApp({
    taskService,
    tokenService,
    sessionService: {} as SessionServiceLike,
    // account-consistency-7.1: admin creates need an account.
    accountLookup: createStandaloneAccountLookup("default"),
    sessionPlanService,
  });
  return { app, rows };
}

const task = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: "feat: t",
  repo: "org/repo",
  status: "pending",
  ...extra,
});

describe("POST /sessions/:slug/plan task priority", () => {
  it("stores each task's given priority and defaults the rest to medium", async () => {
    const { app, rows } = makeApp();
    const res = await app.request("/sessions/prio-demo/plan", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        plan: { repo: "org/repo", path: "planning/prio-demo/PLAN.md" },
        specs: [],
        tasks: [
          task("prio-demo-1.1", { priority: "high" }),
          task("prio-demo-1.2", { priority: "low" }),
          task("prio-demo-1.3", { priority: "medium" }),
          task("prio-demo-1.4"),
          task("prio-demo-1.5", { priority: null }),
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(rows.get("prio-demo-1.1")?.priority).toBe("high");
    expect(rows.get("prio-demo-1.2")?.priority).toBe("low");
    expect(rows.get("prio-demo-1.3")?.priority).toBe("medium");
    expect(rows.get("prio-demo-1.4")?.priority).toBe("medium");
    expect(rows.get("prio-demo-1.5")?.priority).toBe("medium");
  });
});
