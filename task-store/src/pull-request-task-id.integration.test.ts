/**
 * Integration tests for PullRequest.taskId: stampOrigin() writes the opening
 * task's id once (first write wins), so a second task on the same PR never
 * overwrites it. Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("PullRequest.taskId stamp (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;
  const repo = "app-vitals/shipwright";

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new PullRequestService(prisma);
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("stamps taskId on a new row", async () => {
    const row = await service.stampOrigin(
      repo,
      7001,
      { origin: "shipwright", taskId: "task-a" },
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(row.taskId).toBe("task-a");
  });

  it("first write wins: a second task on the same PR does not overwrite", async () => {
    await service.stampOrigin(
      repo,
      7002,
      { origin: "shipwright", taskId: "task-a" },
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    const again = await service.stampOrigin(
      repo,
      7002,
      { origin: "shipwright", taskId: "task-b" },
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(again.taskId).toBe("task-a");
  });

  it("fills taskId on an existing row that has none", async () => {
    await service.stampOrigin(
      repo,
      7003,
      { origin: "shipwright" },
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    const row = await service.stampOrigin(
      repo,
      7003,
      { taskId: "task-a" },
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(row.taskId).toBe("task-a");
  });
});
