/**
 * task-store/src/pr-commit-counts.integration.test.ts
 *
 * Persistence of commitsAtOpen / commitsAtMerge through PullRequestService and
 * the PATCH/GET routes against a real Postgres DB. A count is written only
 * when actually supplied; a missing count is never stored as 0.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("PR commit counts persistence (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;

  async function seed(prNumber: number, extra: object = {}) {
    return prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "org/pcc",
        prNumber,
        ...extra,
      },
    });
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new PullRequestService(prisma);
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("new records have both counts null", async () => {
    const pr = await seed(1);
    const read = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(read?.commitsAtOpen).toBeNull();
    expect(read?.commitsAtMerge).toBeNull();
  });

  it("update() persists a supplied count and leaves the other untouched", async () => {
    const pr = await seed(2);
    await service.update(SYSTEM_PRINCIPAL, pr.id, { commitsAtOpen: 3 });
    let read = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(read?.commitsAtOpen).toBe(3);
    expect(read?.commitsAtMerge).toBeNull();

    await service.update(SYSTEM_PRINCIPAL, pr.id, {
      commitsAtMerge: 5,
      state: "merged",
    });
    read = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(read?.commitsAtOpen).toBe(3);
    expect(read?.commitsAtMerge).toBe(5);
  });

  it("update() never overwrites a stored count with null or undefined", async () => {
    const pr = await seed(3, { commitsAtOpen: 4, commitsAtMerge: 6 });
    await service.update(SYSTEM_PRINCIPAL, pr.id, {
      commitsAtOpen: null,
      commitsAtMerge: undefined,
      state: "closed",
    });
    const read = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(read?.commitsAtOpen).toBe(4);
    expect(read?.commitsAtMerge).toBe(6);
    expect(read?.state).toBe("closed");
  });

  it("a count of 0 supplied explicitly is stored as 0", async () => {
    const pr = await seed(4);
    await service.update(SYSTEM_PRINCIPAL, pr.id, { commitsAtOpen: 0 });
    expect((await service.get(SYSTEM_PRINCIPAL, pr.id))?.commitsAtOpen).toBe(0);
  });

  it("PATCH then GET over HTTP returns raw counts and commitsAfterOpen", async () => {
    const pr = await seed(5);
    const tokenService = new TaskTokenService(prisma);
    const rawToken = (
      await tokenService.create(SYSTEM_PRINCIPAL, "pcc-integration")
    ).rawToken;
    const app = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService,
      pullRequestService: service,
      sessionService: new SessionService(prisma),
    });
    const headers = {
      Authorization: `Bearer ${rawToken}`,
      "Content-Type": "application/json",
    };

    const unknown = await app.request(`/prs/${pr.id}`, { headers });
    expect(
      ((await unknown.json()) as Record<string, unknown>).commitsAfterOpen,
    ).toBeNull();

    const patched = await app.request(`/prs/${pr.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ commitsAtOpen: 2, commitsAtMerge: 6 }),
    });
    expect(patched.status).toBe(200);

    const got = (await (
      await app.request(`/prs/${pr.id}`, { headers })
    ).json()) as Record<string, unknown>;
    expect(got.commitsAtOpen).toBe(2);
    expect(got.commitsAtMerge).toBe(6);
    expect(got.commitsAfterOpen).toBe(4);
  });
});
