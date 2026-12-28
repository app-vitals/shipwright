/**
 * task-store/src/tasks.repo-in.integration.test.ts
 *
 * ACM-7.6 / ACM-7.8 `repoIn` narrowing of TaskService.list against a real
 * Postgres DB. The admin member session-detail page relies on this clause
 * alone (GET /tasks?session=…&repos=…) to keep a member from seeing tasks
 * outside their agents' repos. Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
 * skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SESSION = "repo-in-session";

describeOrSkip("TaskService.list repoIn isolation (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;

  async function seed(id: string, repo: string | null, session = SESSION) {
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id,
        title: id,
        status: "pending",
        session,
        repo,
      },
    });
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await seed("ri-a", "org/a");
    await seed("ri-b", "org/b");
    await seed("ri-null", null);
    // Same repo as the allowed one but a different session: must not leak in.
    await seed("ri-other-session", "org/a", "other-session");
    service = new TaskService(prisma);
  });

  afterEach(async () => {
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.$disconnect();
  });

  const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();

  it("without repoIn the session returns every repo, including repo=null", async () => {
    const page = await service.list(TEST_PRINCIPAL, { session: SESSION });
    expect(ids(page.tasks)).toEqual(["ri-a", "ri-b", "ri-null"]);
  });

  it("repoIn narrows the session to the listed repos and drops repo=null", async () => {
    const page = await service.list(TEST_PRINCIPAL, {
      session: SESSION,
      repoIn: ["org/a"],
    });
    expect(ids(page.tasks)).toEqual(["ri-a"]);
    expect(page.total).toBe(1);
  });

  it("an empty repoIn returns zero rows", async () => {
    const page = await service.list(TEST_PRINCIPAL, {
      session: SESSION,
      repoIn: [],
    });
    expect(page.tasks).toEqual([]);
    expect(page.total).toBe(0);
  });
});
