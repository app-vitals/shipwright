import { describe, expect, it, spyOn } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { computeBlockedBy } from "./blocked-by.ts";
import { FixedClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import type { PrismaClient, Task } from "./index.ts";
import type {
  PrOriginStamper,
  StampOriginInput,
} from "./pull-request-service.ts";
import type { ReadyTaskLike } from "./ready.ts";
import { CLOSED_STATUSES, OPEN_STATUSES } from "./statuses.ts";
import {
  BULK_TX_PER_TASK_TIMEOUT_MS,
  bulkTxTimeoutMs,
  computeSkipStreak,
  MAX_BULK_TASKS,
  type TaskListFilters,
  TaskService,
  WEBHOOK_TX_TIMEOUT_MS,
} from "./task-service.ts";
import { TEST_PRINCIPAL, testPrincipal } from "./test-principal.ts";
import type { WebhookDispatcher } from "./webhook-dispatcher.ts";

// ─── Minimal in-memory stub matching only the logic under test ────────────────

interface MinimalTask extends ReadyTaskLike {
  title: string;
  assignee?: string | null;
}

function makeMinimalTask(overrides: Partial<MinimalTask> = {}): MinimalTask {
  return {
    id: "task-1",
    title: "A task",
    status: "pending",
    branch: null,
    dependencies: [],
    pr: null,
    hitl: null,
    blockedReason: null,
    assignee: null,
    ...overrides,
  };
}

function listBlockedLogic(
  allTasks: MinimalTask[],
): (MinimalTask & { blockedBy: ReturnType<typeof computeBlockedBy> })[] {
  const closed = new Set<string>(CLOSED_STATUSES);
  return allTasks
    .filter((t) => {
      if (t.status === "blocked") return true;
      if (closed.has(t.status)) return false;
      const blockedBy = computeBlockedBy(t, allTasks);
      return blockedBy.length > 0;
    })
    .map((t) => ({ ...t, blockedBy: computeBlockedBy(t, allTasks) }));
}

function applyStateFilter(
  tasks: MinimalTask[],
  filters: TaskListFilters,
): MinimalTask[] {
  if (filters.status) {
    return tasks.filter((t) => t.status === filters.status);
  }
  if (filters.state === "open") {
    const open = new Set<string>(OPEN_STATUSES);
    return tasks.filter((t) => open.has(t.status));
  }
  if (filters.state === "closed") {
    const closed = new Set<string>(CLOSED_STATUSES);
    return tasks.filter((t) => closed.has(t.status));
  }
  if (filters.state === "in_progress") {
    const inProgressStatuses = new Set(["in_progress", "pr_open", "approved"]);
    return tasks.filter((t) => inProgressStatuses.has(t.status));
  }
  // state=ready and state=blocked are handled separately in TaskService (not via filter)
  return tasks;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("TaskService state filter logic (unit)", () => {
  // ─── state=open (unchanged) ─────────────────────────────────────────────────

  it("state=open returns tasks with open statuses", () => {
    const tasks = [
      makeMinimalTask({ id: "t1", status: "pending" }),
      makeMinimalTask({ id: "t2", status: "in_progress" }),
      makeMinimalTask({ id: "t3", status: "done" }),
      makeMinimalTask({ id: "t4", status: "merged" }),
    ];
    const result = applyStateFilter(tasks, { state: "open" });
    expect(result.map((t) => t.id)).toEqual(["t1", "t2"]);
  });

  it("state=open includes all OPEN_STATUSES: pending, in_progress, pr_open, approved, blocked", () => {
    const tasks = OPEN_STATUSES.map((s) =>
      makeMinimalTask({ id: `t-${s}`, status: s }),
    );
    const result = applyStateFilter(tasks, { state: "open" });
    expect(result).toHaveLength(OPEN_STATUSES.length);
  });

  // ─── state=closed (unchanged) ───────────────────────────────────────────────

  it("state=closed returns tasks with closed statuses", () => {
    const tasks = [
      makeMinimalTask({ id: "t1", status: "pending" }),
      makeMinimalTask({ id: "t2", status: "done" }),
      makeMinimalTask({ id: "t3", status: "merged" }),
      makeMinimalTask({ id: "t4", status: "cancelled" }),
    ];
    const result = applyStateFilter(tasks, { state: "closed" });
    expect(result.map((t) => t.id)).toEqual(["t2", "t3", "t4"]);
  });

  it("state=closed includes all CLOSED_STATUSES: merged, done, deployed, released, cancelled", () => {
    const tasks = CLOSED_STATUSES.map((s) =>
      makeMinimalTask({ id: `t-${s}`, status: s }),
    );
    const result = applyStateFilter(tasks, { state: "closed" });
    expect(result).toHaveLength(CLOSED_STATUSES.length);
  });

  // ─── state=in_progress ──────────────────────────────────────────────────────

  it("state=in_progress returns tasks with status in_progress", () => {
    const tasks = [
      makeMinimalTask({ id: "t1", status: "pending" }),
      makeMinimalTask({ id: "t2", status: "in_progress" }),
      makeMinimalTask({ id: "t3", status: "done" }),
    ];
    const result = applyStateFilter(tasks, { state: "in_progress" });
    expect(result.map((t) => t.id)).toEqual(["t2"]);
  });

  it("state=in_progress returns tasks with status pr_open", () => {
    const tasks = [
      makeMinimalTask({ id: "t1", status: "pending" }),
      makeMinimalTask({ id: "t2", status: "pr_open" }),
      makeMinimalTask({ id: "t3", status: "merged" }),
    ];
    const result = applyStateFilter(tasks, { state: "in_progress" });
    expect(result.map((t) => t.id)).toEqual(["t2"]);
  });

  it("state=in_progress returns tasks with status approved", () => {
    const tasks = [
      makeMinimalTask({ id: "t1", status: "pending" }),
      makeMinimalTask({ id: "t2", status: "approved" }),
      makeMinimalTask({ id: "t3", status: "blocked" }),
    ];
    const result = applyStateFilter(tasks, { state: "in_progress" });
    expect(result.map((t) => t.id)).toEqual(["t2"]);
  });

  it("state=in_progress returns all three statuses: in_progress, pr_open, approved", () => {
    const tasks = [
      makeMinimalTask({ id: "t1", status: "in_progress" }),
      makeMinimalTask({ id: "t2", status: "pr_open" }),
      makeMinimalTask({ id: "t3", status: "approved" }),
      makeMinimalTask({ id: "t4", status: "pending" }),
      makeMinimalTask({ id: "t5", status: "done" }),
    ];
    const result = applyStateFilter(tasks, { state: "in_progress" });
    expect(result.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
  });

  it("state=in_progress returns empty array when no matching tasks", () => {
    const tasks = [
      makeMinimalTask({ id: "t1", status: "pending" }),
      makeMinimalTask({ id: "t2", status: "done" }),
    ];
    const result = applyStateFilter(tasks, { state: "in_progress" });
    expect(result).toHaveLength(0);
  });
});

// ─── listBlocked logic ────────────────────────────────────────────────────────

describe("listBlocked logic (unit)", () => {
  it("returns tasks with status=blocked explicitly", () => {
    const tasks = [
      makeMinimalTask({ id: "t1", status: "blocked" }),
      makeMinimalTask({ id: "t2", status: "pending" }),
      makeMinimalTask({ id: "t3", status: "done" }),
    ];
    const result = listBlockedLogic(tasks);
    expect(result.map((t) => t.id)).toEqual(["t1"]);
    expect(result[0].blockedBy).toEqual([{ type: "blocked", reason: null }]);
  });

  it("returns pending tasks with an HITL gate (hitl=true)", () => {
    const tasks = [
      makeMinimalTask({
        id: "t1",
        status: "pending",
        hitl: true,
      }),
      makeMinimalTask({ id: "t2", status: "pending", hitl: false }),
    ];
    const result = listBlockedLogic(tasks);
    expect(result.map((t) => t.id)).toEqual(["t1"]);
    expect(result[0].blockedBy).toContainEqual({ type: "hitl" });
  });

  it("returns pending tasks with unsatisfied dependencies", () => {
    const dep = makeMinimalTask({ id: "dep-1", status: "in_progress" });
    const blocked = makeMinimalTask({
      id: "t1",
      status: "pending",
      dependencies: ["dep-1"],
    });
    const ready = makeMinimalTask({ id: "t2", status: "pending" });
    const tasks = [dep, blocked, ready];
    const result = listBlockedLogic(tasks);
    expect(result.map((t) => t.id)).toEqual(["t1"]);
    expect(result[0].blockedBy).toContainEqual({
      type: "dependency",
      id: "dep-1",
      status: "in_progress",
    });
  });

  it("does not return pending tasks with all deps satisfied (done)", () => {
    const dep = makeMinimalTask({ id: "dep-1", status: "done" });
    const ready = makeMinimalTask({
      id: "t1",
      status: "pending",
      dependencies: ["dep-1"],
    });
    const tasks = [dep, ready];
    const result = listBlockedLogic(tasks);
    expect(result).toHaveLength(0);
  });

  it("returns non-pending open-status tasks (in_progress, pr_open, approved) with a hitl gate or unresolved dependency", () => {
    const tasks = [
      makeMinimalTask({
        id: "t1",
        status: "in_progress",
        hitl: true,
      }),
      makeMinimalTask({
        id: "t2",
        status: "pr_open",
        hitl: true,
      }),
      makeMinimalTask({
        id: "t3",
        status: "approved",
        dependencies: ["dep-1"],
      }),
      makeMinimalTask({ id: "dep-1", status: "in_progress" }),
    ];
    const result = listBlockedLogic(tasks);
    const ids = result.map((t) => t.id);
    expect(ids).toContain("t1");
    expect(ids).toContain("t2");
    expect(ids).toContain("t3");
    expect(ids).not.toContain("dep-1");
  });

  it("does not return non-pending open-status tasks with no blockedBy (in_progress, pr_open, approved)", () => {
    const tasks = [
      makeMinimalTask({ id: "t1", status: "in_progress" }),
      makeMinimalTask({ id: "t2", status: "pr_open" }),
      makeMinimalTask({ id: "t3", status: "approved" }),
    ];
    const result = listBlockedLogic(tasks);
    expect(result).toHaveLength(0);
  });

  it("does not return closed-status tasks even with a non-empty blockedBy (hitl gate)", () => {
    const tasks = [
      makeMinimalTask({
        id: "t1",
        status: "merged",
        hitl: true,
      }),
      makeMinimalTask({
        id: "t2",
        status: "done",
        hitl: true,
      }),
      makeMinimalTask({
        id: "t3",
        status: "released",
        hitl: true,
      }),
      makeMinimalTask({
        id: "t4",
        status: "deployed",
        hitl: true,
      }),
      makeMinimalTask({
        id: "t5",
        status: "cancelled",
        hitl: true,
      }),
    ];
    const result = listBlockedLogic(tasks);
    expect(result).toHaveLength(0);
  });

  it("returns both explicitly blocked and dep-blocked pending tasks together", () => {
    const dep = makeMinimalTask({ id: "dep-1", status: "pending" });
    const depBlocked = makeMinimalTask({
      id: "t1",
      status: "pending",
      dependencies: ["dep-1"],
    });
    const explicitBlocked = makeMinimalTask({ id: "t2", status: "blocked" });
    const unblocked = makeMinimalTask({ id: "t3", status: "pending" });
    const tasks = [dep, depBlocked, explicitBlocked, unblocked];
    const result = listBlockedLogic(tasks);
    const ids = result.map((t) => t.id);
    expect(ids).toContain("t1");
    expect(ids).toContain("t2");
    expect(ids).not.toContain("t3");
    expect(ids).not.toContain("dep-1");
  });

  it("does not return tasks with missing dep IDs if those are unknown → dep-blocked is included", () => {
    const t = makeMinimalTask({
      id: "t1",
      status: "pending",
      dependencies: ["missing-dep"],
    });
    const result = listBlockedLogic([t]);
    expect(result).toHaveLength(1);
    expect(result[0].blockedBy).toContainEqual({
      type: "dependency",
      id: "missing-dep",
      status: "unknown",
    });
  });

  it("blockedBy is computed and attached to results", () => {
    const dep = makeMinimalTask({ id: "dep-1", status: "in_progress" });
    const t = makeMinimalTask({
      id: "t1",
      status: "pending",
      dependencies: ["dep-1"],
    });
    const result = listBlockedLogic([dep, t]);
    expect(result[0]).toHaveProperty("blockedBy");
    expect(result[0].blockedBy).toEqual([
      { type: "dependency", id: "dep-1", status: "in_progress" },
    ]);
  });
});

// ─── TaskService.listBlocked() sort ─────────────────────────────────────────

describe("TaskService.listBlocked() sort (unit)", () => {
  /**
   * Prisma double for listBlocked(): captures the findMany args (in
   * particular orderBy) passed by the service, mirroring the
   * PullRequestService.list() sort unit test pattern
   * (pull-request-service.unit.test.ts). Returns tasks in the order given
   * regardless of orderBy — real ordering is Postgres's job; this double
   * only lets us assert the service *requests* the right orderBy and that
   * the array order it's fed survives listBlocked()'s .map()/.filter().
   */
  function makeListBlockedPrismaDouble(tasks: Task[]) {
    const findManyCalls: Array<{ orderBy?: unknown }> = [];

    const prisma = {
      session: { findMany: async () => [] },
      task: {
        findMany(args: { orderBy?: unknown } = {}) {
          findManyCalls.push(args);
          return Promise.resolve(tasks);
        },
      },
      _findManyCalls: findManyCalls,
    };

    return prisma as unknown as PrismaClient & {
      _findManyCalls: Array<{ orderBy?: unknown }>;
    };
  }

  function makeBlockedTask(overrides: Partial<Task> = {}): Task {
    return {
      id: "task-1",
      title: "A task",
      status: "blocked",
      source: null,
      session: null,
      repo: null,
      description: null,
      acceptanceCriteria: [],
      layer: null,
      branch: null,
      dependencies: [],
      pr: null,
      hours: null,
      addedAt: null,
      startedAt: null,
      prCreatedAt: null,
      mergedAt: null,
      blockedAt: null,
      blockedReason: null,
      note: null,
      type: null,
      priority: null,
      cancelledAt: null,
      completedAt: null,
      ciFixAttempts: null,
      mergeCommit: null,
      prUrl: null,
      assignee: null,
      issue: null,
      model: null,
      complexity: null,
      hitl: null,
      claimedBy: null,
      agentHint: null,
      claimedAt: null,
      heartbeatAt: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      ...overrides,
    } as Task;
  }

  it("listBlocked({ sort: 'desc' }) requests orderBy: { createdAt: 'desc' } from Prisma", async () => {
    const prisma = makeListBlockedPrismaDouble([]);
    const service = new TaskService(prisma);

    await service.listBlocked(TEST_PRINCIPAL, "desc");

    expect(prisma._findManyCalls).toHaveLength(1);
    expect(prisma._findManyCalls[0].orderBy).toEqual({ createdAt: "desc" });
  });

  it("listBlocked() with no sort defaults to orderBy: { createdAt: 'asc' } (current behavior)", async () => {
    const prisma = makeListBlockedPrismaDouble([]);
    const service = new TaskService(prisma);

    await service.listBlocked(TEST_PRINCIPAL);

    expect(prisma._findManyCalls).toHaveLength(1);
    expect(prisma._findManyCalls[0].orderBy).toEqual({ createdAt: "asc" });
  });

  it("listBlocked({ sort: 'desc' }) returns tasks ordered by createdAt descending", async () => {
    // Simulate Postgres honoring orderBy: desc — the double returns tasks
    // pre-sorted newest-first, proving order survives listBlocked()'s
    // subsequent .map()/.filter() calls (both preserve array order in JS).
    const oldest = makeBlockedTask({
      id: "t-oldest",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    const middle = makeBlockedTask({
      id: "t-middle",
      createdAt: new Date("2026-01-02T00:00:00.000Z"),
    });
    const newest = makeBlockedTask({
      id: "t-newest",
      createdAt: new Date("2026-01-03T00:00:00.000Z"),
    });
    const prisma = makeListBlockedPrismaDouble([newest, middle, oldest]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, "desc");

    expect(result.map((t) => t.id)).toEqual([
      "t-newest",
      "t-middle",
      "t-oldest",
    ]);
  });
});

// ─── TaskService.bulk() ─────────────────────────────────────────────────────

// bulk() resolves the account of unscoped principals (422 without one), so
// these fixtures — which carry no accountId — run as an account-scoped caller.
const BULK_PRINCIPAL = { ...TEST_PRINCIPAL, accountId: "acct-unit" };

describe("TaskService.bulk (unit)", () => {
  it("rejects with ConflictError on a P2002 collision and halts the transaction callback at the failing item — nothing after it gets created", async () => {
    const created: string[] = [];
    const fakePrisma = {
      task: {
        findFirst: async () => null,
        create: async ({
          data,
        }: {
          data: { id?: string; session?: string | null };
        }) => {
          if (data.id === "dup-task") {
            throw { code: "P2002" };
          }
          created.push(data.id as string);
          return { ...data };
        },
      },
      // bulk() now wraps the WHOLE call in one $transaction — hand the
      // callback a `tx` that's just this same fake client. None of the test
      // tasks set `session`, so SessionService.upsert() short-circuits as a
      // no-op and never reaches for `tx.session`. A real Postgres
      // transaction would roll back "before-task"'s already-applied insert
      // too; this hand-rolled fake can't fake that rollback (it has no
      // actual storage to unwind) — that guarantee is proven by the
      // integration tests instead. What this unit test CAN assert is the
      // control-flow contract: bulk() rejects with ConflictError, and the
      // loop never reaches the item after the collision.
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn(fakePrisma),
    } as unknown as PrismaClient;

    const service = new TaskService(fakePrisma);

    await expect(
      service.bulk(BULK_PRINCIPAL, [
        { id: "before-task", title: "Before", status: "pending" } as never,
        { id: "dup-task", title: "Duplicate", status: "pending" } as never,
        { id: "after-task", title: "After", status: "pending" } as never,
      ]),
    ).rejects.toBeInstanceOf(ConflictError);

    // "before-task" ran (create() was called for it) before the collision;
    // "after-task" must never have been reached.
    expect(created).toEqual(["before-task"]);
    expect(created).not.toContain("after-task");
  });

  /**
   * Transaction-budget conformance for bulk(), the one dispatching write path
   * the TSW-1.2 parametrized suite below can't cover with a single fixed
   * value. Everything the other eight paths do is bounded; bulk()'s work
   * scales with tasks.length, so its budget has to as well — a fixed 10s
   * budget would eventually be exhausted by the batch's own inserts and
   * surface as a raw Prisma transaction-timeout (generic 500), not the
   * documented 409/502.
   */
  function makeBulkTimeoutRecordingDouble() {
    const optionsSeen: unknown[] = [];
    const prisma = {
      session: { findMany: async () => [] },
      task: {
        findFirst: async () => null,
        create: async ({ data }: { data: Record<string, unknown> }) => ({
          ...data,
          session: null,
        }),
      },
      $transaction: async (
        fn: (tx: unknown) => Promise<unknown>,
        options?: unknown,
      ) => {
        optionsSeen.push(options);
        return fn(prisma);
      },
    };
    return {
      prisma: prisma as unknown as PrismaClient,
      optionsSeen,
    };
  }

  it("bulkTxTimeoutMs() floors at WEBHOOK_TX_TIMEOUT_MS and adds a per-task allowance", () => {
    // An empty batch still gets the shared single-item floor — that floor is
    // what keeps the dispatcher's own AbortSignal the first clock to fire.
    expect(bulkTxTimeoutMs(0)).toBe(WEBHOOK_TX_TIMEOUT_MS);
    expect(bulkTxTimeoutMs(1)).toBe(
      WEBHOOK_TX_TIMEOUT_MS + BULK_TX_PER_TASK_TIMEOUT_MS,
    );
    expect(bulkTxTimeoutMs(50)).toBe(
      WEBHOOK_TX_TIMEOUT_MS + 50 * BULK_TX_PER_TASK_TIMEOUT_MS,
    );
    // Strictly increasing in batch size — the whole point of the change.
    expect(bulkTxTimeoutMs(50)).toBeGreaterThan(bulkTxTimeoutMs(10));
    // And bounded, because MAX_BULK_TASKS caps the input.
    expect(bulkTxTimeoutMs(MAX_BULK_TASKS)).toBe(
      WEBHOOK_TX_TIMEOUT_MS + MAX_BULK_TASKS * BULK_TX_PER_TASK_TIMEOUT_MS,
    );
  });

  it("passes a batch-size-scaled transaction timeout, not the fixed WEBHOOK_TX_TIMEOUT_MS", async () => {
    const { prisma, optionsSeen } = makeBulkTimeoutRecordingDouble();
    const service = new TaskService(prisma, undefined, async () => {});

    await service.bulk(
      BULK_PRINCIPAL,
      Array.from({ length: 20 }, (_, i) => ({
        id: `bulk-${i}`,
        title: "t",
        status: "pending",
      })) as never,
    );

    expect(optionsSeen).toHaveLength(1);
    expect(optionsSeen[0]).toEqual({ timeout: bulkTxTimeoutMs(20) });
    // Regression guard on the reused-fixed-constant bug: a 20-item batch must
    // not be handed the same budget a single-item write path gets.
    expect(optionsSeen[0]).not.toEqual({ timeout: WEBHOOK_TX_TIMEOUT_MS });
  });

  it("rejects a batch over MAX_BULK_TASKS with BadRequestError without opening a transaction", async () => {
    const { prisma, optionsSeen } = makeBulkTimeoutRecordingDouble();
    const service = new TaskService(prisma, undefined, async () => {});

    await expect(
      service.bulk(
        BULK_PRINCIPAL,
        Array.from({ length: MAX_BULK_TASKS + 1 }, (_, i) => ({
          id: `over-${i}`,
          title: "t",
          status: "pending",
        })) as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestError);

    // Rejected up front — no transaction was ever opened for the over-cap
    // batch, so there's nothing left to time out.
    expect(optionsSeen).toHaveLength(0);
  });

  it("accepts a batch of exactly MAX_BULK_TASKS", async () => {
    const { prisma, optionsSeen } = makeBulkTimeoutRecordingDouble();
    const service = new TaskService(prisma, undefined, async () => {});

    const result = await service.bulk(
      BULK_PRINCIPAL,
      Array.from({ length: MAX_BULK_TASKS }, (_, i) => ({
        id: `at-cap-${i}`,
        title: "t",
        status: "pending",
      })) as never,
    );

    expect(result.inserted).toBe(MAX_BULK_TASKS);
    expect(optionsSeen).toHaveLength(1);
  });

  // PWE-3.1: POST /sessions/{slug}/plan runs bulk() inside its own
  // transaction, so bulk() must accept a caller-owned transaction client.
  it("runs on a caller-supplied transaction client without opening its own transaction", async () => {
    const { prisma, optionsSeen } = makeBulkTimeoutRecordingDouble();
    const txCreated: string[] = [];
    const tx = {
      task: {
        findFirst: async () => null,
        create: async ({ data }: { data: Record<string, unknown> }) => {
          txCreated.push(data.id as string);
          return { ...data, session: null };
        },
      },
    };
    const dispatched: unknown[] = [];
    const service = new TaskService(prisma, undefined, async (_type, data) => {
      dispatched.push(data);
    });

    const result = await service.bulk(
      BULK_PRINCIPAL,
      [
        { id: "tx-1", title: "t", status: "pending" },
        { id: "tx-2", title: "t", status: "pending" },
      ] as never,
      tx as never,
    );

    expect(result).toEqual({ inserted: 2, updated: 0, skipped: [] });
    expect(txCreated).toEqual(["tx-1", "tx-2"]);
    // No transaction of its own — the caller owns commit/rollback.
    expect(optionsSeen).toHaveLength(0);
    // Still exactly one dispatch for the whole batch, inside the caller's tx.
    expect(dispatched).toHaveLength(1);
  });

  it("a collision on a caller-supplied transaction client rejects with ConflictError", async () => {
    const { prisma } = makeBulkTimeoutRecordingDouble();
    const tx = {
      task: {
        findFirst: async () => null,
        create: async () => {
          throw { code: "P2002" };
        },
      },
    };
    const service = new TaskService(prisma, undefined, async () => {});
    await expect(
      service.bulk(
        BULK_PRINCIPAL,
        [{ id: "dup", title: "t", status: "pending" }] as never,
        tx as never,
      ),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("enforces MAX_BULK_TASKS on a caller-supplied transaction client too", async () => {
    const { prisma } = makeBulkTimeoutRecordingDouble();
    const service = new TaskService(prisma, undefined, async () => {});
    await expect(
      service.bulk(
        BULK_PRINCIPAL,
        Array.from({ length: MAX_BULK_TASKS + 1 }, (_, i) => ({
          id: `over-tx-${i}`,
          title: "t",
          status: "pending",
        })) as never,
        {
          task: { findFirst: async () => null, create: async () => ({}) },
        } as never,
      ),
    ).rejects.toBeInstanceOf(BadRequestError);
  });
});

// ─── TaskService.list() updatedSince/repo where clause ─────────────────────

describe("TaskService.list() updatedSince/repo where clause", () => {
  /**
   * Prisma double for list(): captures the findMany args (in particular
   * where) passed by the service. The first findMany call is the page query.
   */
  function makeListPrismaDouble() {
    const findManyCalls: Array<{ where?: unknown }> = [];

    const prisma = {
      session: { findMany: async () => [] },
      task: {
        findMany(args: { where?: unknown } = {}) {
          findManyCalls.push(args);
          return Promise.resolve([]);
        },
        count() {
          return Promise.resolve(0);
        },
      },
      _findManyCalls: findManyCalls,
    };

    return prisma as unknown as PrismaClient & {
      _findManyCalls: Array<{ where?: unknown }>;
    };
  }

  it("list({ updatedSince }) sets where.updatedAt = { gte: new Date(updatedSince) }", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);
    const updatedSince = "2026-07-01T00:00:00.000Z";

    await service.list(TEST_PRINCIPAL, { updatedSince });

    // First findMany call is the paginated query with the where clause.
    const where = prisma._findManyCalls[0].where as
      | { updatedAt?: { gte: Date } }
      | undefined;
    expect(where?.updatedAt).toEqual({ gte: new Date(updatedSince) });
  });

  it("list({}) omits where.updatedAt entirely (preserves current unfiltered behavior)", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, {});

    const where = prisma._findManyCalls[0].where as
      | { updatedAt?: unknown }
      | undefined;
    expect(where?.updatedAt).toBeUndefined();
  });

  it("list({ repo, updatedSince }) applies both filters together in where", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);
    const updatedSince = "2026-07-01T00:00:00.000Z";

    await service.list(TEST_PRINCIPAL, { repo: "org/repo", updatedSince });

    const where = prisma._findManyCalls[0].where as
      | { repo?: string; updatedAt?: { gte: Date } }
      | undefined;
    expect(where?.repo).toBe("org/repo");
    expect(where?.updatedAt).toEqual({ gte: new Date(updatedSince) });
  });

  it("list({ createdFrom, createdTo }) sets where.createdAt = { gte, lte }", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, {
      createdFrom: "2026-07-01T00:00:00.000Z",
      createdTo: "2026-07-08T00:00:00.000Z",
    });

    const where = prisma._findManyCalls[0].where as
      | { createdAt?: { gte?: Date; lte?: Date } }
      | undefined;
    expect(where?.createdAt).toEqual({
      gte: new Date("2026-07-01T00:00:00.000Z"),
      lte: new Date("2026-07-08T00:00:00.000Z"),
    });
  });

  it("list({ createdFrom }) alone sets only the gte bound; list({}) omits createdAt", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, {
      createdFrom: "2026-07-01T00:00:00.000Z",
    });
    await service.list(TEST_PRINCIPAL, {});

    const [first, second] = prisma._findManyCalls.map(
      (c) => c.where as { createdAt?: unknown } | undefined,
    );
    expect(first?.createdAt).toEqual({
      gte: new Date("2026-07-01T00:00:00.000Z"),
    });
    expect(second?.createdAt).toBeUndefined();
  });

  it("list({ anchorFrom, anchorTo }) ANDs an inclusive coalesced-anchor OR clause", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);
    const from = "2026-07-01T00:00:00.000Z";
    const to = "2026-07-08T00:00:00.000Z";

    await service.list(TEST_PRINCIPAL, { anchorFrom: from, anchorTo: to });

    const where = prisma._findManyCalls[0].where as {
      AND?: Array<{ OR?: unknown[] }>;
      OR?: unknown;
    };
    expect(where.OR).toBeUndefined();
    const date = { gte: new Date(from), lte: new Date(to) };
    const variants = (field: string) => ({
      OR: [
        { [field]: { gte: from, lte: to } },
        { [field]: { gte: from, equals: "2026-07-08T00:00:00Z" } },
      ],
    });
    expect(where.AND).toEqual([
      {
        OR: [
          variants("completedAt"),
          { AND: [{ completedAt: null }, variants("mergedAt")] },
          {
            AND: [{ completedAt: null, mergedAt: null }, variants("startedAt")],
          },
          {
            completedAt: null,
            mergedAt: null,
            startedAt: null,
            createdAt: date,
          },
        ],
      },
    ]);
  });

  it("list({ anchorFrom }) alone is lower-bound only; absent leaves where untouched; agentScope OR is preserved", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);
    const from = "2026-07-01T00:00:00.000Z";

    await service.list(testPrincipal({ agentId: "a1", repos: ["org/r"] }), {
      anchorFrom: from,
    });
    await service.list(TEST_PRINCIPAL, {});

    const [first, second] = prisma._findManyCalls.map(
      (c) => c.where as { AND?: unknown; OR?: unknown },
    );
    expect(first?.OR).toEqual([
      { assignee: "a1" },
      { repo: { in: ["org/r"] } },
    ]);
    expect(JSON.stringify(first?.AND)).toContain(
      JSON.stringify({ completedAt: { gte: from } }),
    );
    expect(JSON.stringify(first?.AND)).not.toContain("lte");
    expect(second?.AND).toBeUndefined();
  });

  it("list({ agentScope, org, anchorFrom }) keeps the anchor clause alongside the combined OR/org AND", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(testPrincipal({ agentId: "a1", repos: ["org/r"] }), {
      anchorFrom: "2026-07-01T00:00:00.000Z",
      org: "app-vitals",
    });

    const where = prisma._findManyCalls[0].where as {
      AND?: unknown[];
      OR?: unknown;
    };
    expect(where.OR).toBeUndefined();
    expect(JSON.stringify(where.AND)).toContain("completedAt");
    expect(JSON.stringify(where.AND)).toContain("app-vitals");
    expect(JSON.stringify(where.AND)).toContain("org/r");
  });

  it("list({ repo: [..], org, anchorFrom }) keeps the anchor clause when buildRepoOrgWhere returns AND", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, {
      anchorFrom: "2026-07-01T00:00:00.000Z",
      repo: ["app-vitals/a", "app-vitals/b"],
      org: "app-vitals",
    });

    const where = prisma._findManyCalls[0].where as { AND?: unknown[] };
    expect(JSON.stringify(where.AND)).toContain("completedAt");
    expect(JSON.stringify(where.AND)).toContain("app-vitals/a");
  });

  it("list({ anchorFrom: 'nope' }) / anchorTo throw BadRequestError", async () => {
    const service = new TaskService(makeListPrismaDouble());
    await expect(
      service.list(TEST_PRINCIPAL, { anchorFrom: "nope" }),
    ).rejects.toThrow(BadRequestError);
    await expect(
      service.list(TEST_PRINCIPAL, { anchorTo: "nope" }),
    ).rejects.toThrow(BadRequestError);
  });

  it("list({ createdFrom: 'nope' }) / createdTo throw BadRequestError", async () => {
    const service = new TaskService(makeListPrismaDouble());
    await expect(
      service.list(TEST_PRINCIPAL, { createdFrom: "nope" }),
    ).rejects.toThrow(BadRequestError);
    await expect(
      service.list(TEST_PRINCIPAL, { createdTo: "nope" }),
    ).rejects.toThrow(BadRequestError);
  });

  it("list({ updatedSince: 'not-a-date' }) throws BadRequestError instead of passing Invalid Date to Prisma", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await expect(
      service.list(TEST_PRINCIPAL, { updatedSince: "not-a-date" }),
    ).rejects.toThrow(BadRequestError);
  });

  it("list({ hitl: true }) sets where.hitl = true", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, { hitl: true });

    const where = prisma._findManyCalls[0].where as
      | { hitl?: boolean }
      | undefined;
    expect(where?.hitl).toBe(true);
  });

  it("list({ hitl: false }) sets where.hitl = false", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, { hitl: false });

    const where = prisma._findManyCalls[0].where as
      | { hitl?: boolean }
      | undefined;
    expect(where?.hitl).toBe(false);
  });

  it("list({}) omits where.hitl entirely (preserves current unfiltered behavior)", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, {});

    const where = prisma._findManyCalls[0].where as
      | { hitl?: boolean }
      | undefined;
    expect(where?.hitl).toBeUndefined();
  });

  it("list({ kind: 'prd' }) sets where.kind = 'prd' (TKD-1.1)", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, { kind: "prd" });

    const where = prisma._findManyCalls[0].where as
      | { kind?: string }
      | undefined;
    expect(where?.kind).toBe("prd");
  });

  it("list({}) omits where.kind entirely (preserves current unfiltered behavior) (TKD-1.1)", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, {});

    const where = prisma._findManyCalls[0].where as
      | { kind?: string }
      | undefined;
    expect(where?.kind).toBeUndefined();
  });

  it("list({ repo: ['org/a', 'org/b'] }) sets where.repo = { in: [...] } matching both", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, { repo: ["org/a", "org/b"] });

    const where = prisma._findManyCalls[0].where as
      | { repo?: { in: string[] } }
      | undefined;
    expect(where?.repo).toEqual({ in: ["org/a", "org/b"] });
  });

  it("list({ org: 'app-vitals' }) sets where.repo = { startsWith: 'app-vitals/' } via an OR clause", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, { org: "app-vitals" });

    const where = prisma._findManyCalls[0].where as
      | { OR?: Array<{ repo: { startsWith: string } }> }
      | undefined;
    expect(where?.OR).toEqual([{ repo: { startsWith: "app-vitals/" } }]);
  });

  it("list({ org: ['app-vitals', 'acme'] }) sets where.repo OR startsWith clauses for both orgs", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, { org: ["app-vitals", "acme"] });

    const where = prisma._findManyCalls[0].where as
      | { OR?: Array<{ repo: { startsWith: string } }> }
      | undefined;
    expect(where?.OR).toEqual([
      { repo: { startsWith: "app-vitals/" } },
      { repo: { startsWith: "acme/" } },
    ]);
  });

  it("list({ agentScope, org }) combines agentScope's OR and org's OR under AND instead of clobbering either", async () => {
    const prisma = makeListPrismaDouble();
    const service = new TaskService(prisma);

    await service.list(
      testPrincipal({ agentId: "agent-1", repos: ["acme/repo"] }),
      {
        org: "app-vitals",
      },
    );

    const where = prisma._findManyCalls[0].where as
      | {
          OR?: unknown;
          AND?: Array<{ OR: unknown }>;
        }
      | undefined;
    // agentScope's OR must not be silently dropped by the org filter's OR.
    expect(where?.OR).toBeUndefined();
    expect(where?.AND).toEqual([
      {
        OR: [{ assignee: "agent-1" }, { repo: { in: ["acme/repo"] } }],
      },
      { OR: [{ repo: { startsWith: "app-vitals/" } }] },
    ]);
  });

  it("list({ scope }) ORs assignee-in-agentIds with repo-in-repos (assignee only, not claimedBy)", async () => {
    const prisma = makeListPrismaDouble();
    await new TaskService(prisma).list(TEST_PRINCIPAL, {
      scope: { agentIds: ["a", "b"], repos: ["org/r1"] },
    });
    const where = prisma._findManyCalls[0].where as { AND?: unknown[] };
    expect(where.AND).toEqual([
      { OR: [{ assignee: { in: ["a", "b"] } }, { repo: { in: ["org/r1"] } }] },
    ]);
    expect(JSON.stringify(where)).not.toContain("claimedBy");
  });

  it("list({ scope }) with an empty scope yields an empty OR (matches nothing), never everything", async () => {
    const prisma = makeListPrismaDouble();
    await new TaskService(prisma).list(TEST_PRINCIPAL, {
      scope: { agentIds: [], repos: [] },
    });
    const where = prisma._findManyCalls[0].where as { AND?: unknown[] };
    expect(where.AND).toEqual([{ OR: [] }]);
  });

  it("list({ agentIds }) ORs assignee-in and claimedBy-in under AND (any-of agent ids)", async () => {
    const prisma = makeListPrismaDouble();
    await new TaskService(prisma).list(TEST_PRINCIPAL, {
      agentIds: ["a", "b"],
    });
    const where = prisma._findManyCalls[0].where as { AND?: unknown[] };
    expect(where.AND).toEqual([
      {
        OR: [
          { assignee: { in: ["a", "b"] } },
          { claimedBy: { in: ["a", "b"] } },
        ],
      },
    ]);
  });

  it("list({ agentIds: [] }) matches nothing; undefined adds no clause", async () => {
    const prisma = makeListPrismaDouble();
    await new TaskService(prisma).list(TEST_PRINCIPAL, { agentIds: [] });
    expect((prisma._findManyCalls[0].where as { AND?: unknown[] }).AND).toEqual(
      [{ OR: [{ assignee: { in: [] } }, { claimedBy: { in: [] } }] }],
    );
    const prisma2 = makeListPrismaDouble();
    await new TaskService(prisma2).list(TEST_PRINCIPAL, {});
    expect(JSON.stringify(prisma2._findManyCalls[0].where)).not.toContain(
      "claimedBy",
    );
  });

  it("list({ excludeKind }) filters kind not-equal; an explicit kind wins", async () => {
    const prisma = makeListPrismaDouble();
    await new TaskService(prisma).list(TEST_PRINCIPAL, { excludeKind: "idea" });
    expect((prisma._findManyCalls[0].where as { kind?: unknown }).kind).toEqual(
      { not: "idea" },
    );
    const prisma2 = makeListPrismaDouble();
    await new TaskService(prisma2).list(TEST_PRINCIPAL, {
      kind: "dev",
      excludeKind: "idea",
    });
    expect((prisma2._findManyCalls[0].where as { kind?: unknown }).kind).toBe(
      "dev",
    );
  });

  it("list({ scope, repo }) ANDs the repo filter on top of the scope", async () => {
    const prisma = makeListPrismaDouble();
    await new TaskService(prisma).list(TEST_PRINCIPAL, {
      scope: { agentIds: ["a"], repos: [] },
      repo: "org/r1",
    });
    const where = prisma._findManyCalls[0].where as {
      repo?: string;
      AND?: unknown[];
    };
    expect(where.repo).toBe("org/r1");
    expect(where.AND).toEqual([{ OR: [{ assignee: { in: ["a"] } }] }]);
  });

  it("list({ scope, org }) keeps the org OR on where.OR and the scope OR under AND without clobbering", async () => {
    const prisma = makeListPrismaDouble();
    await new TaskService(prisma).list(TEST_PRINCIPAL, {
      scope: { agentIds: ["a"], repos: ["org/r1"] },
      org: "org",
    });
    const where = prisma._findManyCalls[0].where as {
      OR?: unknown;
      AND?: unknown[];
    };
    expect(where.OR).toEqual([{ repo: { startsWith: "org/" } }]);
    expect(where.AND).toEqual([
      { OR: [{ assignee: { in: ["a"] } }, { repo: { in: ["org/r1"] } }] },
    ]);
  });
});

