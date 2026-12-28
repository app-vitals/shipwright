/**
 * task-store/src/task-service.create-scope.integration.test.ts
 *
 * TaskService.create / bulk / markMergedByPr own the write authorization the
 * POST /tasks, POST /tasks/bulk and PATCH /tasks/by-pr routes used to hold:
 * repo scope, the no-access-account refusal and account stamping.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { principalFromAuth } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { BadRequestError, ForbiddenError } from "./errors.ts";
import type { Prisma } from "./index.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL, testPrincipal } from "./test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const IN_SCOPE = "org/in-scope";
const OUT_OF_SCOPE = "org/out-of-scope";

const agent = principalFromAuth({
  agentId: "agent-1",
  repos: [IN_SCOPE],
  accountId: "acct-agent",
});
const noAccessAgent = principalFromAuth({
  agentId: "agent-2",
  repos: [IN_SCOPE],
  accountId: "",
});

function input(
  id: string,
  repo: string | null = IN_SCOPE,
): Prisma.TaskCreateInput {
  return {
    id,
    accountId: DEFAULT_ACCOUNT_ID,
    title: id,
    status: "pending" as const,
    repo,
  };
}

describeOrSkip("TaskService write scope (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new TaskService(prisma);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  describe("create", () => {
    it("rejects an out-of-scope repo with 400 and writes nothing", async () => {
      await expect(
        service.create(agent, input("c-out", OUT_OF_SCOPE)),
      ).rejects.toBeInstanceOf(BadRequestError);
      expect(await prisma.task.count()).toBe(0);
    });

    it("accepts an in-scope repo and a null repo", async () => {
      await service.create(agent, input("c-in"));
      await service.create(agent, input("c-null", null));
      expect(await prisma.task.count()).toBe(2);
    });

    it("an agent with no repo scope cannot create a repo task", async () => {
      const none = principalFromAuth({
        agentId: "agent-3",
        repos: null,
        accountId: "acct-agent",
      });
      await expect(
        service.create(none, input("c-none")),
      ).rejects.toBeInstanceOf(BadRequestError);
    });

    it("refuses a no-access account with 403 and writes nothing", async () => {
      await expect(
        service.create(noAccessAgent, input("c-noacc")),
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(await prisma.task.count()).toBe(0);
    });

    it("stamps the agent's own account over a body-supplied accountId", async () => {
      const created = await service.create(agent, {
        ...input("c-stamp"),
        accountId: "acct-victim",
      });
      expect(created.accountId).toBe("acct-agent");
      expect(
        (await prisma.task.findUnique({ where: { id: "c-stamp" } }))?.accountId,
      ).toBe("acct-agent");
    });

    it("an unrestricted principal keeps the account the caller resolved; ?accountId= narrowing wins", async () => {
      const resolved = await service.create(
        TEST_PRINCIPAL,
        {
          ...input("c-admin"),
        },
        { accountOverride: "acct-resolved" },
      );
      expect(resolved.accountId).toBe("acct-resolved");
      const narrowed = await service.create(
        testPrincipal({ accountId: "acct-narrow" }),
        { ...input("c-narrow"), accountId: "acct-other" },
      );
      expect(narrowed.accountId).toBe("acct-narrow");
    });
  });

  describe("bulk", () => {
    it("rejects the whole batch when one repo is out of scope", async () => {
      await expect(
        service.bulk(agent, [
          input("b-in"),
          input("b-out", OUT_OF_SCOPE),
        ] as never),
      ).rejects.toBeInstanceOf(BadRequestError);
      expect(await prisma.task.count()).toBe(0);
    });

    it("refuses a no-access account", async () => {
      await expect(
        service.bulk(noAccessAgent, [input("b-noacc")] as never),
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(await prisma.task.count()).toBe(0);
    });

    it("stamps the agent's account on every row, overriding the body", async () => {
      const result = await service.bulk(agent, [
        { ...input("b-1"), accountId: "acct-victim" },
        { ...input("b-2"), accountId: "acct-victim" },
      ] as never);
      expect(result.inserted).toBe(2);
      const rows = await prisma.task.findMany();
      expect(rows.map((r) => r.accountId)).toEqual([
        "acct-agent",
        "acct-agent",
      ]);
    });
  });

  describe("markMergedByPr", () => {
    const params = {
      repo: IN_SCOPE,
      prNumbers: [7],
      status: "deployed" as const,
    };

    async function seedMerged(accountId: string) {
      await prisma.task.create({
        data: {
          id: `m-${accountId}`,
          accountId,
          title: "merged",
          status: "merged",
          repo: IN_SCOPE,
          pr: 7,
        },
      });
    }

    it("rejects an out-of-scope repo with 403", async () => {
      await expect(
        service.markMergedByPr(agent, { ...params, repo: OUT_OF_SCOPE }),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });

    it("refuses a no-access account with 403", async () => {
      await expect(
        service.markMergedByPr(noAccessAgent, params),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });

    it("only touches the principal's own account", async () => {
      await seedMerged("acct-agent");
      await seedMerged("acct-other");
      const result = await service.markMergedByPr(agent, params);
      expect(result.updated).toEqual(["m-acct-agent"]);
      const other = await prisma.task.findUnique({
        where: { id: "m-acct-other" },
      });
      expect(other?.status).toBe("merged");
    });
  });
});
