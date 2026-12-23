/**
 * task-store/src/task-handoff-fields.integration.test.ts
 *
 * dev-task hand-off fields (real Postgres): docsSkipReason,
 * specComplianceResult and ciGateResult are stored on create and bulk create,
 * read back, and an explicit `null` clears specComplianceResult (the
 * nullJsonToDbNull -> Prisma.DbNull rewrite) on create, bulk create and update.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SPEC = [
  { criterion: "AC1", result: "met" },
  { criterion: "AC2", result: "partial" },
  { criterion: "AC3", result: "not_met" },
];
const HANDOFF = {
  docsSkipReason: "no docs affected",
  specComplianceResult: SPEC,
  ciGateResult: "passed",
};

describeOrSkip("task dev-task hand-off fields (integration)", () => {
  let prisma: PrismaClient;
  let tasks: TaskService;

  async function clean() {
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    tasks = new TaskService(prisma);
    await clean();
  });
  afterEach(async () => {
    await clean();
    await prisma.$disconnect();
  });

  const OVERRIDE = { accountOverride: DEFAULT_ACCOUNT_ID };
  const base = (id: string) => ({
    id,
    title: id,
    status: "pending",
  });
  const row = (id: string) => prisma.task.findUniqueOrThrow({ where: { id } });

  it("stores all three fields on create and reads them back", async () => {
    const t = await tasks.create(
      TEST_PRINCIPAL,
      { ...base("h1"), ...HANDOFF } as never,
      OVERRIDE,
    );
    expect(t.docsSkipReason).toBe("no docs affected");
    expect(t.specComplianceResult).toEqual(SPEC);
    expect(t.ciGateResult).toBe("passed");

    const read = await tasks.get(SYSTEM_PRINCIPAL, "h1");
    expect(read?.docsSkipReason).toBe("no docs affected");
    expect(read?.specComplianceResult).toEqual(SPEC);
    expect(read?.ciGateResult).toBe("passed");
  });

  it("omitting the fields stores NULL", async () => {
    await tasks.create(TEST_PRINCIPAL, base("h0") as never, OVERRIDE);
    const r = await row("h0");
    expect(r.docsSkipReason).toBeNull();
    expect(r.specComplianceResult).toBeNull();
    expect(r.ciGateResult).toBeNull();
  });

  it("create accepts an explicit null specComplianceResult", async () => {
    await tasks.create(
      TEST_PRINCIPAL,
      { ...base("hn"), specComplianceResult: null } as never,
      OVERRIDE,
    );
    expect((await row("hn")).specComplianceResult).toBeNull();
  });

  it("update sets the fields, then null clears specComplianceResult only", async () => {
    await tasks.create(TEST_PRINCIPAL, base("h2") as never, OVERRIDE);
    const set = await tasks.update(SYSTEM_PRINCIPAL, "h2", HANDOFF as never);
    expect(set.specComplianceResult).toEqual(SPEC);
    expect(set.docsSkipReason).toBe("no docs affected");
    expect(set.ciGateResult).toBe("passed");

    const cleared = await tasks.update(SYSTEM_PRINCIPAL, "h2", {
      specComplianceResult: null,
    } as never);
    expect(cleared.specComplianceResult).toBeNull();
    const r = await row("h2");
    expect(r.specComplianceResult).toBeNull();
    expect(r.docsSkipReason).toBe("no docs affected");
    expect(r.ciGateResult).toBe("passed");
  });

  it("bulk create stores the fields and accepts a null specComplianceResult", async () => {
    await tasks.bulk(
      TEST_PRINCIPAL,
      [
        { ...base("b1"), ...HANDOFF } as never,
        { ...base("b2"), specComplianceResult: null } as never,
      ],
      undefined,
      OVERRIDE,
    );
    const b1 = await row("b1");
    expect(b1.docsSkipReason).toBe("no docs affected");
    expect(b1.specComplianceResult).toEqual(SPEC);
    expect(b1.ciGateResult).toBe("passed");
    expect((await row("b2")).specComplianceResult).toBeNull();

    const cleared = await tasks.update(SYSTEM_PRINCIPAL, "b1", {
      specComplianceResult: null,
    } as never);
    expect(cleared.specComplianceResult).toBeNull();
  });
});
