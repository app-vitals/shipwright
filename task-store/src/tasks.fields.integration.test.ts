/**
 * task-store/src/tasks.fields.integration.test.ts
 *
 * TaskService.list() with a `fields` projection against a real Postgres DB:
 * keyset paging with non-sort fields visits each record exactly once, and the
 * cursor sequence matches the unprojected walk. Requires
 * DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { parseFields } from "./lib/fields-projection.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TASK_FIELDS_SPEC } from "./routes/tasks.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const T1 = new Date("2026-01-01T00:00:00.000Z");
const T2 = new Date("2026-01-02T00:00:00.000Z");
const ROWS: Array<[string, Date]> = [
  ["f-05", T1],
  ["f-02", T1],
  ["f-04", T1],
  ["f-01", T2],
  ["f-03", T2],
  ["f-07", T2],
  ["f-06", T2],
];

describeOrSkip("TaskService.list fields projection (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    for (const [id, createdAt] of ROWS) {
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          id,
          title: id,
          status: "pending",
          repo: "org/fields",
          dependencies: id === "f-07" ? ["f-01"] : [],
          createdAt,
        },
      });
    }
    service = new TaskService(prisma);
  });

  afterEach(async () => {
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.$disconnect();
  });

  async function walk(fieldsRaw: string | undefined, limit: number) {
    const fields = fieldsRaw
      ? parseFields(fieldsRaw, TASK_FIELDS_SPEC)
      : undefined;
    const ids: string[] = [];
    const cursors: Array<string | null | undefined> = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 50; guard++) {
      const page = await service.list(TEST_PRINCIPAL, {
        limit,
        cursor,
        fields,
      });
      ids.push(...page.tasks.map((t) => t.id));
      cursors.push(page.nextCursor);
      if (!page.nextCursor) return { ids, cursors };
      cursor = page.nextCursor;
    }
    throw new Error("walk did not terminate");
  }

  it("pages a seeded set with non-sort fields, each record exactly once", async () => {
    const { ids } = await walk("status,repo", 3);
    expect(ids).toHaveLength(ROWS.length);
    expect(new Set(ids).size).toBe(ROWS.length);
  });

  it("produces the same cursors and order with and without fields", async () => {
    const plain = await walk(undefined, 3);
    const projected = await walk("status", 3);
    expect(projected.ids).toEqual(plain.ids);
    expect(projected.cursors).toEqual(plain.cursors);
  });

  it("selects only the needed columns and computes derived fields on request", async () => {
    const fields = parseFields("blockedBy", TASK_FIELDS_SPEC);
    const page = await service.list(TEST_PRINCIPAL, { limit: 50, fields });
    const t7 = page.tasks.find((t) => t.id === "f-07") as unknown as Record<
      string,
      unknown
    >;
    expect(t7.blockedBy).toEqual([
      { type: "dependency", id: "f-01", status: "pending" },
    ]);
    expect(t7).not.toHaveProperty("description");
    const noDerived = await service.list(TEST_PRINCIPAL, {
      limit: 50,
      fields: parseFields("status", TASK_FIELDS_SPEC),
    });
    expect(noDerived.tasks[0]).not.toHaveProperty("blockedBy");
  });
});
