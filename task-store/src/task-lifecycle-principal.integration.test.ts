/**
 * task-store/src/task-lifecycle-principal.integration.test.ts
 *
 * Integration tests for the Principal-aware TaskService lifecycle methods
 * (recordSkip, resetSkip, unblock, recordGate, recordClosingMessage,
 * getEvents) against a real Postgres DB. Each method resolves the task
 * through loadAccessible(principal, id), so for every method this file checks:
 *   (a) NotFoundError for a missing id,
 *   (b) NotFoundError for a task in another account (account-scoped principal),
 *   (c) ForbiddenError when an agent principal does not own the task,
 *   (d) success with SYSTEM_PRINCIPAL (recordSkip, plus a smoke of the rest).
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { ForbiddenError, NotFoundError } from "./errors.ts";
import type { GateOutcomeInput } from "./gate.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createPrismaClient(TEST_DB as string);
}

const ACCT_A = "acct-lifecycle-a";
const ACCT_B = "acct-lifecycle-b";
const OWNED_REPO = "org/owned";
const OTHER_REPO = "org/other";
const MISSING_ID = "00000000-0000-0000-0000-000000000000";

/** Account-scoped agent principal whose repo scope covers the task's repo. */
const sameAccountRepoPrincipal: Principal = {
  agentId: "agent-in-scope",
  repos: [OWNED_REPO],
  accountId: ACCT_A,
};
/** Same account, but the agent neither owns the task nor has its repo in scope. */
const forbiddenPrincipal: Principal = {
  agentId: "agent-stranger",
  repos: [OTHER_REPO],
  accountId: ACCT_A,
};
/** Repo scope matches, but the account does not. */
const otherAccountPrincipal: Principal = {
  agentId: "agent-in-scope",
  repos: [OWNED_REPO],
  accountId: ACCT_B,
};

const GATE_INPUT: GateOutcomeInput = {
  phase: "review",
  outcome: "pass",
  missing: [],
  mode: "report",
};
const CLOSING_INPUT = { runId: "run-1", message: "done" };

type Call = {
  name: string;
  run: (
    service: TaskService,
    principal: Principal,
    id: string,
  ) => Promise<unknown>;
};

const CALLS: Call[] = [
  { name: "recordSkip", run: (s, p, id) => s.recordSkip(p, id, "why") },
  { name: "resetSkip", run: (s, p, id) => s.resetSkip(p, id) },
  { name: "unblock", run: (s, p, id) => s.unblock(p, id) },
  {
    name: "recordGate",
    run: (s, p, id) => s.recordGate(p, id, GATE_INPUT, "tester"),
  },
  {
    name: "recordClosingMessage",
    run: (s, p, id) => s.recordClosingMessage(p, id, CLOSING_INPUT, "tester"),
  },
  { name: "getEvents", run: (s, p, id) => s.getEvents(p, id) },
];

describeOrSkip(
  "TaskService lifecycle methods take a Principal (integration)",
  () => {
    let prisma: PrismaClient;
    let service: TaskService;
    let taskId: string;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new TaskService(prisma);
      // TaskEvent's FK is ON DELETE RESTRICT — clear events before tasks.
      await prisma.taskEvent.deleteMany();
      await prisma.task.deleteMany();
      const task = await prisma.task.create({
        data: {
          accountId: ACCT_A,
          title: "Lifecycle principal",
          status: "pending",
          repo: OWNED_REPO,
        },
      });
      taskId = task.id;
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    for (const call of CALLS) {
      describe(call.name, () => {
        it("rejects a missing id with NotFoundError", async () => {
          await expect(
            call.run(service, sameAccountRepoPrincipal, MISSING_ID),
          ).rejects.toBeInstanceOf(NotFoundError);
        });

        it("rejects a task in another account with NotFoundError", async () => {
          await expect(
            call.run(service, otherAccountPrincipal, taskId),
          ).rejects.toBeInstanceOf(NotFoundError);
        });

        it("rejects an agent that does not own the task with ForbiddenError", async () => {
          await expect(
            call.run(service, forbiddenPrincipal, taskId),
          ).rejects.toBeInstanceOf(ForbiddenError);
        });

        it("leaves the task untouched when access is denied", async () => {
          await call.run(service, forbiddenPrincipal, taskId).catch(() => {});
          await call
            .run(service, otherAccountPrincipal, taskId)
            .catch(() => {});
          const row = await prisma.task.findUniqueOrThrow({
            where: { id: taskId },
          });
          expect(row.skipCount).toBe(0);
          expect(row.status).toBe("pending");
          expect(await prisma.taskEvent.count({ where: { taskId } })).toBe(0);
        });
      });
    }

    describe("success paths", () => {
      it("recordSkip succeeds for SYSTEM_PRINCIPAL", async () => {
        const updated = await service.recordSkip(SYSTEM_PRINCIPAL, taskId);
        expect(updated.id).toBe(taskId);
        expect(updated.skipCount).toBe(1);
      });

      it("recordSkip succeeds for an in-scope agent principal", async () => {
        const updated = await service.recordSkip(
          sameAccountRepoPrincipal,
          taskId,
        );
        expect(updated.skipCount).toBe(1);
      });

      it("recordSkip succeeds for SYSTEM_PRINCIPAL on a non-default account's task", async () => {
        const other = await prisma.task.create({
          data: {
            accountId: ACCT_B,
            title: "Other account",
            status: "pending",
          },
        });
        const updated = await service.recordSkip(SYSTEM_PRINCIPAL, other.id);
        expect(updated.skipCount).toBe(1);
        expect(DEFAULT_ACCOUNT_ID).not.toBe(ACCT_B);
      });

      it("resetSkip succeeds for SYSTEM_PRINCIPAL", async () => {
        await service.recordSkip(SYSTEM_PRINCIPAL, taskId);
        const reset = await service.resetSkip(SYSTEM_PRINCIPAL, taskId);
        expect(reset.skipCount).toBe(0);
      });

      it("recordGate succeeds for SYSTEM_PRINCIPAL", async () => {
        const task = await service.recordGate(
          SYSTEM_PRINCIPAL,
          taskId,
          GATE_INPUT,
          "tester",
        );
        expect(task.id).toBe(taskId);
      });

      it("recordClosingMessage succeeds for SYSTEM_PRINCIPAL", async () => {
        const task = await service.recordClosingMessage(
          SYSTEM_PRINCIPAL,
          taskId,
          CLOSING_INPUT,
          "tester",
        );
        expect(task.id).toBe(taskId);
      });

      it("getEvents succeeds for SYSTEM_PRINCIPAL and sees the recorded skip", async () => {
        await service.recordSkip(SYSTEM_PRINCIPAL, taskId);
        const { events } = await service.getEvents(SYSTEM_PRINCIPAL, taskId);
        expect(events.length).toBeGreaterThan(0);
      });
    });
  },
);
