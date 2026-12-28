/**
 * task-store/src/edited-after-planning-service.integration.test.ts
 *
 * Real-database tests for the edited-after-planning count (metrics-quality-tab
 * 4.1): distinct tasks, description/model only, window on the edit time, and
 * account and repo scoping with two accounts. Requires
 * DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EditedAfterPlanningService } from "./edited-after-planning-service.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const A = "acct-eap-a";
const B = "acct-eap-b";
const ALL = { agentId: null, accountId: null, repos: null } as const;
const OF_A = { agentId: null, accountId: A, repos: null } as const;
const OF_B = { agentId: null, accountId: B, repos: null } as const;

describeOrSkip("EditedAfterPlanningService (integration)", () => {
  let prisma: PrismaClient;
  let svc: EditedAfterPlanningService;

  async function clean() {
    const where = { task: { accountId: { in: [A, B] } } };
    await prisma.taskEvent.deleteMany({ where });
    await prisma.task.deleteMany({ where: { accountId: { in: [A, B] } } });
  }

  async function task(
    accountId: string,
    edits: { field: string; at: string }[],
    repo = "org/one",
    planDocumentId: string | null = null,
  ) {
    const t = await prisma.task.create({
      data: { accountId, title: "t", status: "pending", repo, planDocumentId },
    });
    for (const e of edits) {
      await prisma.taskEvent.create({
        data: {
          taskId: t.id,
          field: e.field,
          oldValue: "old",
          newValue: "new",
          method: "update",
          at: e.at,
        },
      });
    }
    return t;
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    svc = new EditedAfterPlanningService(prisma);
    await clean();
  });
  afterEach(async () => {
    await clean();
    await prisma.$disconnect();
  });

  it("counts a task once however many description or model edits it has", async () => {
    await task(A, [
      { field: "description", at: "2026-12-02T00:00:00.000Z" },
      { field: "description", at: "2026-12-03T00:00:00.000Z" },
      { field: "model", at: "2026-12-04T00:00:00.000Z" },
    ]);
    await task(A, [{ field: "model", at: "2026-12-02T00:00:00.000Z" }]);
    expect(await svc.summary({}, OF_A)).toEqual({ editedAfterPlanning: 2 });
  });

  it("ignores other fields and tasks with no events", async () => {
    await task(A, [
      { field: "status", at: "2026-12-02T00:00:00.000Z" },
      { field: "title", at: "2026-12-02T00:00:00.000Z" },
    ]);
    await task(A, []);
    expect(await svc.summary({}, OF_A)).toEqual({ editedAfterPlanning: 0 });
  });

  it("never counts another account's tasks", async () => {
    await task(A, [{ field: "description", at: "2026-12-02T00:00:00.000Z" }]);
    await task(B, [{ field: "description", at: "2026-12-02T00:00:00.000Z" }]);
    await task(B, [{ field: "model", at: "2026-12-02T00:00:00.000Z" }]);
    expect(await svc.summary({}, OF_A)).toEqual({ editedAfterPlanning: 1 });
    expect(await svc.summary({}, OF_B)).toEqual({ editedAfterPlanning: 2 });
    expect(await svc.summary({}, ALL)).toEqual({ editedAfterPlanning: 3 });
  });

  it("windows on the edit time, inclusive on both ends", async () => {
    await task(A, [{ field: "description", at: "2026-12-01T00:00:00.000Z" }]);
    await task(A, [{ field: "model", at: "2026-12-05T12:00:00.000Z" }]);
    await task(A, [{ field: "model", at: "2026-12-08T00:00:00.000Z" }]);
    const from = new Date("2026-12-01T00:00:00.000Z");
    const to = new Date("2026-12-08T00:00:00.000Z");
    expect(await svc.summary({ from, to }, OF_A)).toEqual({
      editedAfterPlanning: 3,
    });
    expect(
      await svc.summary({ from: new Date("2026-12-02T00:00:00Z") }, OF_A),
    ).toEqual({ editedAfterPlanning: 2 });
    expect(
      await svc.summary({ to: new Date("2026-12-07T00:00:00Z") }, OF_A),
    ).toEqual({ editedAfterPlanning: 2 });
  });

  it("counts a task whose edits straddle the window once, by the edit in it", async () => {
    await task(A, [
      { field: "description", at: "2026-11-01T00:00:00.000Z" },
      { field: "description", at: "2026-12-03T00:00:00.000Z" },
    ]);
    expect(
      await svc.summary(
        {
          from: new Date("2026-12-01T00:00:00Z"),
          to: new Date("2026-12-08T00:00:00Z"),
        },
        OF_A,
      ),
    ).toEqual({ editedAfterPlanning: 1 });
  });

  it("filters by repo and honours an agent's repo scope", async () => {
    const e = [{ field: "model", at: "2026-12-02T00:00:00.000Z" }];
    await task(A, e, "org/one");
    await task(A, e, "org/two");
    expect(await svc.summary({ repo: "org/two" }, OF_A)).toEqual({
      editedAfterPlanning: 1,
    });
    const scoped = { agentId: "test-agent", accountId: A, repos: ["org/one"] };
    expect(await svc.summary({}, scoped)).toEqual({ editedAfterPlanning: 1 });
    expect(await svc.summary({ repo: "org/two" }, scoped)).toEqual({
      editedAfterPlanning: 0,
    });
    expect(
      await svc.summary({}, { agentId: "test-agent", accountId: A, repos: [] }),
    ).toEqual({
      editedAfterPlanning: 0,
    });
  });

  it("counts only the tasks stamped with one plan document", async () => {
    const e = [{ field: "description", at: "2026-12-02T00:00:00.000Z" }];
    await task(A, e, "org/one", "plan-x");
    await task(A, e, "org/one", "plan-x");
    await task(A, e, "org/one", "plan-y");
    await task(A, e, "org/one", null);
    expect(await svc.summary({ planDocumentId: "plan-x" }, OF_A)).toEqual({
      editedAfterPlanning: 2,
    });
    expect(await svc.summary({ planDocumentId: "plan-y" }, OF_A)).toEqual({
      editedAfterPlanning: 1,
    });
    expect(await svc.summary({}, OF_A)).toEqual({ editedAfterPlanning: 4 });
  });

  it("never counts another account's tasks for a plan document", async () => {
    const e = [{ field: "model", at: "2026-12-02T00:00:00.000Z" }];
    await task(A, e, "org/one", "plan-shared");
    await task(B, e, "org/one", "plan-shared");
    expect(await svc.summary({ planDocumentId: "plan-shared" }, OF_A)).toEqual({
      editedAfterPlanning: 1,
    });
    expect(await svc.summary({ planDocumentId: "plan-shared" }, ALL)).toEqual({
      editedAfterPlanning: 2,
    });
  });
});
