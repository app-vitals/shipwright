/**
 * task-store/src/leak-patrol-delete-migration.integration.test.ts
 *
 * Runs the exact SQL shipped in the 20261204000000_delete_leak_patrol_system_cron
 * migration against a seeded `leak-patrol` definition (plus its triggers,
 * RepoCronRun and PatrolFinding rows) and asserts they are gone while sibling
 * crons' rows remain.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261204000000_delete_leak_patrol_system_cron",
  "migration.sql",
);

const LEAK_ID = "leak-patrol";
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
  await prisma.repoCronRun.deleteMany();
  await prisma.patrolFinding.deleteMany();
  await prisma.systemCronTrigger.deleteMany();
  await prisma.systemCronDefinition.deleteMany();
}

async function seedCron(
  prisma: PrismaClient,
  id: string,
  withTrigger: boolean,
): Promise<void> {
  await prisma.systemCronDefinition.create({
    data: {
      accountId: DEFAULT_ACCOUNT_ID,
      id,
      name: id,
      schedule: "0 5 * * 1",
      enabled: false,
      titleTemplate: "t: {repo}",
      descriptionTemplate: "d {repo}",
    },
  });
  if (withTrigger) {
    await prisma.systemCronTrigger.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        cronId: id,
        scheduledFor: new Date("2026-11-23T05:00:00.000Z"),
        slot: "20261123T050000Z",
        taskCount: 1,
      },
    });
  }
  await prisma.repoCronRun.create({
    data: {
      accountId: DEFAULT_ACCOUNT_ID,
      cronId: id,
      repo: "app-vitals/shipwright",
      startedAt: new Date("2026-11-23T05:00:00.000Z"),
      finishedAt: new Date("2026-11-23T05:01:00.000Z"),
      commitSha: "abc123",
      outcome: "success",
      metrics: {},
    },
  });
  const seen = new Date("2026-11-23T05:00:00.000Z");
  await prisma.patrolFinding.create({
    data: {
      accountId: DEFAULT_ACCOUNT_ID,
      cronId: id,
      repo: "app-vitals/shipwright",
      fingerprint: `fp-${id}`,
      status: "open",
      firstSeen: seen,
      lastSeen: seen,
      history: [],
    },
  });
}

async function counts(prisma: PrismaClient, cronId: string) {
  return {
    definitions: await prisma.systemCronDefinition.count({
      where: { id: cronId },
    }),
    triggers: await prisma.systemCronTrigger.count({ where: { cronId } }),
    runs: await prisma.repoCronRun.count({ where: { cronId } }),
    findings: await prisma.patrolFinding.count({ where: { cronId } }),
  };
}

describeOrSkip("delete leak-patrol system cron migration (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await clear(prisma);
  });

  afterEach(async () => {
    await clear(prisma);
    await prisma.$disconnect();
  });

  it("deletes leak-patrol definition, triggers, runs and findings and leaves sibling rows intact", async () => {
    await seedCron(prisma, LEAK_ID, true);
    await seedCron(prisma, OTHER_ID, true);

    await runMigration(prisma);
    // Idempotent: a re-run is a no-op.
    await runMigration(prisma);

    expect(await counts(prisma, LEAK_ID)).toEqual({
      definitions: 0,
      triggers: 0,
      runs: 0,
      findings: 0,
    });
    expect(await counts(prisma, OTHER_ID)).toEqual({
      definitions: 1,
      triggers: 1,
      runs: 1,
      findings: 1,
    });
  });

  it("is a no-op when leak-patrol is absent", async () => {
    await seedCron(prisma, OTHER_ID, true);
    await runMigration(prisma);
    expect(await counts(prisma, OTHER_ID)).toEqual({
      definitions: 1,
      triggers: 1,
      runs: 1,
      findings: 1,
    });
  });
});