// ─── TaskService.list() blockedBy dependency lookup scoping ────────────────

describe("TaskService.list() blockedBy dependency lookup scoping", () => {
  /**
   * Prisma double that serves a fixed page of tasks plus a dependency task
   * that is NOT part of the returned page — proving the dependency lookup
   * is scoped by dependency IDs (mirroring get()'s pattern), not by
   * page-membership and not an unconditional whole-table scan.
   */
  function makePagedPrismaDouble(pageTasks: Task[], depTask: Task) {
    const findManyCalls: Array<{ where?: { id?: { in: string[] } } }> = [];

    const prisma = {
      session: { findMany: async () => [] },
      task: {
        findMany(args: { where?: { id?: { in: string[] } } } = {}) {
          findManyCalls.push(args);
          // The paginated page-query call has no id-based where clause.
          if (!args.where?.id) {
            return Promise.resolve(pageTasks);
          }
          // Scoped dependency lookup: only return tasks whose id is requested.
          const ids = new Set(args.where.id.in);
          return Promise.resolve(
            [...pageTasks, depTask].filter((t) => ids.has(t.id)),
          );
        },
        count() {
          return Promise.resolve(pageTasks.length);
        },
      },
      $transaction(ops: Array<Promise<unknown> | unknown>) {
        // Support both the legacy array-of-promises shape and a
        // fn-based transaction, since the implementation may split the
        // dependency lookup out of the transaction entirely.
        return Promise.all(
          ops.map((op) => (typeof op === "function" ? op(prisma) : op)),
        );
      },
      _findManyCalls: findManyCalls,
    };

    return prisma as unknown as PrismaClient & {
      _findManyCalls: Array<{ where?: { id?: { in: string[] } } }>;
    };
  }

  function makeFullTask(overrides: Partial<Task> = {}): Task {
    return {
      id: "task-1",
      title: "A task",
      status: "pending",
      source: null,
      session: null,
      repo: null,
      description: null,
      acceptanceCriteria: [],
      layer: null,
      branch: null,
      dependencies: [],
      pr: null,
      hours: null,
      addedAt: null,
      startedAt: null,
      prCreatedAt: null,
      mergedAt: null,
      blockedAt: null,
      blockedReason: null,
      note: null,
      type: null,
      priority: null,
      cancelledAt: null,
      completedAt: null,
      ciFixAttempts: null,
      mergeCommit: null,
      prUrl: null,
      assignee: null,
      issue: null,
      model: null,
      complexity: null,
      hitl: null,
      claimedBy: null,
      agentHint: null,
      claimedAt: null,
      heartbeatAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    } as Task;
  }

  it("resolves a dependency referenced by a page task even though the dependency itself is not part of the page", async () => {
    // dep-1 is intentionally NOT included in pageTasks — a naive query that
    // filtered/matched dependency resolution against the returned page (as
    // opposed to a real `where: { id: { in: depIds } }` lookup) would fail
    // to resolve it, leaving the dependency block "unknown" instead of the
    // real (satisfied) status.
    const depTask = makeFullTask({ id: "dep-1", status: "done" });
    const pageTask = makeFullTask({
      id: "t1",
      status: "pending",
      dependencies: ["dep-1"],
    });

    const prisma = makePagedPrismaDouble([pageTask], depTask);
    const service = new TaskService(prisma);

    const result = await service.list(TEST_PRINCIPAL, {});

    expect(result.tasks).toHaveLength(1);
    // dep-1 is "done" (terminal) so it should be resolved as satisfied —
    // not "unknown", which is what would happen if the lookup were scoped
    // incorrectly (e.g. to the page only) and never found dep-1.
    expect(result.tasks[0].blockedBy).toEqual([]);
  });

  it("scopes the dependency findMany call to id IN (deduped depIds) — no unconditional whole-table findMany remains", async () => {
    const depTask = makeFullTask({ id: "dep-1", status: "in_progress" });
    const pageTaskA = makeFullTask({
      id: "t1",
      dependencies: ["dep-1"],
    });
    const pageTaskB = makeFullTask({
      id: "t2",
      dependencies: ["dep-1"], // shared dep — must be deduped
    });

    const prisma = makePagedPrismaDouble([pageTaskA, pageTaskB], depTask);
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, {});

    // Every findMany call beyond the initial page query must carry a scoped
    // `where: { id: { in: [...] } }` clause — no bare findMany() (which
    // would show up as a call with no `where.id`) beyond the page query.
    const nonPageCalls = prisma._findManyCalls.filter(
      (call) => call.where?.id === undefined,
    );
    // Exactly one unconditioned findMany call is allowed: the page query
    // itself (`where` may be `{}` from empty filters, but never targets
    // dependency resolution without an id filter).
    expect(nonPageCalls.length).toBeLessThanOrEqual(1);

    const depCall = prisma._findManyCalls.find((call) => call.where?.id);
    expect(depCall?.where?.id?.in).toEqual(["dep-1"]);
  });

  it("does not call findMany for dependency resolution when no page task has dependencies", async () => {
    const pageTask = makeFullTask({ id: "t1", dependencies: [] });
    const prisma = makePagedPrismaDouble(
      [pageTask],
      makeFullTask({ id: "unused" }),
    );
    const service = new TaskService(prisma);

    await service.list(TEST_PRINCIPAL, {});

    const depCalls = prisma._findManyCalls.filter((call) => call.where?.id);
    expect(depCalls).toHaveLength(0);
  });
});

