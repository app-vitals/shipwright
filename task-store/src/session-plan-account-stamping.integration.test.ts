/**
 * task-store/src/session-plan-account-stamping.integration.test.ts
 *
 * SessionPlanService.plan() owns account resolution and stamping (the route
 * only parses `?accountId=`): single-account, repos spanning accounts (422),
 * the admin override and a scoped principal's own account.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import type { AccountLookup } from "./account-lookup.ts";
import { AccountChoiceRequiredError } from "./errors.ts";
import type { Prisma } from "./index.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { SessionPlanService } from "./session-plan-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ACCT_A = "acct-plan-a";
const ACCT_B = "acct-plan-b";
const ACCOUNT_BY_REPO: Record<string, string> = {
  "org/a": ACCT_A,
  "org/a2": ACCT_A,
  "org/b": ACCT_B,
};

const lookup: AccountLookup = async (repos) => ({
  repos: repos.map((repo) => ({
    repo,
    accountIds: ACCOUNT_BY_REPO[repo] ? [ACCOUNT_BY_REPO[repo]] : [],
  })),
  singleAccount: false,
  singleAccountId: null,
});

const agent: Principal = {
  agentId: "agent-plan",
  repos: ["org/a"],
  accountId: ACCT_A,
};

const input = (session: string, ...repos: string[]) => ({
  session,
  holder: "h",
  plan: { repo: repos[0] as string, path: `planning/${session}/PLAN.md` },
  tasks: repos.map((repo, i) => ({
    id: `${session}-${i}`,
    title: "T",
    status: "pending",
    repo,
  })) as unknown as Prisma.TaskCreateInput[],
  specs: [],
});

describeOrSkip("SessionPlanService account stamping", () => {
  let prisma: PrismaClient;
  let service: SessionPlanService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    // Delegates to a stub so only the plan service's own stamping is tested.
    const taskService = {
      bulk: async (
        _p: Principal,
        tasks: Prisma.TaskCreateInput[],
        tx: Prisma.TransactionClient,
      ) => {
        await tx.task.createMany({ data: tasks as never });
        return { inserted: tasks.length, updated: 0, skipped: [] };
      },
    };
    const documentService = {
      register: async (
        d: { session: string; repo: string; path: string },
        accountId: string,
        _p: Principal,
        tx: Prisma.TransactionClient,
      ) =>
        tx.planDocument.create({
          data: {
            accountId,
            session: d.session,
            kind: "plan",
            number: 1,
            repo: d.repo,
            path: d.path,
            repos: [],
          },
        }),
    };
    service = new SessionPlanService(
      prisma,
      taskService as never,
      documentService as never,
    );
    await prisma.task.deleteMany({ where: { id: { startsWith: "plan-st" } } });
    await prisma.planDocument.deleteMany({
      where: { session: { startsWith: "plan-st" } },
    });
    await prisma.session.deleteMany({
      where: { slug: { startsWith: "plan-st" } },
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("single-account: resolves the one account from the lookup and stamps every task", async () => {
    await service.plan(
      input("plan-st-1", "org/a", "org/a2"),
      SYSTEM_PRINCIPAL,
      { accountLookup: lookup },
    );
    const rows = await prisma.task.findMany({
      where: { session: "plan-st-1" },
    });
    expect(rows.map((r) => r.accountId)).toEqual([ACCT_A, ACCT_A]);
    expect(
      (await prisma.session.findFirst({ where: { slug: "plan-st-1" } }))
        ?.accountId,
    ).toBe(ACCT_A);
  });

  it("422s when the repos span accounts, writing nothing", async () => {
    await expect(
      service.plan(input("plan-st-2", "org/a", "org/b"), SYSTEM_PRINCIPAL, {
        accountLookup: lookup,
      }),
    ).rejects.toBeInstanceOf(AccountChoiceRequiredError);
    expect(await prisma.session.count({ where: { slug: "plan-st-2" } })).toBe(
      0,
    );
  });

  it("422s with no lookup and no override", async () => {
    await expect(
      service.plan(input("plan-st-3", "org/a"), SYSTEM_PRINCIPAL),
    ).rejects.toBeInstanceOf(AccountChoiceRequiredError);
  });

  it("an admin override wins over repos spanning accounts", async () => {
    await service.plan(input("plan-st-4", "org/a", "org/b"), SYSTEM_PRINCIPAL, {
      accountId: ACCT_B,
      accountLookup: lookup,
    });
    const rows = await prisma.task.findMany({
      where: { session: "plan-st-4" },
    });
    expect(rows.map((r) => r.accountId)).toEqual([ACCT_B, ACCT_B]);
  });

  it("a scoped principal's own account wins over an override", async () => {
    await service.plan(input("plan-st-5", "org/a"), agent, {
      accountId: ACCT_B,
    });
    const row = await prisma.task.findFirst({
      where: { session: "plan-st-5" },
    });
    expect(row?.accountId).toBe(ACCT_A);
  });
});
