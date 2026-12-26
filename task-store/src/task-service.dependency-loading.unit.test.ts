/**
 * How TaskService loads and looks up dependencies:
 *  - listBlocked/listReady load open tasks plus only the closed tasks an open
 *    task depends on
 *  - the id lookup is built once per account and reused, never rebuilt for
 *    each task in a loop
 *
 * The Prisma double honours the where fields these reads use.
 */

import { describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { FixedClock } from "./clock.ts";
import type { PrismaClient, Task } from "./index.ts";
import { computeSessionRollup } from "./session-rollup.ts";
import { TaskService } from "./task-service.ts";
import { testPrincipal } from "./test-principal.ts";

type Where = {
  accountId?: string;
  status?: { notIn?: string[] };
  id?: { in?: string[] };
  dependencies?: { isEmpty?: boolean };
};

function matches(row: Task, where: Where): boolean {
  if (where.accountId !== undefined && row.accountId !== where.accountId)
    return false;
  if (where.status?.notIn?.includes(row.status)) return false;
  if (where.id?.in && !where.id.in.includes(row.id)) return false;
  if (where.dependencies?.isEmpty === false && row.dependencies.length === 0)
    return false;
  return true;
}

function makePrisma(rows: Task[]) {
  const reads: Array<{ where: Where; ids: string[] }> = [];
  const prisma = {
    session: { findMany: async () => [] },
    pullRequest: { findMany: async () => [] },
    task: {
      findMany: async (args: { where?: Where } = {}) => {
        const where = args.where ?? {};
        const found = rows.filter((r) => matches(r, where));
        reads.push({ where, ids: found.map((r) => r.id) });
        return found;
      },
      count: async () => rows.length,
    },
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
  };
  return { prisma: prisma as unknown as PrismaClient, reads };
}

function task(overrides: Partial<Task> & { id: string }): Task {
  return {
    accountId: "acct-a",
    title: overrides.id,
    status: "pending",
    dependencies: [],
    repo: null,
    branch: null,
    session: null,
    hitl: null,
    pr: null,
    assignee: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  } as Task;
}

const scoped = testPrincipal({ accountId: "acct-a" });

const graph = (): Task[] => [
  task({ id: "used", status: "done" }),
  task({ id: "gated", status: "merged" }),
  task({ id: "unused", status: "done", hitl: true }),
  task({ id: "unused-cancelled", status: "cancelled", dependencies: ["x"] }),
  task({ id: "ready", dependencies: ["used"] }),
  task({ id: "waiting", dependencies: ["gated@released"] }),
];

describe("TaskService dependency loading", () => {
  for (const [name, run] of [
    ["listBlocked", (s: TaskService) => s.listBlocked(SYSTEM_PRINCIPAL)],
    ["listReady", (s: TaskService) => s.listReady(SYSTEM_PRINCIPAL)],
  ] as const) {
    it(`${name} does not load closed tasks no open task depends on`, async () => {
      const { prisma, reads } = makePrisma(graph());

      await run(new TaskService(prisma));

      const loaded = reads.flatMap((r) => r.ids).sort();
      expect(loaded).toEqual(["gated", "ready", "used", "waiting"]);
    });
  }

  it("never returns a closed row that was loaded for lookup", async () => {
    const { prisma } = makePrisma(graph());
    const service = new TaskService(prisma);

    const blocked = await service.listBlocked(SYSTEM_PRINCIPAL);
    const ready = await service.listReady(SYSTEM_PRINCIPAL);

    expect(blocked.map((t) => t.id)).toEqual(["waiting"]);
    expect(ready.map((t) => t.id)).toEqual(["ready"]);
  });

  it("scopes every read of an account-scoped principal to its account", async () => {
    const { prisma, reads } = makePrisma(graph());
    const service = new TaskService(prisma);

    await service.listBlocked(scoped);
    await service.listReady(scoped);

    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) expect(read.where.accountId).toBe("acct-a");
  });
});

// ─── Lookup reuse ───────────────────────────────────────────────────────────

const DEPENDANTS = 50;

/** A closed dependency row that counts how often its id is read. */
function countedDependency(overrides: Partial<Task> = {}) {
  let idReads = 0;
  const row = task({ id: "dep", status: "done", ...overrides });
  Object.defineProperty(row, "id", {
    enumerable: true,
    get: () => {
      idReads++;
      return "dep";
    },
  });
  return { row, idReads: () => idReads };
}

const dependants = (overrides: Partial<Task> = {}): Task[] =>
  Array.from({ length: DEPENDANTS }, (_, i) =>
    task({ id: `t-${i}`, dependencies: ["dep"], ...overrides }),
  );

describe("dependency id lookup is built once, not once per task", () => {
  const cases: Array<[string, (s: TaskService) => Promise<unknown>]> = [
    ["listBlocked", (s) => s.listBlocked(SYSTEM_PRINCIPAL)],
    ["listReady", (s) => s.listReady(SYSTEM_PRINCIPAL)],
    ["list", (s) => s.list(SYSTEM_PRINCIPAL, { limit: 100 })],
    [
      "list with fields",
      (s) =>
        s.list(SYSTEM_PRINCIPAL, {
          limit: 100,
          fields: {
            requested: ["id", "blockedBy"],
            select: { id: true, dependencies: true },
            derived: new Set(["blockedBy"]),
            output: ["id", "blockedBy"],
          },
        }),
    ],
    [
      "list by column",
      (s) => s.list(SYSTEM_PRINCIPAL, { column: "blocked", limit: 100 }),
    ],
  ];

  for (const [name, run] of cases) {
    it(name, async () => {
      const dep = countedDependency();
      const { prisma } = makePrisma([dep.row, ...dependants()]);

      await run(new TaskService(prisma));

      expect(dep.idReads()).toBeLessThan(DEPENDANTS / 2);
    });
  }

  it("computeSessionRollup", () => {
    const dep = countedDependency();

    const rollup = computeSessionRollup(
      dependants({ hitl: true }),
      new Set(),
      FixedClock(new Date("2026-01-02T00:00:00.000Z")),
      undefined,
      [dep.row],
    );

    expect(rollup.waitingTasks).toHaveLength(DEPENDANTS);
    expect(dep.idReads()).toBeLessThan(DEPENDANTS / 2);
  });
});