// ─── TaskService.distinct() orgs derivation ────────────────────────────────

describe("TaskService.distinct() orgs field (unit)", () => {
  function makeDistinctPrismaDouble(
    rows: Array<{ session: string | null; repo: string | null }>,
  ) {
    const prisma = {
      session: { findMany: async () => [] },
      task: {
        findMany() {
          return Promise.resolve(rows);
        },
      },
    };
    return prisma as unknown as PrismaClient;
  }

  it("derives orgs from the first segment of each distinct repo, deduped and sorted", async () => {
    const prisma = makeDistinctPrismaDouble([
      { session: "s1", repo: "app-vitals/shipwright" },
      { session: "s2", repo: "app-vitals/other-repo" },
      { session: "s3", repo: "acme-inc/backend-api" },
    ]);
    const service = new TaskService(prisma);

    const result = await service.distinct(TEST_PRINCIPAL);

    expect(result.repos).toEqual([
      "acme-inc/backend-api",
      "app-vitals/other-repo",
      "app-vitals/shipwright",
    ]);
    expect(result.orgs).toEqual(["acme-inc", "app-vitals"]);
  });

  it("returns an empty orgs array when there are no repos", async () => {
    const prisma = makeDistinctPrismaDouble([{ session: "s1", repo: null }]);
    const service = new TaskService(prisma);

    const result = await service.distinct(TEST_PRINCIPAL);

    expect(result.repos).toEqual([]);
    expect(result.orgs).toEqual([]);
  });
});

// ─── TaskService.claim() defense-in-depth claimedBy guard ──────────────────

