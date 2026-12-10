/**
 * task-store/src/system-cron-account-key-migration.integration.test.ts
 *
 * SCPA-1.2: the 20261210000000_key_system_crons_by_account migration widens
 * SystemCronDefinition's primary key to (accountId, id) and SystemCronTrigger's
 * unique key to (accountId, cronId, scheduledFor). Seeds rows on the pre-change
 * keys, runs the shipped SQL, and asserts nothing changed; then proves the same
 * cron id can live in two accounts.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 * The test DB is already at the post-migration schema, so the "before" state is
 * rebuilt by reverting the keys with SQL, then the shipped migration re-applies.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261210000000_key_system_crons_by_account",
  "migration.sql",
);

function statements(): string[] {
  return readFileSync(SQL_PATH, "utf8")
    .split(";")
    .map((s) =>
      s
        .split("\n")
        .filter((l) => !l.trimStart().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter((s) => s.length > 0);
}

const REVERT = [
  `ALTER TABLE "SystemCronTrigger" DROP CONSTRAINT "SystemCronTrigger_accountId_cronId_fkey"`,
  `DROP INDEX "SystemCronTrigger_accountId_cronId_scheduledFor_key"`,
  `ALTER TABLE "SystemCronDefinition" DROP CONSTRAINT "SystemCronDefinition_pkey", ADD CONSTRAINT "SystemCronDefinition_pkey" PRIMARY KEY ("id")`,
  `CREATE UNIQUE INDEX "SystemCronTrigger_cronId_scheduledFor_key" ON "SystemCronTrigger"("cronId", "scheduledFor")`,
  `ALTER TABLE "SystemCronTrigger" ADD CONSTRAINT "SystemCronTrigger_cronId_fkey" FOREIGN KEY ("cronId") REFERENCES "SystemCronDefinition"("id") ON DELETE RESTRICT ON UPDATE CASCADE`,
];

const SLOT_A = new Date("2026-12-10T07:00:00Z");
const SLOT_B = new Date("2026-12-11T07:00:00Z");

describeOrSkip("system-cron account-key migration (integration)", () => {
  let prisma: PrismaClient;

  async function clear() {
    await prisma.systemCronTrigger.deleteMany();
    await prisma.systemCronDefinition.deleteMany();
  }

  async function snapshot() {
    return {
      defs: await prisma.systemCronDefinition.findMany({
        orderBy: { id: "asc" },
      }),
      triggers: await prisma.systemCronTrigger.findMany({
        orderBy: { id: "asc" },
      }),
    };
  }

  // Applies the shipped migration; on failure restores the shipped schema so
  // later tests still see the post-migration keys.
  async function applyMigration(before: Awaited<ReturnType<typeof snapshot>>) {
    try {
      for (const s of statements()) await prisma.$executeRawUnsafe(s);
    } catch (err) {
      await clear();
      for (const s of REVERT) await prisma.$executeRawUnsafe(s).catch(() => {});
      throw err;
    }
    expect(before.defs.length).toBeGreaterThan(0);
  }

  function def(id: string, accountId: string, enabled: boolean) {
    return {
      id,
      accountId,
      name: id,
      schedule: "0 7 * * *",
      titleTemplate: "t",
      descriptionTemplate: "d",
      enabled,
      enabledAt: enabled ? new Date("2026-12-01T00:00:00Z") : null,
      repoScope: enabled ? "selected" : "all",
      repos: enabled ? ["acme/widgets", "acme/gadgets"] : [],
    };
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await clear();
  });

  afterEach(async () => {
    await clear();
    await prisma.$disconnect();
  });

  it("widens the keys without changing any row", async () => {
    await clear();
    for (const s of REVERT) await prisma.$executeRawUnsafe(s);

    await prisma.systemCronDefinition.create({
      data: def("on-cron", "acct-a", true),
    });
    await prisma.systemCronDefinition.create({
      data: def("off-cron", "acct-b", false),
    });
    for (const [cronId, accountId, scheduledFor] of [
      ["on-cron", "acct-a", SLOT_A],
      ["on-cron", "acct-a", SLOT_B],
      ["off-cron", "acct-b", SLOT_A],
    ] as const) {
      await prisma.systemCronTrigger.create({
        data: { accountId, cronId, scheduledFor, slot: "s", taskCount: 2 },
      });
    }
    const before = await snapshot();

    await applyMigration(before);
    expect(await snapshot()).toEqual(before);
    expect(before.defs.map((d) => [d.id, d.accountId, d.enabled])).toEqual([
      ["off-cron", "acct-b", false],
      ["on-cron", "acct-a", true],
    ]);
    expect(before.triggers).toHaveLength(3);
  });

  it("migration only widens keys: no DROP COLUMN, no row UPDATE", () => {
    const sql = statements().join(";\n");
    expect(sql).not.toMatch(/DROP\s+COLUMN/i);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).not.toMatch(/^\s*DELETE\s/im);
  });

  it("allows the same cron id in two accounts, one trigger per account slot", async () => {
    await prisma.systemCronDefinition.create({
      data: def("dup", "acct-a", true),
    });
    await prisma.systemCronDefinition.create({
      data: def("dup", "acct-b", true),
    });

    for (const accountId of ["acct-a", "acct-b"]) {
      await prisma.systemCronTrigger.create({
        data: {
          accountId,
          cronId: "dup",
          scheduledFor: SLOT_A,
          slot: "s",
          taskCount: 1,
        },
      });
    }
    expect(await prisma.systemCronTrigger.count()).toBe(2);

    await expect(
      (async () =>
        prisma.systemCronTrigger.create({
          data: {
            accountId: "acct-a",
            cronId: "dup",
            scheduledFor: SLOT_A,
            slot: "s",
            taskCount: 1,
          },
        }))(),
    ).rejects.toThrow();
    expect(await prisma.systemCronTrigger.count()).toBe(2);

    // A trigger must reference a definition in its own account.
    await expect(
      (async () =>
        prisma.systemCronTrigger.create({
          data: {
            accountId: "acct-c",
            cronId: "dup",
            scheduledFor: SLOT_B,
            slot: "s",
            taskCount: 1,
          },
        }))(),
    ).rejects.toThrow();
  });
});
