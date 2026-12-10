/**
 * task-store/src/duplication-patrol-rename-migration.integration.test.ts
 *
 * RDY-6.1: the 20261202000000_retire_consolidation_patrol data migration plus
 * the boot seeder. Seeds an ENABLED definition under the retired cron id with
 * a claimed trigger slot, recorded runs and tracked findings (alongside rows
 * for an unrelated cron that must survive), runs the exact SQL shipped in
 * migration.sql, then runs SystemCronService.reconcileDefaults(account) the way boot
 * does. Asserts no definition/trigger/run/finding row carries the old id and
 * a disabled `duplication-patrol` definition exists. No data is backfilled:
 * tracking under the new id starts from zero.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { SystemCronService } from "./system-cron-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261202000000_retire_consolidation_patrol",
  "migration.sql",
);

/** The retired cron id (only this test and the migration may name it). */
const OLD_ID = "consolidation-patrol";
const NEW_ID = "duplication-patrol";
/** An unrelated cron whose rows the migration must leave alone. */
const OTHER_ID = "entropy-patrol";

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

async function runMigration(prisma: PrismaClient): Promise<void> {
  for (const s of statements()) await prisma.$executeRawUnsafe(s);
}

async function clear(prisma: PrismaClient): Promise<void> {
  await prisma.patrolFinding.deleteMany();
  await prisma.repoCronRun.deleteMany();
  await prisma.systemCronTrigger.deleteMany();
  await prisma.systemCronDefinition.deleteMany();
}

async function seedCron(prisma: PrismaClient, id: string): Promise<void> {
  const at = new Date("2026-11-23T05:00:00.000Z");
  await prisma.systemCronDefinition.create({
    data: {
      accountId: DEFAULT_ACCOUNT_ID,
      id,
      name: id,
      schedule: "0 5 * * 1",
      enabled: true,
      enabledAt: new Date("2026-11-01T00:00:00.000Z"),
      titleTemplate: "t: {repo}",
      descriptionTemplate: "d {repo}",
    },
  });
  await prisma.systemCronTrigger.create({
    data: {
      accountId: DEFAULT_ACCOUNT_ID,
      cronId: id,
      scheduledFor: at,
      slot: "20261123T050000Z",
      taskCount: 1,
    },
  });
  for (const repo of ["acme/widgets", "acme/gadgets"]) {
    await prisma.repoCronRun.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        cronId: id,
        repo,
        startedAt: at,
        finishedAt: at,
        commitSha: "abc123",
        outcome: "ok",
        metrics: { ready: 1 },
      },
    });
    await prisma.patrolFinding.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        cronId: id,
        repo,
        fingerprint: "dup-a",
        status: "ready_to_propose",
        firstSeen: at,
        lastSeen: at,
        occurrenceCount: 3,
        history: [],
      },
    });
  }
}

/** Rows in every cron-keyed table that carry `cronId`. */
async function rowsFor(prisma: PrismaClient, cronId: string) {
  return {
    definitions: await prisma.systemCronDefinition.count({
      where: { id: cronId },
    }),
    triggers: await prisma.systemCronTrigger.count({ where: { cronId } }),
    runs: await prisma.repoCronRun.count({ where: { cronId } }),
    findings: await prisma.patrolFinding.count({ where: { cronId } }),
  };
}

describeOrSkip(
  "retire consolidation patrol migration + seeder (integration)",
  () => {
    let prisma: PrismaClient;

    beforeEach(async () => {
      prisma = createPrismaClient(TEST_DB as string);
      await clear(prisma);
    });

    afterEach(async () => {
      await clear(prisma);
      await prisma.$disconnect();
    });

    it("deletes every row keyed on the old id and the seeder adds a disabled duplication-patrol", async () => {
      await seedCron(prisma, OLD_ID);
      await seedCron(prisma, OTHER_ID);
      expect(await rowsFor(prisma, OLD_ID)).toEqual({
        definitions: 1,
        triggers: 1,
        runs: 2,
        findings: 2,
      });

      await runMigration(prisma);
      // Idempotent: a re-run is a no-op.
      await runMigration(prisma);
      await new SystemCronService(prisma).reconcileDefaults("default");

      expect(await rowsFor(prisma, OLD_ID)).toEqual({
        definitions: 0,
        triggers: 0,
        runs: 0,
        findings: 0,
      });

      const created = await prisma.systemCronDefinition.findUniqueOrThrow({
        where: { accountId_id: { accountId: DEFAULT_ACCOUNT_ID, id: NEW_ID } },
      });
      expect(created.enabled).toBe(false);
      expect(created.enabledAt).toBeNull();
      expect(created.name).toBe("Duplication patrol");
      expect(created.repoScope).toBe("all");
      // No backfill: tracking under the new id starts from zero.
      expect(await rowsFor(prisma, NEW_ID)).toEqual({
        definitions: 1,
        triggers: 0,
        runs: 0,
        findings: 0,
      });

      // The unrelated cron keeps its rows and its operator-set enable state.
      expect(await rowsFor(prisma, OTHER_ID)).toEqual({
        definitions: 1,
        triggers: 1,
        runs: 2,
        findings: 2,
      });
      const other = await prisma.systemCronDefinition.findUniqueOrThrow({
        where: {
          accountId_id: { accountId: DEFAULT_ACCOUNT_ID, id: OTHER_ID },
        },
      });
      expect(other.enabled).toBe(true);
    });

    it("is a no-op on a database that never held the old id", async () => {
      await seedCron(prisma, OTHER_ID);
      await runMigration(prisma);
      expect(await rowsFor(prisma, OTHER_ID)).toEqual({
        definitions: 1,
        triggers: 1,
        runs: 2,
        findings: 2,
      });
    });
  },
);
