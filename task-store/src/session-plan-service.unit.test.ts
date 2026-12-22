/**
 * task-store/src/session-plan-service.unit.test.ts
 *
 * The plan write's business rules (moved out of the route): task/session
 * consistency, account stamping, holder derivation and `closes` validation.
 * Hand-built Prisma/TaskService/DocumentService doubles; no database.
 */

import { describe, expect, test } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { BadRequestError } from "./errors.ts";
import type { Prisma, PrismaClient } from "./index.ts";
import {
  assertTasksMatchSession,
  derivePlanHolder,
  parseCloses,
  SessionPlanService,
} from "./session-plan-service.ts";

function makeService() {
  const bulkCalls: Record<string, unknown>[][] = [];
  const tx = {
    session: {
      findFirst: async () => null,
      createMany: async () => ({ count: 1 }),
      updateMany: async () => ({ count: 1 }),
    },
  };
  const prisma = {
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  } as unknown as PrismaClient;
  const taskService = {
    bulk: async (_p: unknown, tasks: Record<string, unknown>[]) => {
      bulkCalls.push(tasks);
      return { inserted: tasks.length };
    },
  };
  const documentService = { register: async () => ({ id: "doc1" }) };
  // biome-ignore lint/suspicious/noExplicitAny: minimal doubles
  const service = new SessionPlanService(
    prisma,
    taskService as any,
    documentService as any,
  );
  return { service, bulkCalls };
}

const base = {
  session: "my-session",
  accountId: "acct-1",
  holder: "admin",
  plan: { repo: "org/home", path: "planning/my-session/PLAN.md" },
  specs: [],
};
const task = (extra: Record<string, unknown> = {}) =>
  ({
    id: "T-1",
    title: "t",
    repo: "org/home",
    ...extra,
  }) as Prisma.TaskCreateInput;

describe("SessionPlanService plan rules", () => {
  test("a task naming another session is a 400 with the same message", async () => {
    const { service, bulkCalls } = makeService();
    await expect(
      service.plan(
        { ...base, tasks: [task({ session: "other" })] },
        SYSTEM_PRINCIPAL,
      ),
    ).rejects.toThrow("task 'T-1' has session 'other', not 'my-session'");
    expect(bulkCalls).toEqual([]);
  });

  test("tasks naming this session, null, or no session pass the check", () => {
    expect(() =>
      assertTasksMatchSession("s", [{ session: "s" }, { session: null }, {}]),
    ).not.toThrow();
  });

  test("every task is stamped with the resolved accountId", async () => {
    const { service, bulkCalls } = makeService();
    const input = {
      ...base,
      tasks: [task({ accountId: "spoofed" }), task({ id: "T-2" })],
    };
    await service.plan(input, SYSTEM_PRINCIPAL);
    expect(bulkCalls[0]?.map((t) => t.accountId)).toEqual(["acct-1", "acct-1"]);
  });

  test("closes must be absent, null or { taskId: string }", async () => {
    expect(parseCloses(undefined)).toBeNull();
    expect(parseCloses(null)).toBeNull();
    expect(parseCloses({ taskId: "INI-1" })).toEqual({ taskId: "INI-1" });
    for (const bad of ["x", { taskId: 5 }, {}]) {
      expect(() => parseCloses(bad)).toThrow(BadRequestError);
      expect(() => parseCloses(bad)).toThrow(
        "closes must be { taskId: string }",
      );
    }
    const { service } = makeService();
    await expect(
      service.plan(
        { ...base, tasks: [], closes: { taskId: 1 } },
        SYSTEM_PRINCIPAL,
      ),
    ).rejects.toThrow("closes must be { taskId: string }");
  });

  test("holder: explicit string asks for release, else the caller's actor", () => {
    expect(derivePlanHolder("pass-1", SYSTEM_PRINCIPAL)).toEqual({
      holder: "pass-1",
      releaseLock: true,
    });
    const derived = derivePlanHolder(undefined, SYSTEM_PRINCIPAL);
    expect(derived.releaseLock).toBe(false);
    expect(derived.holder.length).toBeGreaterThan(0);
    expect(derivePlanHolder(7, SYSTEM_PRINCIPAL).releaseLock).toBe(false);
  });
});