describe("TaskService.claim() defense-in-depth claimedBy guard (unit)", () => {
  /**
   * makeFullTask — full task object for use in Prisma doubles.
   */
  function makeFullTask(overrides: Partial<Task> = {}): Task {
    return {
      id: "task-1",
      title: "A task",
      status: "pending",
      source: null,
      session: null,
      repo: null,
      description: null,
      acceptanceCriteria: [],
      layer: null,
      branch: null,
      dependencies: [],
      pr: null,
      hours: null,
      addedAt: null,
      startedAt: null,
      prCreatedAt: null,
      mergedAt: null,
      blockedAt: null,
      blockedReason: null,
      note: null,
      type: null,
      priority: null,
      cancelledAt: null,
      completedAt: null,
      ciFixAttempts: null,
      mergeCommit: null,
      prUrl: null,
      assignee: null,
      issue: null,
      model: null,
      complexity: null,
      hitl: null,
      claimedBy: null,
      agentHint: null,
      claimedAt: null,
      heartbeatAt: null,
      createdAt: new Date("2026-08-10T12:00:00.000Z"),
      updatedAt: new Date("2026-08-10T12:00:00.000Z"),
      ...overrides,
    } as Task;
  }

  /**
   * makeClaimPrismaDouble — simulates a Postgres row against the *actual* SQL
   * text claim() sends. Reads the tagged-template `strings` to determine
   * whether the query's WHERE clause includes the "claimedBy" IS NULL guard,
   * rather than hardcoding that behavior — so this double breaks (and the
   * ConflictError test below fails) if claim()'s WHERE clause regresses.
   * Also implements task.findUnique to support the existing 404-vs-409 disambiguation.
   */
  interface ClaimPrismaDouble {
    $executeRaw(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<number>;
    task: {
      findUnique(args: { where: { id: string } }): Promise<Task | null>;
      findFirst(args: {
        where: { id: { equals: string } };
      }): Promise<Task | null>;
    };
    taskEvent: {
      create(): Promise<void>;
    };
    $transaction<T>(fn: (tx: ClaimPrismaDouble) => Promise<T>): Promise<T>;
  }

  function makeClaimPrismaDouble(initialTask: Task) {
    // In-memory row state — must be let because $executeRaw mutates it
    let row = { ...initialTask };

    const prisma: ClaimPrismaDouble = {
      async $executeRaw(
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<number> {
        // Determine which WHERE conditions the real SQL text actually asserts.
        const sql = strings.join("?");
        const requiresClaimedByNull = /"claimedBy"\s+IS\s+NULL/i.test(sql);

        // values[0] is claimedBy (the new claimer)
        // values[values.length - 1] is id (the task ID)
        const newClaimedBy = values[0] as string;
        const taskId = values[values.length - 1] as string;

        const matchesId = row.id === taskId;
        const matchesStatus = row.status === "pending";
        const matchesClaimedBy =
          !requiresClaimedByNull || row.claimedBy === null;

        const shouldUpdate = matchesId && matchesStatus && matchesClaimedBy;

        if (shouldUpdate) {
          // Update succeeds — simulate applying the SET clause by reassigning row
          row = {
            ...row,
            status: "in_progress",
            claimedBy: newClaimedBy,
            claimedAt: new Date().toISOString(),
            heartbeatAt: new Date().toISOString(),
            startedAt: row.startedAt ?? new Date().toISOString(),
            updatedAt: new Date(),
          };
          return 1; // 1 row affected
        }
        // WHERE clause did not match — no rows affected
        return 0;
      },
      task: {
        findUnique({ where }: { where: { id: string } }): Promise<Task | null> {
          if (where.id === row.id) {
            return Promise.resolve({ ...row });
          }
          return Promise.resolve(null);
        },
        // The principal's ownership pre-read (case-insensitive id match).
        findFirst({
          where,
        }: {
          where: { id: { equals: string } };
        }): Promise<Task | null> {
          return Promise.resolve(
            where.id.equals.toLowerCase() === row.id.toLowerCase()
              ? { ...row }
              : null,
          );
        },
      },
      taskEvent: {
        create(): Promise<void> {
          return Promise.resolve();
        },
      },
      // claim() wraps the before/after reads and the conditional UPDATE in an
      // interactive $transaction (TCS-1.1) so the TaskEvent audit insert lands
      // atomically with the update. This double just hands the callback the
      // same object back — its `task`/`taskEvent`/`$executeRaw` members are
      // already what claim() needs — which is close enough for this unit
      // test's purposes (no real transactional isolation semantics are being
      // exercised here).
      $transaction<T>(fn: (tx: ClaimPrismaDouble) => Promise<T>): Promise<T> {
        return fn(prisma);
      },
    };

    return prisma as unknown as PrismaClient;
  }

  it("claim() succeeds when task is pending with claimedBy=null (happy path)", async () => {
    const prisma = makeClaimPrismaDouble(
      makeFullTask({
        id: "task-1",
        status: "pending",
        claimedBy: null,
      }),
    );
    const clock = FixedClock(new Date("2026-08-10T12:00:00.000Z"));
    const service = new TaskService(prisma, clock);

    const result = await service.claim(SYSTEM_PRINCIPAL, "task-1", "agent-1");

    expect(result.id).toBe("task-1");
    expect(result.status).toBe("in_progress");
    expect(result.claimedBy).toBe("agent-1");
  });

  it("claim() throws ConflictError when task is pending but claimedBy is already set (defense-in-depth guard)", async () => {
    const prisma = makeClaimPrismaDouble(
      makeFullTask({
        id: "task-1",
        status: "pending",
        claimedBy: "agent-original",
      }),
    );
    const clock = FixedClock(new Date("2026-08-10T12:00:00.000Z"));
    const service = new TaskService(prisma, clock);

    await expect(
      service.claim(SYSTEM_PRINCIPAL, "task-1", "agent-new"),
    ).rejects.toThrow(ConflictError);
  });

  it("claim() throws NotFoundError when task does not exist", async () => {
    const prisma = makeClaimPrismaDouble(
      makeFullTask({
        id: "task-1",
        status: "pending",
        claimedBy: null,
      }),
    );
    const clock = FixedClock(new Date("2026-08-10T12:00:00.000Z"));
    const service = new TaskService(prisma, clock);

    await expect(
      service.claim(SYSTEM_PRINCIPAL, "task-missing", "agent-1"),
    ).rejects.toThrow(NotFoundError);
  });

  it("claim() throws ConflictError when task status is not pending", async () => {
    const prisma = makeClaimPrismaDouble(
      makeFullTask({
        id: "task-1",
        status: "in_progress",
        claimedBy: null,
      }),
    );
    const clock = FixedClock(new Date("2026-08-10T12:00:00.000Z"));
    const service = new TaskService(prisma, clock);

    await expect(
      service.claim(SYSTEM_PRINCIPAL, "task-1", "agent-1"),
    ).rejects.toThrow(ConflictError);
  });

  it("claim() logs task id and claimedBy before rethrowing an unexpected DB error (TCS-5.1)", async () => {
    const dbError = new Error("connection terminated unexpectedly");
    const prisma = {
      task: { findFirst: async () => ({ id: "task-1" }) },
      $transaction(fn: (tx: unknown) => Promise<unknown>) {
        return fn({
          task: {
            findUnique(): Promise<Task | null> {
              return Promise.resolve(null);
            },
          },
          async $executeRaw(): Promise<number> {
            throw dbError;
          },
        });
      },
    } as unknown as PrismaClient;
    const clock = FixedClock(new Date("2026-08-10T12:00:00.000Z"));
    const service = new TaskService(prisma, clock);

    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    try {
      await expect(
        service.claim(SYSTEM_PRINCIPAL, "task-1", "agent-1"),
      ).rejects.toThrow(dbError);

      expect(consoleErrorSpy).toHaveBeenCalled();
      const loggedArgs = consoleErrorSpy.mock.calls.flat().join(" ");
      expect(loggedArgs).toContain("task-1");
      expect(loggedArgs).toContain("agent-1");
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("claim() does NOT log when it throws the expected ConflictError (defense-in-depth guard)", async () => {
    const prisma = makeClaimPrismaDouble(
      makeFullTask({
        id: "task-1",
        status: "pending",
        claimedBy: "agent-original",
      }),
    );
    const clock = FixedClock(new Date("2026-08-10T12:00:00.000Z"));
    const service = new TaskService(prisma, clock);

    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    try {
      await expect(
        service.claim(SYSTEM_PRINCIPAL, "task-1", "agent-new"),
      ).rejects.toThrow(ConflictError);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("claim() does NOT log when it throws the expected NotFoundError (missing task)", async () => {
    const prisma = makeClaimPrismaDouble(
      makeFullTask({
        id: "task-1",
        status: "pending",
        claimedBy: null,
      }),
    );
    const clock = FixedClock(new Date("2026-08-10T12:00:00.000Z"));
    const service = new TaskService(prisma, clock);

    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    try {
      await expect(
        service.claim(SYSTEM_PRINCIPAL, "task-missing", "agent-1"),
      ).rejects.toThrow(NotFoundError);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});

// ─── TaskService.listReady() session/repo/org/source/claimedBy/pr/branch/assignee filters (TRF-1.1) ───

describe("TaskService.listReady() filters (unit)", () => {
  /**
   * makeReadyTask — full task object for use in the listReady() Prisma
   * double. Defaults to a ready, unclaimed, dependency-free pending task.
   */
  function makeReadyTask(overrides: Partial<Task> = {}): Task {
    return {
      id: "task-1",
      title: "A task",
      status: "pending",
      source: null,
      session: null,
      repo: null,
      description: null,
      acceptanceCriteria: [],
      layer: null,
      branch: null,
      dependencies: [],
      pr: null,
      hours: null,
      startedAt: null,
      prCreatedAt: null,
      mergedAt: null,
      blockedAt: null,
      blockedReason: null,
      note: null,
      type: null,
      priority: null,
      cancelledAt: null,
      completedAt: null,
      ciFixAttempts: null,
      mergeCommit: null,
      prUrl: null,
      assignee: null,
      issue: null,
      model: null,
      complexity: null,
      hitl: null,
      claimedBy: null,
      agentHint: null,
      claimedAt: null,
      heartbeatAt: null,
      createdAt: new Date("2026-08-10T12:00:00.000Z"),
      updatedAt: new Date("2026-08-10T12:00:00.000Z"),
      ...overrides,
    } as Task;
  }

  /** Prisma double serving a fixed set of tasks to the whole-graph findMany(). */
  function makeReadyPrismaDouble(tasks: Task[]) {
    const prisma = {
      session: { findMany: async () => [] },
      task: {
        findMany() {
          return Promise.resolve(tasks);
        },
      },
    };
    return prisma as unknown as PrismaClient;
  }

  // ─── derived state ────────────────────────────────────────────────────────

  it("listReady() attaches the derived state (ready) to every row", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "dep", status: "done" }),
      makeReadyTask({ id: "t1" }),
      makeReadyTask({ id: "t2", dependencies: ["dep"] }),
      makeReadyTask({ id: "t3", dependencies: ["missing-dep"] }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL);

    expect(result.map((t) => t.id)).toEqual(["t1", "t2"]);
    for (const t of result) expect(t.state).toBe("ready");
  });

  // ─── session ──────────────────────────────────────────────────────────────

  it("listReady({ session }) returns only tasks matching the session", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", session: "session-a" }),
      makeReadyTask({ id: "t2", session: "session-b" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      session: "session-a",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── source ───────────────────────────────────────────────────────────────

  it("listReady({ source }) returns only tasks matching the source", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", source: "entropy-fix" }),
      makeReadyTask({ id: "t2", source: "plan-session" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      source: "entropy-fix",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── claimedBy ────────────────────────────────────────────────────────────

  it("listReady({ claimedBy }) returns only tasks matching claimedBy", async () => {
    // claimedBy is set on a ready task even though claimed tasks are
    // typically in_progress — the filter is applied uniformly regardless.
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", claimedBy: "agent-x" }),
      makeReadyTask({ id: "t2", claimedBy: "agent-y" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      claimedBy: "agent-x",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── pr ───────────────────────────────────────────────────────────────────

  it("listReady({ pr }) returns only tasks matching the PR number", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", pr: 42 }),
      makeReadyTask({ id: "t2", pr: 99 }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, { pr: 42 });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── branch ───────────────────────────────────────────────────────────────

  it("listReady({ branch }) returns only tasks matching the branch", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", branch: "feat/a" }),
      makeReadyTask({ id: "t2", branch: "feat/b" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      branch: "feat/a",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── hitl (HTF-1.1) ───────────────────────────────────────────────────────
  //
  // resolveReadyTasks() already excludes task.hitl === true from the ready
  // set entirely (see ready.ts:80) — hitl:true tasks are never ready
  // regardless of this filter. The new post-filter narrows among the
  // *already-ready* set (hitl: false or hitl: null), so hitl: true here
  // always yields [], and hitl: false narrows out hitl: null tasks.

  it("listReady({ hitl: true }) returns no tasks — hitl:true tasks are never ready", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", hitl: false }),
      makeReadyTask({ id: "t2", hitl: null }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      hitl: true,
    });

    expect(result).toEqual([]);
  });

  it("listReady({ hitl: false }) returns only tasks with hitl === false", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", hitl: false }),
      makeReadyTask({ id: "t2", hitl: null }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      hitl: false,
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listReady() with hitl unset returns every ready task regardless of hitl value (back-compat)", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", hitl: false }),
      makeReadyTask({ id: "t2", hitl: null }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {});

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
  });

  // ─── kind (TKD-1.1) ─────────────────────────────────────────────────────────
  //
  // ready.ts's unconditional `kind === "prd"` exclusion means such tasks never
  // appear in the ready set regardless of this filter. The filter itself only
  // narrows among tasks that already made it into the ready set (i.e.
  // kind === "dev").

  it("listReady({ kind: 'prd' }) returns empty — matching tasks are excluded from the ready set upstream (TKD-1.1)", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", kind: "prd" }),
      makeReadyTask({ id: "t2", kind: "dev" }),
      makeReadyTask({ id: "t3", kind: "dev" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      kind: "prd",
    });

    expect(result).toEqual([]);
  });

  it("listReady({ kind: 'dev' }) returns only tasks with kind === 'dev' (TKD-1.1)", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", kind: "prd" }),
      makeReadyTask({ id: "t2", kind: "dev" }),
      makeReadyTask({ id: "t3", kind: "dev" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      kind: "dev",
    });

    expect(result.map((t) => t.id).sort()).toEqual(["t2", "t3"]);
  });

  it("listReady() with kind unset excludes kind:'prd' tasks from the ready set, includes the rest (TKD-1.1)", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", kind: "prd" }),
      makeReadyTask({ id: "t2", kind: "dev" }),
      makeReadyTask({ id: "t3", kind: "dev" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {});

    expect(result.map((t) => t.id).sort()).toEqual(["t2", "t3"]);
  });

  // ─── excludeKind ──────────────────────────────────────────────────────────
  // Only dev tasks reach the ready set, so excludeKind is exercised with
  // "dev" here; the idea case is covered on listBlocked below.

  it("listReady({ excludeKind }) drops tasks of that kind; an explicit kind wins", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", kind: "dev" }),
      makeReadyTask({ id: "t2", kind: "dev" }),
    ]);
    const service = new TaskService(prisma);

    const excluded = await service.listReady(TEST_PRINCIPAL, {
      excludeKind: "dev",
    });
    expect(excluded).toEqual([]);

    const kindWins = await service.listReady(TEST_PRINCIPAL, {
      kind: "dev",
      excludeKind: "dev",
    });
    expect(kindWins.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
  });

  // ─── agentIds ─────────────────────────────────────────────────────────────

  it("listReady({ agentIds }) keeps tasks assigned to or claimed by any given agent", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t-assigned", assignee: "agent-a" }),
      makeReadyTask({ id: "t-claimed", claimedBy: "agent-a" }),
      makeReadyTask({ id: "t-other", assignee: "agent-b" }),
      makeReadyTask({ id: "t-none" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      agentIds: ["agent-a"],
    });

    expect(result.map((t) => t.id).sort()).toEqual(["t-assigned", "t-claimed"]);
  });

  // ─── assignee ─────────────────────────────────────────────────────────────

  it("listReady({ assignee }) returns only tasks matching the assignee", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", assignee: "agent-x" }),
      makeReadyTask({ id: "t2", assignee: "agent-y" }),
      makeReadyTask({ id: "t3", assignee: null }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      assignee: "agent-x",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── assignee fallback for repos-absent agent tokens (ARF-1.1) ─────────────
  //
  // When agentId is present and repos is undefined/empty, a caller-supplied
  // assignee filter must not AND-narrow on top of the agentId match — it
  // should fall back to the token's own tasks instead of producing an
  // always-empty result on mismatch. See the original design
  // notes ("Known divergence from what actually shipped" section).

  it("listReady({ assignee }) with agentId present and repos absent falls back to the token's own tasks on a mismatched assignee", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", assignee: "agent-1" }),
      makeReadyTask({ id: "t2", assignee: "agent-2" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(
      testPrincipal({ agentId: "agent-1", repos: [] }),
      {
        assignee: "agent-2",
      },
    );

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listReady({ assignee }) with agentId present and repos an empty array falls back to the token's own tasks on a mismatched assignee", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", assignee: "agent-1" }),
      makeReadyTask({ id: "t2", assignee: "agent-2" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(
      testPrincipal({ agentId: "agent-1", repos: [] }),
      {
        assignee: "agent-2",
      },
    );

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listReady({ assignee }) with agentId present and repos absent is unaffected when assignee matches agentId", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", assignee: "agent-1" }),
      makeReadyTask({ id: "t2", assignee: "agent-2" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(
      testPrincipal({ agentId: "agent-1", repos: [] }),
      {
        assignee: "agent-1",
      },
    );

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listReady({ assignee }) with agentId present and repos non-empty still AND-narrows on a mismatched assignee (repo-scoped case untouched)", async () => {
    const prisma = makeReadyPrismaDouble([
      // Owned by agent-1, in repo scope, but assignee filter targets a
      // different agent — must still be excluded (AND-narrowing preserved).
      makeReadyTask({
        id: "t1",
        assignee: "agent-1",
        repo: "acme/backend-api",
      }),
      // Unassigned pool task in repo scope — also excluded, since the
      // assignee filter doesn't match null.
      makeReadyTask({
        id: "t2",
        assignee: null,
        repo: "acme/backend-api",
      }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(
      testPrincipal({ agentId: "agent-1", repos: ["acme/backend-api"] }),
      {
        assignee: "agent-2",
      },
    );

    expect(result).toEqual([]);
  });

  // ─── repo (array-any-match, mirrors buildRepoOrgWhere) ─────────────────────

  it("listReady({ repo: string }) returns only tasks with an exact repo match", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", repo: "acme/foo" }),
      makeReadyTask({ id: "t2", repo: "acme/bar" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      repo: "acme/foo",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listReady({ repo: string[] }) returns tasks matching any repo in the list", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", repo: "acme/foo" }),
      makeReadyTask({ id: "t2", repo: "acme/bar" }),
      makeReadyTask({ id: "t3", repo: "acme/baz" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      repo: ["acme/foo", "acme/bar"],
    });

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
  });

  // ─── org (startsWith "<org>/", mirrors buildRepoOrgWhere) ──────────────────

  it("listReady({ org: string }) returns tasks whose repo starts with '<org>/'", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", repo: "app-vitals/shipwright" }),
      makeReadyTask({ id: "t2", repo: "acme/backend-api" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      org: "app-vitals",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listReady({ org: string[] }) returns tasks matching any org", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", repo: "app-vitals/shipwright" }),
      makeReadyTask({ id: "t2", repo: "acme/backend-api" }),
      makeReadyTask({ id: "t3", repo: "other/repo" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      org: ["app-vitals", "acme"],
    });

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
  });

  it("listReady({ repo, org }) ANDs repo and org, mirroring buildRepoOrgWhere", async () => {
    const prisma = makeReadyPrismaDouble([
      // Matches both repo list AND org.
      makeReadyTask({ id: "t1", repo: "app-vitals/shipwright" }),
      // Matches repo list but not org.
      makeReadyTask({ id: "t2", repo: "acme/backend-api" }),
      // Matches org but not repo list.
      makeReadyTask({ id: "t3", repo: "app-vitals/other-repo" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      repo: ["app-vitals/shipwright", "acme/backend-api"],
      org: "app-vitals",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── combined filters ───────────────────────────────────────────────────────

  it("listReady() combines multiple new filters together (AND semantics)", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1", session: "session-a", source: "entropy-fix" }),
      makeReadyTask({ id: "t2", session: "session-a", source: "plan-session" }),
      makeReadyTask({ id: "t3", session: "session-b", source: "entropy-fix" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      session: "session-a",
      source: "entropy-fix",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listReady() combines new filters with agentId/repos scoping", async () => {
    const prisma = makeReadyPrismaDouble([
      // Owned by agent-1, matches source filter.
      makeReadyTask({
        id: "t1",
        assignee: "agent-1",
        source: "entropy-fix",
        repo: "acme/backend-api",
      }),
      // Owned by agent-1, but wrong source — excluded by the new filter.
      makeReadyTask({
        id: "t2",
        assignee: "agent-1",
        source: "plan-session",
        repo: "acme/backend-api",
      }),
      // Unassigned pool task in scope, matches source filter.
      makeReadyTask({
        id: "t3",
        assignee: null,
        source: "entropy-fix",
        repo: "acme/backend-api",
      }),
      // Owned by a different agent — excluded by agentId scoping regardless
      // of matching the source filter.
      makeReadyTask({
        id: "t4",
        assignee: "agent-2",
        source: "entropy-fix",
        repo: "acme/backend-api",
      }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(
      testPrincipal({ agentId: "agent-1", repos: ["acme/backend-api"] }),
      {
        source: "entropy-fix",
      },
    );

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t3"]);
  });

  // ─── undefined/empty filters do not exclude tasks ──────────────────────────

  it("listReady() with no filters object returns every ready task (back-compat)", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1" }),
      makeReadyTask({ id: "t2" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL);

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
  });

  it("listReady({}) (empty filters object) returns every ready task", async () => {
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({ id: "t1" }),
      makeReadyTask({ id: "t2" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {});

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
  });

  // ─── dependency graph resolved before filtering ────────────────────────────

  it("listReady() applies filters strictly after dependency resolution — an excluded task still satisfies a dependent's readiness", async () => {
    // depTask is 'done' (satisfies dependency rules) but belongs to a
    // different session — the session filter must not remove it from the
    // whole-graph resolution pass, only from the final returned list. The
    // dependent task must still show up as ready.
    const prisma = makeReadyPrismaDouble([
      makeReadyTask({
        id: "dep-task",
        status: "done",
        session: "session-other",
      }),
      makeReadyTask({
        id: "dependent-task",
        status: "pending",
        session: "session-a",
        dependencies: ["dep-task"],
      }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listReady(TEST_PRINCIPAL, {
      session: "session-a",
    });

    expect(result.map((t) => t.id)).toEqual(["dependent-task"]);
  });
});

// ─── TaskService.listBlocked() filters (ATB-1.2) ────────────────────────────
//
// Mirrors "TaskService.listReady() filters (unit)" above — same filter field
// set (session/source/repo/org/claimedBy/pr/branch/assignee), applied as an
// in-memory post-filter, just evaluated against listBlocked()'s blocked-task
// selection instead of the ready set.

describe("TaskService.listBlocked() filters (unit)", () => {
  /**
   * makeBlockedFilterTask — full task object for use in the listBlocked()
   * Prisma double. Defaults to a plain blocked, unclaimed, dependency-free
   * task so every test only needs to override the fields it cares about.
   */
  function makeBlockedFilterTask(overrides: Partial<Task> = {}): Task {
    return {
      id: "task-1",
      title: "A task",
      status: "blocked",
      source: null,
      session: null,
      repo: null,
      description: null,
      acceptanceCriteria: [],
      layer: null,
      branch: null,
      dependencies: [],
      pr: null,
      hours: null,
      startedAt: null,
      prCreatedAt: null,
      mergedAt: null,
      blockedAt: null,
      blockedReason: null,
      note: null,
      type: null,
      priority: null,
      cancelledAt: null,
      completedAt: null,
      ciFixAttempts: null,
      mergeCommit: null,
      prUrl: null,
      assignee: null,
      issue: null,
      model: null,
      complexity: null,
      hitl: null,
      requiresHumanApproval: false,
      claimedBy: null,
      agentHint: null,
      claimedAt: null,
      heartbeatAt: null,
      createdAt: new Date("2026-08-10T12:00:00.000Z"),
      updatedAt: new Date("2026-08-10T12:00:00.000Z"),
      ...overrides,
    } as Task;
  }

  /** Prisma double serving a fixed set of tasks to the whole-graph findMany(). */
  function makeBlockedFilterPrismaDouble(tasks: Task[]) {
    const prisma = {
      session: { findMany: async () => [] },
      task: {
        findMany() {
          return Promise.resolve(tasks);
        },
      },
    };
    return prisma as unknown as PrismaClient;
  }

  // ─── session ──────────────────────────────────────────────────────────────

  it("listBlocked({ session }) returns only tasks matching the session", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", session: "session-a" }),
      makeBlockedFilterTask({ id: "t2", session: "session-b" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      session: "session-a",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── source ───────────────────────────────────────────────────────────────

  it("listBlocked({ source }) returns only tasks matching the source", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", source: "entropy-fix" }),
      makeBlockedFilterTask({ id: "t2", source: "plan-session" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      source: "entropy-fix",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── claimedBy ────────────────────────────────────────────────────────────

  it("listBlocked({ claimedBy }) returns only tasks matching claimedBy", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", claimedBy: "agent-x" }),
      makeBlockedFilterTask({ id: "t2", claimedBy: "agent-y" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      claimedBy: "agent-x",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── pr ───────────────────────────────────────────────────────────────────

  it("listBlocked({ pr }) returns only tasks matching the PR number", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", pr: 42 }),
      makeBlockedFilterTask({ id: "t2", pr: 99 }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      pr: 42,
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── branch ───────────────────────────────────────────────────────────────

  it("listBlocked({ branch }) returns only tasks matching the branch", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", branch: "feat/a" }),
      makeBlockedFilterTask({ id: "t2", branch: "feat/b" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      branch: "feat/a",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── hitl (HTF-1.1) ───────────────────────────────────────────────────────
  //
  // Unlike listReady(), hitl:true tasks DO appear in the blocked set —
  // computeBlockedBy() sets a {type:"hitl"} blockedBy entry whenever
  // task.hitl === true (blocked-by.ts:66-68), so a pending hitl:true task is
  // blocked. Both fixtures below use status:"blocked" explicitly so they're
  // included in the blocked set regardless of hitl-driven blockedBy content,
  // isolating the hitl post-filter itself from listBlocked()'s inclusion
  // rules.

  it("listBlocked({ hitl: true }) returns only tasks with hitl === true", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", status: "blocked", hitl: true }),
      makeBlockedFilterTask({ id: "t2", status: "blocked", hitl: false }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      hitl: true,
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listBlocked({ hitl: false }) returns only tasks with hitl === false", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", status: "blocked", hitl: true }),
      makeBlockedFilterTask({ id: "t2", status: "blocked", hitl: false }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      hitl: false,
    });

    expect(result.map((t) => t.id)).toEqual(["t2"]);
  });

  it("listBlocked() with hitl unset returns every blocked task regardless of hitl value (back-compat)", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", status: "blocked", hitl: true }),
      makeBlockedFilterTask({ id: "t2", status: "blocked", hitl: false }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {});

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
  });

  // ─── assignee ─────────────────────────────────────────────────────────────

  it("listBlocked({ assignee }) returns only tasks matching the assignee", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", assignee: "agent-x" }),
      makeBlockedFilterTask({ id: "t2", assignee: "agent-y" }),
      makeBlockedFilterTask({ id: "t3", assignee: null }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      assignee: "agent-x",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── assignee fallback for repos-absent agent tokens (ARF-1.1) ─────────────
  //
  // Mirrors the listReady() fallback tests above — see that section's
  // comment and the original design notes ("Known
  // divergence from what actually shipped" section.

  it("listBlocked({ assignee }) with agentId present and repos absent falls back to the token's own tasks on a mismatched assignee", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", assignee: "agent-1" }),
      makeBlockedFilterTask({ id: "t2", assignee: "agent-2" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(
      testPrincipal({ agentId: "agent-1", repos: [] }),
      undefined,
      {
        assignee: "agent-2",
      },
    );

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listBlocked({ assignee }) with agentId present and repos an empty array falls back to the token's own tasks on a mismatched assignee", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", assignee: "agent-1" }),
      makeBlockedFilterTask({ id: "t2", assignee: "agent-2" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(
      testPrincipal({ agentId: "agent-1", repos: [] }),
      undefined,
      {
        assignee: "agent-2",
      },
    );

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listBlocked({ assignee }) with agentId present and repos absent is unaffected when assignee matches agentId", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", assignee: "agent-1" }),
      makeBlockedFilterTask({ id: "t2", assignee: "agent-2" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(
      testPrincipal({ agentId: "agent-1", repos: [] }),
      undefined,
      {
        assignee: "agent-1",
      },
    );

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listBlocked({ assignee }) with agentId present and repos non-empty still AND-narrows on a mismatched assignee (repo-scoped case untouched)", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      // Owned by agent-1, in repo scope, but assignee filter targets a
      // different agent — must still be excluded (AND-narrowing preserved).
      makeBlockedFilterTask({
        id: "t1",
        assignee: "agent-1",
        repo: "acme/backend-api",
      }),
      // Unassigned pool task in repo scope — also excluded, since the
      // assignee filter doesn't match null.
      makeBlockedFilterTask({
        id: "t2",
        assignee: null,
        repo: "acme/backend-api",
      }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(
      testPrincipal({ agentId: "agent-1", repos: ["acme/backend-api"] }),
      undefined,
      { assignee: "agent-2" },
    );

    expect(result).toEqual([]);
  });

  // ─── repo (array-any-match, mirrors buildRepoOrgWhere) ─────────────────────

  it("listBlocked({ repo: string }) returns only tasks with an exact repo match", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", repo: "acme/foo" }),
      makeBlockedFilterTask({ id: "t2", repo: "acme/bar" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      repo: "acme/foo",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listBlocked({ repo: string[] }) returns tasks matching any repo in the list", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", repo: "acme/foo" }),
      makeBlockedFilterTask({ id: "t2", repo: "acme/bar" }),
      makeBlockedFilterTask({ id: "t3", repo: "acme/baz" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      repo: ["acme/foo", "acme/bar"],
    });

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
  });

  // ─── org (startsWith "<org>/", mirrors buildRepoOrgWhere) ──────────────────

  it("listBlocked({ org: string }) returns tasks whose repo starts with '<org>/'", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", repo: "app-vitals/shipwright" }),
      makeBlockedFilterTask({ id: "t2", repo: "acme/backend-api" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      org: "app-vitals",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listBlocked({ org: string[] }) returns tasks matching any org", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1", repo: "app-vitals/shipwright" }),
      makeBlockedFilterTask({ id: "t2", repo: "acme/backend-api" }),
      makeBlockedFilterTask({ id: "t3", repo: "other/repo" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      org: ["app-vitals", "acme"],
    });

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
  });

  it("listBlocked({ repo, org }) ANDs repo and org, mirroring buildRepoOrgWhere", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      // Matches both repo list AND org.
      makeBlockedFilterTask({ id: "t1", repo: "app-vitals/shipwright" }),
      // Matches repo list but not org.
      makeBlockedFilterTask({ id: "t2", repo: "acme/backend-api" }),
      // Matches org but not repo list.
      makeBlockedFilterTask({ id: "t3", repo: "app-vitals/other-repo" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      repo: ["app-vitals/shipwright", "acme/backend-api"],
      org: "app-vitals",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  // ─── combined filters ───────────────────────────────────────────────────────

  it("listBlocked() combines multiple new filters together (AND semantics)", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({
        id: "t1",
        session: "session-a",
        source: "entropy-fix",
      }),
      makeBlockedFilterTask({
        id: "t2",
        session: "session-a",
        source: "plan-session",
      }),
      makeBlockedFilterTask({
        id: "t3",
        session: "session-b",
        source: "entropy-fix",
      }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      session: "session-a",
      source: "entropy-fix",
    });

    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("listBlocked() combines new filters with agentId/repos scoping", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      // Owned by agent-1, matches source filter.
      makeBlockedFilterTask({
        id: "t1",
        assignee: "agent-1",
        source: "entropy-fix",
        repo: "acme/backend-api",
      }),
      // Owned by agent-1, but wrong source — excluded by the new filter.
      makeBlockedFilterTask({
        id: "t2",
        assignee: "agent-1",
        source: "plan-session",
        repo: "acme/backend-api",
      }),
      // Unassigned pool task in scope, matches source filter.
      makeBlockedFilterTask({
        id: "t3",
        assignee: null,
        source: "entropy-fix",
        repo: "acme/backend-api",
      }),
      // Owned by a different agent but in-scope repo, matches source filter
      // — listBlocked()'s repo scope (unlike listReady()'s) includes any
      // assignee for an in-scope repo, not just unassigned pool tasks.
      makeBlockedFilterTask({
        id: "t4",
        assignee: "agent-2",
        source: "entropy-fix",
        repo: "acme/backend-api",
      }),
      // Owned by a different agent, out of repo scope, matches source
      // filter — excluded by agentId/repos scoping regardless.
      makeBlockedFilterTask({
        id: "t5",
        assignee: "agent-2",
        source: "entropy-fix",
        repo: "acme/other-repo",
      }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(
      testPrincipal({ agentId: "agent-1", repos: ["acme/backend-api"] }),
      undefined,
      { source: "entropy-fix" },
    );

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t3", "t4"]);
  });

  // ─── undefined/empty filters do not exclude tasks ──────────────────────────

  it("listBlocked() with no filters object returns every blocked task (back-compat)", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1" }),
      makeBlockedFilterTask({ id: "t2" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL);

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
  });

  it("listBlocked({}) (empty filters object) returns every blocked task", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t1" }),
      makeBlockedFilterTask({ id: "t2" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {});

    expect(result.map((t) => t.id).sort()).toEqual(["t1", "t2"]);
  });

  // ─── dependency graph resolved before filtering ────────────────────────────

  it("listBlocked() applies filters strictly after dependency resolution — an excluded task still contributes a blockedBy entry for an in-scope dependent task", async () => {
    // depTask is still pending (unsatisfied dependency) but belongs to a
    // different session than the filter — if the filter were folded into
    // the initial query (instead of applied as a post-filter over the
    // fully-resolved graph), computeBlockedBy would never see depTask and
    // the dependent task below would be wrongly reported as unblocked.
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({
        id: "dep-task",
        status: "pending",
        session: "session-other",
      }),
      makeBlockedFilterTask({
        id: "dependent-task",
        status: "pending",
        session: "session-a",
        dependencies: ["dep-task"],
      }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      session: "session-a",
    });

    expect(result.map((t) => t.id)).toEqual(["dependent-task"]);
    expect(result[0]?.blockedBy).toContainEqual({
      type: "dependency",
      id: "dep-task",
      status: "pending",
    });
  });

  // ─── excludeKind ──────────────────────────────────────────────────────────

  it("listBlocked({ excludeKind: 'idea' }) drops ideas; an explicit kind: 'idea' wins", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t-dev", kind: "dev" }),
      makeBlockedFilterTask({ id: "t-idea", kind: "idea" }),
    ]);
    const service = new TaskService(prisma);

    const excluded = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      excludeKind: "idea",
    });
    expect(excluded.map((t) => t.id)).toEqual(["t-dev"]);

    const kindWins = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      kind: "idea",
      excludeKind: "idea",
    });
    expect(kindWins.map((t) => t.id)).toEqual(["t-idea"]);
  });

  // ─── agentIds ─────────────────────────────────────────────────────────────

  it("listBlocked({ agentIds }) keeps tasks assigned to or claimed by any given agent", async () => {
    const prisma = makeBlockedFilterPrismaDouble([
      makeBlockedFilterTask({ id: "t-assigned", assignee: "agent-a" }),
      makeBlockedFilterTask({ id: "t-claimed", claimedBy: "agent-a" }),
      makeBlockedFilterTask({ id: "t-other", assignee: "agent-b" }),
      makeBlockedFilterTask({ id: "t-none" }),
    ]);
    const service = new TaskService(prisma);

    const result = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      agentIds: ["agent-a"],
    });

    expect(result.map((t) => t.id).sort()).toEqual(["t-assigned", "t-claimed"]);
  });
});

// ─── TSW-1.2: explicit $transaction timeout on dispatching write paths ────────

/**
 * Every write path that fires the outbound `task.write` webhook from inside
 * its `$transaction` must pass an explicit `{ timeout }` — Prisma's default
 * interactive-transaction timeout (5000ms) exactly ties the dispatcher's own
 * default request timeout, and Prisma's clock starts when the transaction
 * opens rather than when the webhook call starts. If Prisma's clock wins that
 * race it throws a transaction-already-closed error, which isn't an ApiError,
 * so a slow (not failing) receiver surfaces as a 500 instead of the
 * documented 502.
 *
 * These tests assert the options object actually reaches `$transaction` on
 * all eight paths — a regression here is invisible at runtime until a
 * receiver gets slow in production.
 *
 * `bulk()` is deliberately NOT one of the parametrized cases below: since
 * TSW-1.3 it is the one dispatching path whose in-transaction work scales
 * with input size, so it passes a batch-size-scaled budget
 * (`bulkTxTimeoutMs`) rather than the shared fixed constant these cases
 * assert. Its equivalent conformance tests live in the
 * "TaskService.bulk (unit)" describe above.
 */
describe("TaskService task.write transaction timeout (TSW-1.2)", () => {
  function makeTask(overrides: Partial<Task> = {}): Task {
    return {
      id: "task-1",
      title: "A task",
      status: "pending",
      session: null,
      dependencies: [],
      acceptanceCriteria: [],
      claimedBy: null,
      claimedAt: null,
      heartbeatAt: null,
      skipCount: 0,
      lastSkippedAt: null,
      blockedReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    } as unknown as Task;
  }

  /**
   * Records the options argument handed to each `$transaction` call, and is
   * permissive enough about the queries inside to drive every write path
   * (create/update/claim/complete/fail/release/recordSkip/resetSkip) without
   * real transactional semantics — the assertion is purely about the options.
   */
  function makeTimeoutRecordingDouble(seed: Task): {
    prisma: PrismaClient;
    optionsSeen: unknown[];
  } {
    const optionsSeen: unknown[] = [];
    let row: Task = { ...seed };

    const applyData = (data: Record<string, unknown>): void => {
      const next: Record<string, unknown> = { ...row };
      for (const [key, value] of Object.entries(data)) {
        if (
          typeof value === "object" &&
          value !== null &&
          "increment" in value
        ) {
          const current = (next[key] as number | null) ?? 0;
          next[key] = current + (value as { increment: number }).increment;
          continue;
        }
        next[key] = value;
      }
      row = next as unknown as Task;
    };

    const client = {
      task: {
        create({ data }: { data: Record<string, unknown> }): Promise<Task> {
          applyData(data);
          return Promise.resolve({ ...row });
        },
        findUnique(): Promise<Task> {
          return Promise.resolve({ ...row });
        },
        findFirst(): Promise<Task> {
          return Promise.resolve({ ...row });
        },
        update({ data }: { data: Record<string, unknown> }): Promise<Task> {
          applyData(data);
          return Promise.resolve({ ...row });
        },
      },
      taskEvent: {
        create(): Promise<void> {
          return Promise.resolve();
        },
      },
      $executeRaw(): Promise<number> {
        return Promise.resolve(1);
      },
      $transaction<T>(fn: (tx: unknown) => Promise<T>, options?: unknown) {
        optionsSeen.push(options);
        return fn(client);
      },
    };

    return { prisma: client as unknown as PrismaClient, optionsSeen };
  }

  const noopDispatcher: WebhookDispatcher = async () => {};

  const cases: Array<{
    name: string;
    seed: Task;
    run: (service: TaskService) => Promise<unknown>;
  }> = [
    {
      name: "create",
      seed: makeTask(),
      run: (s) =>
        s.create(
          TEST_PRINCIPAL,
          {
            title: "t",
            status: "pending",
          },
          { accountOverride: DEFAULT_ACCOUNT_ID },
        ),
    },
    {
      name: "update",
      seed: makeTask(),
      run: (s) => s.update(SYSTEM_PRINCIPAL, "task-1", { title: "renamed" }),
    },
    {
      name: "claim",
      seed: makeTask({ status: "pending", claimedBy: null }),
      run: (s) => s.claim(SYSTEM_PRINCIPAL, "task-1", "agent-a"),
    },
    {
      name: "complete",
      seed: makeTask({ status: "in_progress" }),
      run: (s) => s.complete(SYSTEM_PRINCIPAL, "task-1"),
    },
    {
      name: "fail",
      seed: makeTask({ status: "in_progress" }),
      run: (s) => s.fail(SYSTEM_PRINCIPAL, "task-1", "because"),
    },
    {
      name: "release",
      seed: makeTask({ status: "in_progress", claimedBy: "agent-a" }),
      run: (s) => s.release(SYSTEM_PRINCIPAL, "task-1"),
    },
    {
      name: "recordSkip",
      seed: makeTask(),
      run: (s) => s.recordSkip(SYSTEM_PRINCIPAL, "task-1"),
    },
    {
      name: "resetSkip",
      seed: makeTask({ skipCount: 2 } as Partial<Task>),
      run: (s) => s.resetSkip(SYSTEM_PRINCIPAL, "task-1"),
    },
    {
      name: "unblock",
      seed: makeTask({ status: "blocked" } as Partial<Task>),
      run: (s) => s.unblock(SYSTEM_PRINCIPAL, "task-1"),
    },
  ];

  for (const { name, seed, run } of cases) {
    it(`${name}() passes an explicit transaction timeout of WEBHOOK_TX_TIMEOUT_MS`, async () => {
      const { prisma, optionsSeen } = makeTimeoutRecordingDouble(seed);
      const service = new TaskService(prisma, undefined, noopDispatcher);

      await run(service);

      expect(optionsSeen).toHaveLength(1);
      expect(optionsSeen[0]).toEqual({ timeout: WEBHOOK_TX_TIMEOUT_MS });
    });
  }

  it("leaves headroom over Prisma's 5000ms default transaction timeout, which the webhook default would otherwise tie", () => {
    // The specific collision under review: Prisma's default interactive
    // transaction timeout is 5000ms, identical to the dispatcher's former
    // default request timeout. The explicit override must be strictly
    // greater, or the fix is cosmetic.
    const PRISMA_DEFAULT_TX_TIMEOUT_MS = 5000;
    expect(WEBHOOK_TX_TIMEOUT_MS).toBeGreaterThan(PRISMA_DEFAULT_TX_TIMEOUT_MS);
  });
});

// ─── TaskService.release() terminal-state guard (CRT-1.1) ──────────────────────

describe("TaskService.release() terminal-state guard (CRT-1.1)", () => {
  interface TaskUpdateCall {
    where: { id: string };
    data: Record<string, unknown>;
  }

  interface TaskReleaseDouble {
    task: {
      findUnique: (args: { where: { id: string } }) => Promise<Task | null>;
      findFirst: (args: unknown) => Promise<Task | null>;
      update: (args: TaskUpdateCall) => Promise<Task>;
    };
    taskEvent: {
      create: (args: unknown) => Promise<void>;
    };
    $transaction<T>(
      fn: (tx: unknown) => Promise<T>,
      options?: unknown,
    ): Promise<T>;
    _updateCalls: TaskUpdateCall[];
  }

  function makeReleaseDouble(
    findUniqueResult: Partial<Task>,
  ): TaskReleaseDouble {
    const updateCalls: TaskUpdateCall[] = [];

    const double: TaskReleaseDouble = {
      task: {
        findUnique(_args: unknown): Promise<Task | null> {
          return Promise.resolve(findUniqueResult as Task | null);
        },
        findFirst(_args: unknown): Promise<Task | null> {
          return Promise.resolve(findUniqueResult as Task | null);
        },
        update(args: TaskUpdateCall): Promise<Task> {
          updateCalls.push(args);
          return Promise.resolve({
            id: "task-1",
            title: "A task",
            status: "pending",
            session: null,
            dependencies: [],
            acceptanceCriteria: [],
            claimedBy: null,
            claimedAt: null,
            heartbeatAt: null,
            skipCount: 0,
            lastSkippedAt: null,
            blockedReason: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...(findUniqueResult ?? {}),
            ...args.data,
          } as Task);
        },
      },
      taskEvent: {
        create(_args: unknown): Promise<void> {
          return Promise.resolve();
        },
      },
      $transaction<T>(
        fn: (tx: unknown) => Promise<T>,
        _options?: unknown,
      ): Promise<T> {
        return fn(double);
      },
      _updateCalls: updateCalls,
    };

    return double;
  }

  const noopDispatcher: WebhookDispatcher = async () => {};

  it("status:in_progress — resets status to pending, clears claim fields", async () => {
    const double = makeReleaseDouble({
      id: "task-1",
      status: "in_progress",
      claimedBy: "agent-a",
      claimedAt: "2026-08-10T12:00:00.000Z",
      heartbeatAt: "2026-08-10T12:01:00.000Z",
    } as Partial<Task>);
    const svc = new TaskService(
      double as unknown as PrismaClient,
      undefined,
      noopDispatcher,
    );

    await svc.release(SYSTEM_PRINCIPAL, "task-1");

    expect(double._updateCalls).toHaveLength(1);
    const { data } = double._updateCalls[0];
    expect(data.status).toBe("pending");
    expect(data.claimedBy).toBeNull();
    expect(data.claimedAt).toBeNull();
    expect(data.heartbeatAt).toBeNull();
  });

  it("status:cancelled — preserves status, clears claim fields", async () => {
    const double = makeReleaseDouble({
      id: "task-1",
      status: "cancelled",
      claimedBy: "agent-a",
      claimedAt: "2026-08-10T12:00:00.000Z",
      heartbeatAt: "2026-08-10T12:01:00.000Z",
    } as Partial<Task>);
    const svc = new TaskService(
      double as unknown as PrismaClient,
      undefined,
      noopDispatcher,
    );

    await svc.release(SYSTEM_PRINCIPAL, "task-1");

    expect(double._updateCalls).toHaveLength(1);
    const { data } = double._updateCalls[0];
    expect("status" in data).toBe(false);
    expect(data.claimedBy).toBeNull();
    expect(data.claimedAt).toBeNull();
    expect(data.heartbeatAt).toBeNull();
  });

  it("status:pending — preserves status (not in_progress), clears claim fields", async () => {
    const double = makeReleaseDouble({
      id: "task-1",
      status: "pending",
      claimedBy: "agent-a",
      claimedAt: "2026-08-10T12:00:00.000Z",
      heartbeatAt: "2026-08-10T12:01:00.000Z",
    } as Partial<Task>);
    const svc = new TaskService(
      double as unknown as PrismaClient,
      undefined,
      noopDispatcher,
    );

    await svc.release(SYSTEM_PRINCIPAL, "task-1");

    expect(double._updateCalls).toHaveLength(1);
    const { data } = double._updateCalls[0];
    expect("status" in data).toBe(false);
    expect(data.claimedBy).toBeNull();
    expect(data.claimedAt).toBeNull();
    expect(data.heartbeatAt).toBeNull();
  });

  it("status:pr_open — preserves status, clears claim fields", async () => {
    const double = makeReleaseDouble({
      id: "task-1",
      status: "pr_open",
      claimedBy: "agent-a",
      claimedAt: "2026-08-10T12:00:00.000Z",
      heartbeatAt: "2026-08-10T12:01:00.000Z",
    } as Partial<Task>);
    const svc = new TaskService(
      double as unknown as PrismaClient,
      undefined,
      noopDispatcher,
    );

    await svc.release(SYSTEM_PRINCIPAL, "task-1");

    expect(double._updateCalls).toHaveLength(1);
    const { data } = double._updateCalls[0];
    expect("status" in data).toBe(false);
    expect(data.claimedBy).toBeNull();
    expect(data.claimedAt).toBeNull();
    expect(data.heartbeatAt).toBeNull();
  });

  it("status:merged — preserves status, clears claim fields", async () => {
    const double = makeReleaseDouble({
      id: "task-1",
      status: "merged",
      claimedBy: "agent-a",
      claimedAt: "2026-08-10T12:00:00.000Z",
      heartbeatAt: "2026-08-10T12:01:00.000Z",
    } as Partial<Task>);
    const svc = new TaskService(
      double as unknown as PrismaClient,
      undefined,
      noopDispatcher,
    );

    await svc.release(SYSTEM_PRINCIPAL, "task-1");

    expect(double._updateCalls).toHaveLength(1);
    const { data } = double._updateCalls[0];
    expect("status" in data).toBe(false);
    expect(data.claimedBy).toBeNull();
    expect(data.claimedAt).toBeNull();
    expect(data.heartbeatAt).toBeNull();
  });

  it("status:done — preserves status, clears claim fields", async () => {
    const double = makeReleaseDouble({
      id: "task-1",
      status: "done",
      claimedBy: "agent-a",
      claimedAt: "2026-08-10T12:00:00.000Z",
      heartbeatAt: "2026-08-10T12:01:00.000Z",
    } as Partial<Task>);
    const svc = new TaskService(
      double as unknown as PrismaClient,
      undefined,
      noopDispatcher,
    );

    await svc.release(SYSTEM_PRINCIPAL, "task-1");

    expect(double._updateCalls).toHaveLength(1);
    const { data } = double._updateCalls[0];
    expect("status" in data).toBe(false);
    expect(data.claimedBy).toBeNull();
    expect(data.claimedAt).toBeNull();
    expect(data.heartbeatAt).toBeNull();
  });
});

// ─── TaskService.unblock() atomic guard (UNB-1.1) ──────────────────────────
//
// Mirrors claim()'s conditional-UPDATE pattern (WHERE status='blocked'
// instead of WHERE status='pending' AND claimedBy IS NULL), and mirrors the
// CRT-1.1 release() describe block above in style: one case per status
// confirming ONLY 'blocked' succeeds, every other status 409s (never a
// silent no-op — that's the CRT-1.1 bug this endpoint must not repeat).

describe("TaskService.unblock() atomic guard (UNB-1.1)", () => {
  function makeFullTask(overrides: Partial<Task> = {}): Task {
    return {
      id: "task-1",
      title: "A task",
      status: "blocked",
      source: null,
      session: null,
      repo: null,
      description: null,
      acceptanceCriteria: [],
      layer: null,
      branch: null,
      dependencies: [],
      pr: null,
      hours: null,
      startedAt: null,
      prCreatedAt: null,
      mergedAt: null,
      blockedAt: "2026-08-10T11:00:00.000Z",
      blockedReason: "stuck",
      note: null,
      type: null,
      priority: null,
      cancelledAt: null,
      completedAt: null,
      ciFixAttempts: null,
      mergeCommit: null,
      prUrl: null,
      assignee: null,
      issue: null,
      model: null,
      complexity: null,
      hitl: null,
      claimedBy: "agent-a",
      agentHint: null,
      claimedAt: "2026-08-10T10:00:00.000Z",
      heartbeatAt: "2026-08-10T10:05:00.000Z",
      skipCount: 3,
      lastSkippedAt: "2026-08-10T09:00:00.000Z",
      lastSkipReason: "spun out after 3 skips",
      createdAt: new Date("2026-08-10T09:00:00.000Z"),
      updatedAt: new Date("2026-08-10T09:00:00.000Z"),
      ...overrides,
    } as Task;
  }

  /**
   * makeUnblockPrismaDouble — simulates a Postgres row against the *actual*
   * SQL text unblock() sends, mirroring makeClaimPrismaDouble above. Reads
   * the tagged-template `strings` to determine whether the WHERE clause
   * gates on status='blocked', rather than hardcoding that behavior — so
   * this double breaks (and the ConflictError tests below fail) if
   * unblock()'s WHERE clause regresses into a silent no-op.
   */
  interface UnblockPrismaDouble {
    $executeRaw(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<number>;
    task: {
      findUnique(args: { where: { id: string } }): Promise<Task | null>;
      findFirst(args: {
        where: { id: { equals: string } };
      }): Promise<Task | null>;
    };
    taskEvent: {
      create(args: { data: Record<string, unknown> }): Promise<void>;
    };
    pullRequest: {
      findFirst(args: {
        where: {
          repo: string;
          prNumber: number;
          accountId: string;
          blocked?: boolean;
        };
      }): Promise<{ state: string } | null>;
    };
    $transaction<T>(fn: (tx: UnblockPrismaDouble) => Promise<T>): Promise<T>;
  }

  function makeUnblockPrismaDouble(
    initialTask: Task | null,
    prState: "open" | "merged" | "closed" | null = null,
  ) {
    const executed: { strings: string; values: unknown[] }[] = [];
    const events: Record<string, unknown>[] = [];
    let row: Task | null = initialTask ? { ...initialTask } : null;

    const prisma: UnblockPrismaDouble = {
      async $executeRaw(
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<number> {
        const sql = strings.join("?");
        const requiresBlocked = /status\s*=\s*'blocked'/i.test(sql);
        const taskId = values[values.length - 1] as string;
        executed.push({ strings: sql, values });
        // values: [target, mergedStamp, deployedStamp, releasedStamp, id]
        const [target, mergedStamp, deployedStamp, releasedStamp] = values as [
          Task["status"],
          string | null,
          string | null,
          string | null,
        ];

        if (!row || row.id !== taskId) return 0;
        const matchesStatus = !requiresBlocked || row.status === "blocked";
        if (!matchesStatus) return 0;

        row = {
          ...row,
          status: target,
          blockedReason: null,
          blockedAt: null,
          claimedBy: null,
          claimedAt: null,
          heartbeatAt: null,
          skipCount: 0,
          lastSkippedAt: null,
          lastSkipReason: null,
          mergedAt: row.mergedAt ?? mergedStamp,
          deployedAt: row.deployedAt ?? deployedStamp,
          releasedAt: row.releasedAt ?? releasedStamp,
          updatedAt: new Date(),
        } as Task;
        return 1;
      },
      task: {
        findUnique({ where }: { where: { id: string } }): Promise<Task | null> {
          if (row && where.id === row.id) return Promise.resolve({ ...row });
          return Promise.resolve(null);
        },
        // loadAccessible(principal, id) resolves the task through findFirst.
        findFirst({
          where,
        }: {
          where: { id: { equals: string } };
        }): Promise<Task | null> {
          if (row && where.id.equals === row.id) {
            return Promise.resolve({ ...row });
          }
          return Promise.resolve(null);
        },
      },
      taskEvent: {
        create(args: { data: Record<string, unknown> }): Promise<void> {
          events.push(args.data);
          return Promise.resolve();
        },
      },
      pullRequest: {
        findFirst(args: {
          where: { blocked?: boolean };
        }): Promise<{ state: string } | null> {
          // The PR double is never blocked, so the linked-PR clear (which
          // filters on blocked: true) finds nothing; the state lookup used
          // for target inference carries no such filter.
          if (args.where.blocked) return Promise.resolve(null);
          return Promise.resolve(prState ? { state: prState } : null);
        },
      },
      $transaction<T>(fn: (tx: UnblockPrismaDouble) => Promise<T>): Promise<T> {
        return fn(prisma);
      },
    };

    return Object.assign(prisma as unknown as PrismaClient, {
      executed,
      events,
    });
  }

  const STATUSES_OTHER_THAN_BLOCKED = [
    "pending",
    "in_progress",
    "cancelled",
    "pr_open",
    "approved",
    "merged",
    "deployed",
    "done",
  ] as const;

  it("unblock() succeeds when task status is blocked (happy path)", async () => {
    const prisma = makeUnblockPrismaDouble(makeFullTask({ status: "blocked" }));
    const service = new TaskService(
      prisma,
      FixedClock(new Date("2026-08-10T12:00:00.000Z")),
    );

    const result = await service.unblock(SYSTEM_PRINCIPAL, "task-1");

    expect(result.status).toBe("pending");
  });

  for (const status of STATUSES_OTHER_THAN_BLOCKED) {
    it(`unblock() throws ConflictError (409) when task status is '${status}', not a silent no-op`, async () => {
      const prisma = makeUnblockPrismaDouble(
        makeFullTask({ status: status as Task["status"] }),
      );
      const service = new TaskService(
        prisma,
        FixedClock(new Date("2026-08-10T12:00:00.000Z")),
      );

      await expect(service.unblock(SYSTEM_PRINCIPAL, "task-1")).rejects.toThrow(
        ConflictError,
      );
    });
  }

  it("unblock() throws NotFoundError when the task does not exist", async () => {
    const prisma = makeUnblockPrismaDouble(null);
    const service = new TaskService(
      prisma,
      FixedClock(new Date("2026-08-10T12:00:00.000Z")),
    );

    await expect(
      service.unblock(SYSTEM_PRINCIPAL, "missing-task"),
    ).rejects.toThrow(NotFoundError);
  });

  it("unblock() clears blockedReason/blockedAt/claimedBy/claimedAt/heartbeatAt and resets skipCount/lastSkippedAt/lastSkipReason on success", async () => {
    const prisma = makeUnblockPrismaDouble(
      makeFullTask({
        status: "blocked",
        blockedReason: "spun out after 3 skips",
        blockedAt: "2026-08-10T11:00:00.000Z",
        claimedBy: "agent-a",
        claimedAt: "2026-08-10T10:00:00.000Z",
        heartbeatAt: "2026-08-10T10:05:00.000Z",
        skipCount: 3,
        lastSkippedAt: "2026-08-10T09:00:00.000Z",
        lastSkipReason: "dev-task:deferred:unmet-hidden-requirement",
      }),
    );
    const service = new TaskService(
      prisma,
      FixedClock(new Date("2026-08-10T12:00:00.000Z")),
    );

    const result = await service.unblock(SYSTEM_PRINCIPAL, "task-1");

    expect(result.status).toBe("pending");
    expect(result.blockedReason).toBeNull();
    expect(result.blockedAt).toBeNull();
    expect(result.claimedBy).toBeNull();
    expect(result.claimedAt).toBeNull();
    expect(result.heartbeatAt).toBeNull();
    expect(result.skipCount).toBe(0);
    expect(result.lastSkippedAt).toBeNull();
    // SRB-1.1: unblock() must also clear lastSkipReason — otherwise a task
    // unblocked by a human would resume its old skip-reason streak on the
    // very next matching skip instead of starting fresh.
    expect(result.lastSkipReason).toBeNull();
  });

  // ── UBL-1.1: `to` target + PR-state inference ──────────────────────────────

  const clock = () => FixedClock(new Date("2026-08-10T12:00:00.000Z"));
  const withPr = { pr: 42, repo: "org/repo" } as Partial<Task>;

  const INFERENCE_TABLE: {
    name: string;
    task: Partial<Task>;
    prState: "open" | "merged" | "closed" | null;
    expected: Task["status"] | "409";
  }[] = [
    { name: "no pr -> pending", task: {}, prState: null, expected: "pending" },
    {
      name: "no pr ignores any PR row -> pending",
      task: {},
      prState: "merged",
      expected: "pending",
    },
    {
      name: "open PR -> pr_open",
      task: withPr,
      prState: "open",
      expected: "pr_open",
    },
    {
      name: "merged PR -> merged",
      task: withPr,
      prState: "merged",
      expected: "merged",
    },
    {
      name: "closed-unmerged PR -> 409",
      task: withPr,
      prState: "closed",
      expected: "409",
    },
    {
      name: "pr set but no PR row -> pr_open",
      task: withPr,
      prState: null,
      expected: "pr_open",
    },
  ];

  for (const row of INFERENCE_TABLE) {
    it(`unblock() without \`to\` infers: ${row.name}`, async () => {
      const prisma = makeUnblockPrismaDouble(
        makeFullTask({ status: "blocked", ...row.task }),
        row.prState,
      );
      const service = new TaskService(prisma, clock());
      if (row.expected === "409") {
        await expect(
          service.unblock(SYSTEM_PRINCIPAL, "task-1"),
        ).rejects.toThrow(ConflictError);
        expect(prisma.executed).toHaveLength(0);
        return;
      }
      const result = await service.unblock(SYSTEM_PRINCIPAL, "task-1");
      expect(result.status).toBe(row.expected);
      expect(result.claimedBy).toBeNull();
      expect(result.skipCount).toBe(0);
    });
  }

  it("unblock() inference never yields deployed or released", async () => {
    for (const prState of ["open", "merged", "closed", null] as const) {
      const prisma = makeUnblockPrismaDouble(
        makeFullTask({ status: "blocked", ...withPr }),
        prState,
      );
      const service = new TaskService(prisma, clock());
      const result = await service
        .unblock(SYSTEM_PRINCIPAL, "task-1")
        .catch(() => ({ status: "409" }));
      expect(["deployed", "released"]).not.toContain(result.status);
    }
  });

  it("unblock({to}) overrides inference, including for a closed-unmerged PR", async () => {
    const prisma = makeUnblockPrismaDouble(
      makeFullTask({ status: "blocked", ...withPr }),
      "closed",
    );
    const service = new TaskService(prisma, clock());
    const result = await service.unblock(SYSTEM_PRINCIPAL, "task-1", {
      to: "pr_open",
    });
    expect(result.status).toBe("pr_open");
  });

  for (const to of ["pr_open", "merged", "deployed", "released"] as const) {
    it(`unblock({to:'${to}'}) throws BadRequestError (400) when the task has no pr`, async () => {
      const prisma = makeUnblockPrismaDouble(
        makeFullTask({ status: "blocked", pr: null }),
      );
      const service = new TaskService(prisma, clock());
      await expect(
        service.unblock(SYSTEM_PRINCIPAL, "task-1", { to }),
      ).rejects.toThrow(BadRequestError);
      expect(prisma.executed).toHaveLength(0);
    });
  }

  it("unblock({to:'pending'}) is allowed on a task with a pr", async () => {
    const prisma = makeUnblockPrismaDouble(
      makeFullTask({ status: "blocked", ...withPr }),
      "open",
    );
    const service = new TaskService(prisma, clock());
    const result = await service.unblock(SYSTEM_PRINCIPAL, "task-1", {
      to: "pending",
    });
    expect(result.status).toBe("pending");
  });

  it("unblock() rejects an unknown `to` with BadRequestError", async () => {
    const prisma = makeUnblockPrismaDouble(
      makeFullTask({ status: "blocked", ...withPr }),
    );
    const service = new TaskService(prisma, clock());
    await expect(
      service.unblock(SYSTEM_PRINCIPAL, "task-1", { to: "approved" as never }),
    ).rejects.toThrow(BadRequestError);
  });

  it("unblock() on a non-blocked task is still 409 even with an invalid-for-task `to`", async () => {
    const prisma = makeUnblockPrismaDouble(
      makeFullTask({ status: "pending", pr: null }),
    );
    const service = new TaskService(prisma, clock());
    await expect(
      service.unblock(SYSTEM_PRINCIPAL, "task-1", { to: "merged" }),
    ).rejects.toThrow(ConflictError);
  });

  it("unblock() stamps mergedAt/deployedAt/releasedAt cumulatively for terminal targets, only when empty", async () => {
    const now = "2026-08-10T12:00:00.000Z";
    const cases = [
      { to: "merged", merged: now, deployed: null, released: null },
      { to: "deployed", merged: now, deployed: now, released: now },
      { to: "released", merged: now, deployed: now, released: now },
    ] as const;
    for (const c of cases) {
      const prisma = makeUnblockPrismaDouble(
        makeFullTask({ status: "blocked", ...withPr }),
      );
      const result = await new TaskService(prisma, clock()).unblock(
        SYSTEM_PRINCIPAL,
        "task-1",
        {
          to: c.to,
        },
      );
      expect(result.mergedAt).toBe(c.merged);
      expect(result.deployedAt ?? null).toBe(c.deployed);
      expect(result.releasedAt ?? null).toBe(c.released);
    }
    const prisma = makeUnblockPrismaDouble(
      makeFullTask({
        status: "blocked",
        ...withPr,
        mergedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    const kept = await new TaskService(prisma, clock()).unblock(
      SYSTEM_PRINCIPAL,
      "task-1",
      {
        to: "merged",
      },
    );
    expect(kept.mergedAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("unblock() records the TaskEvent with the real resulting status", async () => {
    const prisma = makeUnblockPrismaDouble(
      makeFullTask({ status: "blocked", ...withPr }),
      "merged",
    );
    await new TaskService(prisma, clock()).unblock(SYSTEM_PRINCIPAL, "task-1");
    const statusEvent = prisma.events.find((e) => e.field === "status");
    expect(statusEvent?.oldValue).toBe("blocked");
    expect(statusEvent?.newValue).toBe("merged");
    expect(statusEvent?.method).toBe("unblock");
  });

  it("unblock() never touches hitl", async () => {
    const prisma = makeUnblockPrismaDouble(
      makeFullTask({ status: "blocked", hitl: true }),
    );
    await new TaskService(prisma, clock()).unblock(SYSTEM_PRINCIPAL, "task-1");
    expect(prisma.executed[0]?.strings).not.toMatch(/hitl/i);
  });
  // ─── Symmetric unblock: linked-task resolution and linked-PR clear ──────

  it("unblockLinkedTasksInTx() resolves blocked tasks by repo + pr + account and unblocks each in order", async () => {
    const t1 = makeFullTask({ id: "b-1", ...withPr });
    const t2 = makeFullTask({ id: "b-2", ...withPr });
    const rows = new Map([t1, t2].map((t) => [t.id, { ...t }]));
    const findManyArgs: unknown[] = [];
    const executedIds: string[] = [];
    const tx = {
      task: {
        findMany(args: unknown) {
          findManyArgs.push(args);
          return Promise.resolve([{ id: "b-1" }, { id: "b-2" }]);
        },
        findUnique({ where }: { where: { id: string } }) {
          return Promise.resolve(rows.get(where.id) ?? null);
        },
      },
      taskEvent: { create: () => Promise.resolve() },
      pullRequest: {
        findFirst: () => Promise.resolve({ state: "open" }),
      },
      $executeRaw(_strings: TemplateStringsArray, ...values: unknown[]) {
        const id = values[values.length - 1] as string;
        executedIds.push(id);
        const row = rows.get(id);
        if (row) rows.set(id, { ...row, status: values[0] as Task["status"] });
        return Promise.resolve(1);
      },
    };
    const service = new TaskService(tx as never, clock());

    const result = await service.unblockLinkedTasksInTx(tx as never, {
      repo: "org/repo",
      prNumber: 7,
      accountId: DEFAULT_ACCOUNT_ID,
    });

    expect(findManyArgs).toEqual([
      {
        where: {
          repo: "org/repo",
          pr: 7,
          accountId: DEFAULT_ACCOUNT_ID,
          status: "blocked",
        },
        orderBy: { id: "asc" },
        select: { id: true },
      },
    ]);
    expect(executedIds).toEqual(["b-1", "b-2"]);
    expect(result.tasks.map((t) => t.status)).toEqual(["pr_open", "pr_open"]);
  });

  it("unblockLinkedTasksInTx() with no blocked linked task resolves empty and writes nothing", async () => {
    const tx = {
      task: { findMany: () => Promise.resolve([]) },
    };
    const service = new TaskService(tx as never, clock());
    const result = await service.unblockLinkedTasksInTx(tx as never, {
      repo: "org/repo",
      prNumber: 7,
      accountId: DEFAULT_ACCOUNT_ID,
    });
    expect(result.tasks).toEqual([]);
  });

  it("unblock() also asks the PR service to clear the linked PR record in the same transaction", async () => {
    const prisma = makeUnblockPrismaDouble(
      makeFullTask({
        status: "blocked",
        repo: "org/repo",
        pr: 7,
        accountId: DEFAULT_ACCOUNT_ID,
      }),
      "open",
    );
    const calls: unknown[] = [];
    let afterCommitRan = false;
    const prService = {
      stampOrigin: () => Promise.reject(new Error("unused")),
      unblockBlockedPrInTx: (tx: unknown, key: unknown) => {
        calls.push([tx === prisma, key]);
        return Promise.resolve({
          pr: {} as never,
          afterCommit: async () => {
            afterCommitRan = true;
          },
        });
      },
    };
    const service = new TaskService(
      prisma,
      clock(),
      undefined,
      prService as never,
    );

    await service.unblock(SYSTEM_PRINCIPAL, "task-1");

    expect(calls).toEqual([
      [true, { repo: "org/repo", prNumber: 7, accountId: DEFAULT_ACCOUNT_ID }],
    ]);
    expect(afterCommitRan).toBe(true);
  });

  it("unblock() of a task without a pr never touches the PR service", async () => {
    const prisma = makeUnblockPrismaDouble(
      makeFullTask({ status: "blocked", pr: null }),
    );
    let called = false;
    const prService = {
      stampOrigin: () => Promise.reject(new Error("unused")),
      unblockBlockedPrInTx: () => {
        called = true;
        return Promise.resolve(null);
      },
    };
    const service = new TaskService(
      prisma,
      clock(),
      undefined,
      prService as never,
    );
    await service.unblock(SYSTEM_PRINCIPAL, "task-1");
    expect(called).toBe(false);
  });
});

// ─── TaskService.resetSkip() clears lastSkipReason too (SRB-1.1) ──────────────

describe("TaskService.resetSkip() (SRB-1.1)", () => {
  interface ResetSkipPrismaDouble {
    session: { findMany(): Promise<never[]> };
    task: {
      findFirst(args: {
        where: { id: { equals: string } };
      }): Promise<Task | null>;
      findUnique(args: { where: { id: string } }): Promise<Task | null>;
      update(args: {
        where: { id: string };
        data: Record<string, unknown>;
      }): Promise<Task>;
    };
    taskEvent: { create(): Promise<void> };
    $transaction<T>(fn: (tx: ResetSkipPrismaDouble) => Promise<T>): Promise<T>;
  }

  function makeResetSkipPrismaDouble(initialTask: Task): PrismaClient {
    let row: Task = { ...initialTask };
    const prisma: ResetSkipPrismaDouble = {
      session: { findMany: async () => [] },
      task: {
        findUnique({ where }) {
          return Promise.resolve(where.id === row.id ? { ...row } : null);
        },
        findFirst({ where }) {
          return Promise.resolve(
            where.id.equals === row.id ? { ...row } : null,
          );
        },
        update({ where, data }) {
          if (where.id !== row.id) throw new Error("not found");
          row = { ...row, ...data } as Task;
          return Promise.resolve({ ...row });
        },
      },
      taskEvent: {
        create(): Promise<void> {
          return Promise.resolve();
        },
      },
      $transaction<T>(
        fn: (tx: ResetSkipPrismaDouble) => Promise<T>,
      ): Promise<T> {
        return fn(prisma);
      },
    };
    return prisma as unknown as PrismaClient;
  }

  function makeSeedTask(overrides: Partial<Task> = {}): Task {
    return {
      id: "task-1",
      title: "A task",
      status: "pending",
      skipCount: 2,
      lastSkippedAt: "2026-08-10T09:00:00.000Z",
      lastSkipReason: "dev-task:deferred:unmet-hidden-requirement",
      createdAt: new Date("2026-08-10T09:00:00.000Z"),
      updatedAt: new Date("2026-08-10T09:00:00.000Z"),
      ...overrides,
    } as Task;
  }

  it("resetSkip() clears skipCount, lastSkippedAt, AND lastSkipReason to null", async () => {
    const prisma = makeResetSkipPrismaDouble(makeSeedTask());
    const service = new TaskService(
      prisma,
      FixedClock(new Date("2026-08-10T12:00:00.000Z")),
    );

    const result = await service.resetSkip(SYSTEM_PRINCIPAL, "task-1");

    expect(result.skipCount).toBe(0);
    expect(result.lastSkippedAt).toBeNull();
    // SRB-1.1: resetSkip() must also clear lastSkipReason, consistent with
    // its existing skipCount/lastSkippedAt reset — otherwise a manually
    // reset task would still compare future skips against a stale reason.
    expect(result.lastSkipReason).toBeNull();
  });
});

// ─── computeSkipStreak() / recordSkip() atomic skipCount write (SRB-1.1) ───────
//
// The streak's *continue* branch must write Prisma's atomic
// `{ increment: 1 }` (SQL `"skipCount" = "skipCount" + 1`), not a literal
// computed from the `findUnique` read earlier in the same transaction. With a
// literal, two concurrent skips on the same task under Postgres's default Read
// Committed isolation both read the same prior count and the second write
// silently clobbers the first — undercounting the streak and delaying or
// missing the auto-block. The *reset* branch is a plain assignment, so the
// literal `1` is correct there. Mirrors PullRequestService.patch()'s
// consecutiveCiFailureCount handling.

describe("computeSkipStreak() skipCountUpdate (SRB-1.1)", () => {
  it("continues an existing same-reason streak with the atomic { increment: 1 }", () => {
    const streak = computeSkipStreak(
      { skipCount: 1, lastSkipReason: "reason-a" },
      "reason-a",
    );

    expect(streak.skipCountUpdate).toEqual({ increment: 1 });
    // The projected count is still returned, for the threshold + message.
    expect(streak.skipCount).toBe(2);
    expect(streak.blocked).toBe(false);
  });

  it("still uses the atomic { increment: 1 } on the threshold-crossing call", () => {
    const streak = computeSkipStreak(
      { skipCount: 2, lastSkipReason: "reason-a" },
      "reason-a",
    );

    expect(streak.skipCountUpdate).toEqual({ increment: 1 });
    expect(streak.skipCount).toBe(3);
    expect(streak.blocked).toBe(true);
  });

  it("uses a literal 1 when a different reason starts a new streak", () => {
    const streak = computeSkipStreak(
      { skipCount: 2, lastSkipReason: "reason-a" },
      "reason-b",
    );

    expect(streak.skipCountUpdate).toBe(1);
    expect(streak.skipCount).toBe(1);
    expect(streak.blocked).toBe(false);
  });

  it("uses a literal 1 for a first-ever skip (no prior reason)", () => {
    const streak = computeSkipStreak(
      { skipCount: 0, lastSkipReason: null },
      "reason-a",
    );

    expect(streak.skipCountUpdate).toBe(1);
    expect(streak.skipCount).toBe(1);
  });
});

describe("TaskService.recordSkip() atomic skipCount write (SRB-1.1)", () => {
  /**
   * A task/taskEvent-only Prisma double that records every `task.update()`
   * payload verbatim (so the test can assert on the `skipCount` operation
   * shape) while resolving `{ increment: n }` against the current row the way
   * the real client does.
   */
  function makeUpdateRecordingDouble(seed: Task): {
    prisma: PrismaClient;
    updateData: Record<string, unknown>[];
  } {
    const updateData: Record<string, unknown>[] = [];
    let row: Task = { ...seed };

    const prisma = {
      session: { findMany: async () => [] },
      task: {
        findUnique({ where }: { where: { id: string } }): Promise<Task | null> {
          return Promise.resolve(where.id === row.id ? { ...row } : null);
        },
        findFirst({
          where,
        }: {
          where: { id: { equals: string } };
        }): Promise<Task | null> {
          return Promise.resolve(
            where.id.equals === row.id ? { ...row } : null,
          );
        },
        update({ data }: { data: Record<string, unknown> }): Promise<Task> {
          updateData.push(data);
          const next: Record<string, unknown> = { ...row };
          for (const [key, value] of Object.entries(data)) {
            if (
              typeof value === "object" &&
              value !== null &&
              "increment" in value
            ) {
              const base = (next[key] as number | null) ?? 0;
              next[key] = base + (value as { increment: number }).increment;
              continue;
            }
            next[key] = value;
          }
          row = next as unknown as Task;
          return Promise.resolve({ ...row });
        },
      },
      taskEvent: {
        create(): Promise<void> {
          return Promise.resolve();
        },
      },
      $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        return fn(prisma);
      },
    };

    return { prisma: prisma as unknown as PrismaClient, updateData };
  }

  function makeSkipSeedTask(overrides: Partial<Task> = {}): Task {
    return {
      id: "task-1",
      title: "A task",
      status: "pending",
      claimedBy: null,
      skipCount: 0,
      lastSkippedAt: null,
      lastSkipReason: null,
      blockedReason: null,
      createdAt: new Date("2026-09-01T00:00:00.000Z"),
      updatedAt: new Date("2026-09-01T00:00:00.000Z"),
      ...overrides,
    } as Task;
  }

  const clock = FixedClock(new Date("2026-09-01T12:00:00.000Z"));

  it("passes the atomic { increment: 1 } to Prisma when the reason matches the current streak", async () => {
    const { prisma, updateData } = makeUpdateRecordingDouble(
      makeSkipSeedTask({
        skipCount: 1,
        lastSkipReason: "reason-a",
      } as Partial<Task>),
    );
    const service = new TaskService(prisma, clock);

    const updated = await service.recordSkip(
      SYSTEM_PRINCIPAL,
      "task-1",
      "reason-a",
    );

    expect(updateData).toHaveLength(1);
    expect(updateData[0]?.skipCount).toEqual({ increment: 1 });
    expect(updateData[0]?.lastSkipReason).toBe("reason-a");
    // The DB-resolved value is still the expected next count.
    expect(updated.skipCount).toBe(2);
    expect(updated.status).not.toBe("blocked");
  });

  it("passes the atomic { increment: 1 } even on the auto-blocking third consecutive skip", async () => {
    const { prisma, updateData } = makeUpdateRecordingDouble(
      makeSkipSeedTask({
        skipCount: 2,
        lastSkipReason: "reason-a",
      } as Partial<Task>),
    );
    const service = new TaskService(prisma, clock);

    const updated = await service.recordSkip(
      SYSTEM_PRINCIPAL,
      "task-1",
      "reason-a",
    );

    expect(updateData[0]?.skipCount).toEqual({ increment: 1 });
    expect(updateData[0]?.status).toBe("blocked");
    expect(updateData[0]?.hitl).toBeUndefined();
    expect(updateData[0]?.blockedReason).toContain("reason-a");
    expect(updated.skipCount).toBe(3);
  });

  it("stamps blockedAt when the third consecutive skip blocks the task", async () => {
    const { prisma, updateData } = makeUpdateRecordingDouble(
      makeSkipSeedTask({
        skipCount: 2,
        lastSkipReason: "reason-a",
      } as Partial<Task>),
    );
    const service = new TaskService(prisma, clock);

    const updated = await service.recordSkip(
      SYSTEM_PRINCIPAL,
      "task-1",
      "reason-a",
    );

    expect(updateData[0]?.blockedAt).toBe("2026-09-01T12:00:00.000Z");
    expect(updated.blockedAt as unknown).toBe("2026-09-01T12:00:00.000Z");
  });

  it("keeps the blockedAt of a task that is already blocked", async () => {
    const { prisma, updateData } = makeUpdateRecordingDouble(
      makeSkipSeedTask({
        status: "blocked",
        skipCount: 3,
        lastSkipReason: "reason-a",
        blockedAt: "2026-08-30T00:00:00.000Z",
      } as unknown as Partial<Task>),
    );
    const service = new TaskService(prisma, clock);

    const updated = await service.recordSkip(
      SYSTEM_PRINCIPAL,
      "task-1",
      "reason-a",
    );

    expect(updateData[0]?.blockedAt).toBeUndefined();
    expect(updated.blockedAt as unknown).toBe("2026-08-30T00:00:00.000Z");
  });

  it("passes a literal 1 when a different reason resets the streak", async () => {
    const { prisma, updateData } = makeUpdateRecordingDouble(
      makeSkipSeedTask({
        skipCount: 2,
        lastSkipReason: "reason-a",
      } as Partial<Task>),
    );
    const service = new TaskService(prisma, clock);

    const updated = await service.recordSkip(
      SYSTEM_PRINCIPAL,
      "task-1",
      "reason-b",
    );

    expect(updateData[0]?.skipCount).toBe(1);
    expect(updateData[0]?.lastSkipReason).toBe("reason-b");
    expect(updated.skipCount).toBe(1);
    expect(updated.status).not.toBe("blocked");
  });

  it("passes a literal 1 for a first-ever skip (lastSkipReason null)", async () => {
    const { prisma, updateData } = makeUpdateRecordingDouble(
      makeSkipSeedTask(),
    );
    const service = new TaskService(prisma, clock);

    const updated = await service.recordSkip(
      SYSTEM_PRINCIPAL,
      "task-1",
      "reason-a",
    );

    expect(updateData[0]?.skipCount).toBe(1);
    expect(updated.skipCount).toBe(1);
  });
});

// ─── TaskService.update() — blockedAt stamp on entering blocked ───────────────

describe("TaskService.update() blockedAt stamp", () => {
  const clock = FixedClock(new Date("2026-09-01T12:00:00.000Z"));

  function makeDouble(existing: Record<string, unknown>) {
    const updateData: Record<string, unknown>[] = [];
    const prisma = {
      session: { findMany: async () => [] },
      task: {
        findUnique: async () => existing,
        findFirst: async () => existing,
        update: async ({ data }: { data: Record<string, unknown> }) => {
          updateData.push(data);
          return { ...existing, ...data };
        },
      },
      taskEvent: { create: async () => ({}) },
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
    };
    return { prisma: prisma as unknown as PrismaClient, updateData };
  }

  it("stamps blockedAt when a PATCH moves the task into blocked", async () => {
    const { prisma, updateData } = makeDouble({
      id: "t1",
      status: "in_progress",
      repo: "org/repo",
      pr: null,
      blockedAt: null,
    });
    const service = new TaskService(prisma, clock);

    await service.update(SYSTEM_PRINCIPAL, "t1", {
      status: "blocked",
      blockedReason: "non-retryable",
    } as never);

    expect(updateData[0]?.blockedAt).toBe("2026-09-01T12:00:00.000Z");
  });

  it("replaces a stale blockedAt left by an earlier block", async () => {
    const { prisma, updateData } = makeDouble({
      id: "t1",
      status: "pending",
      repo: "org/repo",
      pr: null,
      blockedAt: "2026-07-01T00:00:00.000Z",
    });
    const service = new TaskService(prisma, clock);

    await service.update(SYSTEM_PRINCIPAL, "t1", {
      status: "blocked",
    } as never);

    expect(updateData[0]?.blockedAt).toBe("2026-09-01T12:00:00.000Z");
  });

  it("keeps a caller-supplied blockedAt", async () => {
    const { prisma, updateData } = makeDouble({
      id: "t1",
      status: "pending",
      repo: "org/repo",
      pr: null,
      blockedAt: null,
    });
    const service = new TaskService(prisma, clock);

    await service.update(SYSTEM_PRINCIPAL, "t1", {
      status: "blocked",
      blockedAt: "2026-08-15T00:00:00.000Z",
    } as never);

    expect(updateData[0]?.blockedAt).toBe("2026-08-15T00:00:00.000Z");
  });

  it("leaves blockedAt alone on a task that is already blocked", async () => {
    const { prisma, updateData } = makeDouble({
      id: "t1",
      status: "blocked",
      repo: "org/repo",
      pr: null,
      blockedAt: "2026-08-30T00:00:00.000Z",
    });
    const service = new TaskService(prisma, clock);

    await service.update(SYSTEM_PRINCIPAL, "t1", {
      status: "blocked",
      blockedReason: "new reason",
    } as never);

    expect(updateData[0]?.blockedAt).toBeUndefined();
  });

  it("does not stamp blockedAt for a PATCH that does not block", async () => {
    const { prisma, updateData } = makeDouble({
      id: "t1",
      status: "in_progress",
      repo: "org/repo",
      pr: null,
      blockedAt: null,
    });
    const service = new TaskService(prisma, clock);

    await service.update(SYSTEM_PRINCIPAL, "t1", { title: "x" } as never);

    expect(updateData[0]?.blockedAt).toBeUndefined();
  });
});

// ─── TaskService.update() — pr_open origin stamp + validation guard (POM-1.1) ──

describe("TaskService.update() pr_open origin stamp + validation guard (POM-1.1)", () => {
  interface StampCall {
    repo: string;
    prNumber: number;
    data: StampOriginInput;
    client: unknown;
  }

  /** Records every stampOrigin() call; returns a canned PullRequest-ish echo. */
  function makeStamperDouble(): {
    stamper: PrOriginStamper;
    calls: StampCall[];
  } {
    const calls: StampCall[] = [];
    const stamper: PrOriginStamper = {
      async stampOrigin(repo, prNumber, data, client) {
        calls.push({ repo, prNumber, data, client });
        return {
          id: "pr-x",
          repo,
          prNumber,
          origin: data.origin ?? null,
        } as never;
      },
    };
    return { stamper, calls };
  }

  /**
   * A task/taskEvent-only Prisma double whose findUnique() always returns the
   * same seeded `existing` row (or null) — mirrors makeWriteRecordingDouble
   * above, extended to support a non-null findUnique() result so
   * update()'s pre-write `existing` read sees seeded status/pr/repo values.
   */
  function makeSeededPrismaDouble(existing: Record<string, unknown> | null) {
    const updateData: Record<string, unknown>[] = [];
    const prisma = {
      session: { findMany: async () => [] },
      task: {
        findUnique: async () => existing,
        findFirst: async () => existing ?? { id: "t1" },
        update: async ({ data }: { data: Record<string, unknown> }) => {
          updateData.push(data);
          return { id: "t1", ...(existing ?? {}), ...data };
        },
      },
      taskEvent: { create: async () => ({}) },
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
    };
    return { prisma: prisma as unknown as PrismaClient, updateData };
  }

  it("throws BadRequestError when this PATCH sets status:'pr_open' and pr:null, with no pr already on the row", async () => {
    const { prisma } = makeSeededPrismaDouble({
      id: "t1",
      status: "in_progress",
      pr: null,
      repo: "org/repo",
    });
    const { stamper, calls } = makeStamperDouble();
    const service = new TaskService(prisma, undefined, undefined, stamper);

    await expect(
      service.update(SYSTEM_PRINCIPAL, "t1", {
        status: "pr_open",
        pr: null,
      } as never),
    ).rejects.toThrow(BadRequestError);
    expect(calls).toHaveLength(0);
  });

  it("throws BadRequestError when the resulting state (existing row) is already status='pr_open' with pr=null, even though this PATCH doesn't touch status or pr", async () => {
    // Closes the invariant "forever, not just by convention" — a legacy row
    // that somehow already violates it must not be silently perpetuated by
    // an unrelated PATCH.
    const { prisma } = makeSeededPrismaDouble({
      id: "t1",
      status: "pr_open",
      pr: null,
      repo: "org/repo",
    });
    const { stamper, calls } = makeStamperDouble();
    const service = new TaskService(prisma, undefined, undefined, stamper);

    await expect(
      service.update(SYSTEM_PRINCIPAL, "t1", { note: "unrelated" } as never),
    ).rejects.toThrow(BadRequestError);
    expect(calls).toHaveLength(0);
  });

  it("succeeds and calls stampOrigin(origin:'shipwright') when status:'pr_open' and a new pr are both supplied (dev-task.md's initial PATCH)", async () => {
    const { prisma, updateData } = makeSeededPrismaDouble({
      id: "t1",
      status: "in_progress",
      pr: null,
      repo: "org/repo",
    });
    const { stamper, calls } = makeStamperDouble();
    const service = new TaskService(prisma, undefined, undefined, stamper);

    const result = await service.update(SYSTEM_PRINCIPAL, "t1", {
      status: "pr_open",
      pr: 42,
    } as never);

    expect(result).toBeDefined();
    expect(updateData).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      repo: "org/repo",
      prNumber: 42,
      data: { origin: "shipwright", taskId: "t1" },
    });
  });

  it("succeeds and calls stampOrigin when status:'pr_open' is re-affirmed alone, with pr already on the row (unblock.md's re-affirm-only path)", async () => {
    const { prisma } = makeSeededPrismaDouble({
      id: "t1",
      status: "pr_open",
      pr: 99,
      repo: "org/repo",
    });
    const { stamper, calls } = makeStamperDouble();
    const service = new TaskService(prisma, undefined, undefined, stamper);

    await service.update(SYSTEM_PRINCIPAL, "t1", {
      status: "pr_open",
    } as never);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      repo: "org/repo",
      prNumber: 99,
      data: { origin: "shipwright", taskId: "t1" },
    });
  });

  it("does not call stampOrigin for a PATCH that doesn't set status:'pr_open', even when the row is already pr_open", async () => {
    const { prisma } = makeSeededPrismaDouble({
      id: "t1",
      status: "pr_open",
      pr: 5,
      repo: "org/repo",
    });
    const { stamper, calls } = makeStamperDouble();
    const service = new TaskService(prisma, undefined, undefined, stamper);

    await service.update(SYSTEM_PRINCIPAL, "t1", {
      note: "just a note",
    } as never);

    expect(calls).toHaveLength(0);
  });

  it("does not call stampOrigin when the resulting repo is null (no key to upsert against)", async () => {
    const { prisma } = makeSeededPrismaDouble({
      id: "t1",
      status: "in_progress",
      pr: null,
      repo: null,
    });
    const { stamper, calls } = makeStamperDouble();
    const service = new TaskService(prisma, undefined, undefined, stamper);

    const result = await service.update(SYSTEM_PRINCIPAL, "t1", {
      status: "pr_open",
      pr: 10,
    } as never);

    expect(result).toBeDefined();
    expect(calls).toHaveLength(0);
  });

  it("passes the same-transaction tx client through to stampOrigin's fourth argument", async () => {
    const { prisma } = makeSeededPrismaDouble({
      id: "t1",
      status: "in_progress",
      pr: null,
      repo: "org/repo",
    });
    const { stamper, calls } = makeStamperDouble();
    const service = new TaskService(prisma, undefined, undefined, stamper);

    await service.update(SYSTEM_PRINCIPAL, "t1", {
      status: "pr_open",
      pr: 1,
    } as never);

    // $transaction's callback-form double invokes fn(prisma) — the `tx`
    // handed to stampOrigin is that same object, proving the call happens
    // inside update()'s own transaction rather than as a separate call.
    expect(calls[0]?.client).toBe(prisma as never);
  });
});

// ─── TaskService.list() page/total concurrency ─────────────────────────────

describe("TaskService.list() page and count queries", () => {
  function row(id: string) {
    return {
      id,
      accountId: "acct",
      status: "pending",
      hitl: false,
      session: null,
      dependencies: [],
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    };
  }

  function makeDouble() {
    const calls: string[] = [];
    let releasePage: () => void = () => {};
    const pageGate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    const prisma = {
      session: { findMany: async () => [] },
      task: {
        findMany: async () => {
          calls.push("findMany");
          await pageGate;
          return [row("a")];
        },
        count: async () => {
          calls.push("count");
          return 7;
        },
      },
      $transaction: () => {
        throw new Error("list() must not open a transaction");
      },
    };
    return {
      prisma: prisma as unknown as PrismaClient,
      calls,
      releasePage: () => releasePage(),
    };
  }

  it("starts count while the page query is still pending, with no $transaction", async () => {
    const { prisma, calls, releasePage } = makeDouble();
    const pending = new TaskService(prisma).list(TEST_PRINCIPAL, {});
    // Observe the rejection early so a failure reports through `await` below.
    pending.catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));

    expect(calls).toEqual(["findMany", "count"]);
    releasePage();
    const result = await pending;
    expect(result.total).toBe(7);
    expect(result.limit).toBe(50);
    expect(result.nextCursor).toBeNull();
    expect(result.tasks.map((t) => t.id)).toEqual(["a"]);
  });
});
