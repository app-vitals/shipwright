/**
 * task-store/src/task-create-account-stamping.integration.test.ts
 *
 * TaskService.create()/bulk() own account resolution and stamping (routes only
 * parse the `?accountId=` override). Covers agent stamping over a client
 * value, the admin override, lookup resolution and the ambiguous-account 422,
 * against a real Postgres DB.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import type { AccountLookup } from "./account-lookup.ts";
import { AccountChoiceRequiredError, ConflictError } from "./errors.ts";
import type { Prisma } from "./index.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TASK_ID_UNAVAILABLE, TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ACCT_A = "acct-stamp-a";
const ACCT_B = "acct-stamp-b";

const agent: Principal = {
  agentId: "agent-stamp",
  repos: ["org/a"],
  accountId: ACCT_A,
};

const lookup: AccountLookup = async (repos) => ({
  repos: repos.map((repo) => ({
    repo,
    accountIds: repo === "org/b" ? [ACCT_B] : repo === "org/a" ? [ACCT_A] : [],
  })),
  singleAccount: false,
  singleAccountId: null,
});

const base = (id: string, repo: string) =>
  ({
    id,
    title: "T",
    status: "pending",
    repo,
  }) as unknown as Prisma.TaskCreateInput;

describeOrSkip("TaskService create/bulk account stamping", () => {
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

  it("stamps an agent's own account over a client-supplied one", async () => {
    const t = await service.create(agent, {
      ...base("stamp-1", "org/a"),
      accountId: ACCT_B,
    });
    expect(t.accountId).toBe(ACCT_A);
    const rows = await service.bulk(agent, [
      { ...base("stamp-2", "org/a"), accountId: ACCT_B },
    ]);
    expect(rows.inserted).toBe(1);
    expect(
      (await prisma.task.findUnique({ where: { id: "stamp-2" } }))?.accountId,
    ).toBe(ACCT_A);
  });

  it("uses the admin override for create and bulk", async () => {
    const t = await service.create(SYSTEM_PRINCIPAL, base("stamp-3", "org/a"), {
      accountOverride: ACCT_B,
      accountLookup: lookup,
    });
    expect(t.accountId).toBe(ACCT_B);
    await service.bulk(
      SYSTEM_PRINCIPAL,
      [base("stamp-4", "org/a")],
      undefined,
      { accountOverride: ACCT_B },
    );
    expect(
      (await prisma.task.findUnique({ where: { id: "stamp-4" } }))?.accountId,
    ).toBe(ACCT_B);
  });

  it("resolves the account from the repo lookup without an override", async () => {
    const t = await service.create(SYSTEM_PRINCIPAL, base("stamp-5", "org/b"), {
      accountLookup: lookup,
    });
    expect(t.accountId).toBe(ACCT_B);
  });

  it("422s when repos span accounts or no lookup is configured", async () => {
    await expect(
      service.bulk(
        SYSTEM_PRINCIPAL,
        [base("stamp-6", "org/a"), base("stamp-7", "org/b")],
        undefined,
        { accountLookup: lookup },
      ),
    ).rejects.toBeInstanceOf(AccountChoiceRequiredError);
    await expect(
      service.create(SYSTEM_PRINCIPAL, base("stamp-8", "org/a")),
    ).rejects.toBeInstanceOf(AccountChoiceRequiredError);
    expect(await prisma.task.count()).toBe(0);
  });

  it("ignores a client-supplied accountId for an unscoped principal (create and bulk)", async () => {
    const t = await service.create(
      SYSTEM_PRINCIPAL,
      { ...base("ign-1", "org/a"), accountId: ACCT_B },
      { accountLookup: lookup },
    );
    expect(t.accountId).toBe(ACCT_A);
    await service.bulk(
      SYSTEM_PRINCIPAL,
      [{ ...base("ign-2", "org/a"), accountId: ACCT_B }],
      undefined,
      { accountLookup: lookup },
    );
    expect(
      (await prisma.task.findUnique({ where: { id: "ign-2" } }))?.accountId,
    ).toBe(ACCT_A);
    // Without an override or lookup the input's accountId is not a fallback.
    await expect(
      service.create(SYSTEM_PRINCIPAL, {
        ...base("ign-3", "org/a"),
        accountId: ACCT_B,
      }),
    ).rejects.toBeInstanceOf(AccountChoiceRequiredError);
  });

  it("ignores the accountOverride for a scoped principal", async () => {
    const t = await service.create(agent, base("ign-4", "org/a"), {
      accountOverride: ACCT_B,
    });
    expect(t.accountId).toBe(ACCT_A);
  });

  it("masks an id conflict for a scoped principal but not an unscoped one", async () => {
    await service.create(SYSTEM_PRINCIPAL, base("dup-1", "org/b"), {
      accountOverride: ACCT_B,
    });
    // Scoped: generic body, no hint that the id exists in another account.
    for (const attempt of [
      () => service.create(agent, base("dup-1", "org/a")),
      () => service.bulk(agent, [base("dup-1", "org/a")]),
    ]) {
      const err = await attempt().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictError);
      expect((err as Error).message).toBe(TASK_ID_UNAVAILABLE);
    }
    // Unscoped: the detailed message survives.
    for (const attempt of [
      () =>
        service.create(SYSTEM_PRINCIPAL, base("dup-1", "org/b"), {
          accountOverride: ACCT_B,
        }),
      () =>
        service.bulk(SYSTEM_PRINCIPAL, [base("dup-1", "org/b")], undefined, {
          accountOverride: ACCT_B,
        }),
    ]) {
      const err = await attempt().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictError);
      expect((err as Error).message).toContain("dup-1");
      expect((err as Error).message).not.toBe(TASK_ID_UNAVAILABLE);
    }
  });
});
