/**
 * task-store/src/tasks.priority-default.smoke.test.ts
 *
 * Smoke test: POST /tasks and POST /tasks/bulk default priority to 'medium'
 * when absent/null, and keep any provided string. Wires the real TaskService
 * over a small in-memory Prisma double (no DB).
 */

import { describe, expect, it } from "bun:test";
import { createStandaloneAccountLookup } from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import { FixedClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import type { SessionServiceLike } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";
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
  const prisma = {
    task: {
      async findFirst() {
        return null;
      },
      async findMany() {
        return [];
      },
      async findUnique({ where }: { where: { id: string } }) {
        return rows.get(where.id) ?? null;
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
    taskEvent: {
      async create() {
        return {};
      },
    },
    $queryRaw: async () => [],
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  const service = new TaskService(
    prisma as never,
    FixedClock(new Date("2026-12-08T00:00:00.000Z")),
  );
  const app = createTaskStoreApp({
    taskService: service,
    tokenService,
    sessionService: {} as SessionServiceLike,
    // account-consistency-7.1: admin creates need an account.
    accountLookup: createStandaloneAccountLookup("default"),
  });
  return { app, rows, service };
}

const post = (
  app: ReturnType<typeof makeApp>["app"],
  path: string,
  body: unknown,
) =>
  app.request(path, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body),
  });

describe("task priority default", () => {
  it("POST /tasks defaults absent priority to medium", async () => {
    const { app, rows } = makeApp();
    const res = await post(app, "/tasks", {
      id: "p-1",
      title: "T",
      repo: "o/r",
      status: "pending",
    });
    expect(res.status).toBe(201);
    expect(rows.get("p-1")?.priority).toBe("medium");
  });

  it("POST /tasks keeps a provided priority value", async () => {
    const { app, rows } = makeApp();
    await post(app, "/tasks", {
      id: "p-3",
      title: "T",
      repo: "o/r",
      status: "pending",
      priority: "high",
    });
    expect(rows.get("p-3")?.priority).toBe("high");
  });

  it("TaskService.create() defaults a null priority to medium", async () => {
    const { service, rows } = makeApp();
    await service.create(
      TEST_PRINCIPAL,
      {
        id: "p-2",
        title: "T",
        status: "pending",
        priority: null,
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(rows.get("p-2")?.priority).toBe("medium");
  });

  it("POST /tasks/bulk defaults absent priority to medium", async () => {
    const { app, rows } = makeApp();
    const res = await post(app, "/tasks/bulk", [
      { id: "b-1", title: "T", repo: "o/r", status: "pending" },
      {
        id: "b-2",
        title: "T",
        repo: "o/r",
        status: "pending",
        priority: "low",
      },
    ]);
    expect([200, 201]).toContain(res.status);
    expect(rows.get("b-1")?.priority).toBe("medium");
    expect(rows.get("b-2")?.priority).toBe("low");
  });
});
