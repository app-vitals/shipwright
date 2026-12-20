/**
 * task-store/src/token-seed-rotation.smoke.test.ts
 *
 * Smoke test: after the seed admin token rotates, the old seed gets 401 on an
 * admin route while the new seed authenticates. Real TaskTokenService against
 * the test database, wired into the app via app.request().
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; the suite skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("seed token rotation (smoke)", () => {
  let prisma: PrismaClient;
  let tokenService: TaskTokenService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskToken.deleteMany();
    tokenService = new TaskTokenService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("old seed gets 401 on GET /tokens after rotation; new seed gets 200", async () => {
    const app = createTaskStoreApp({
      taskService: {} as never,
      sessionService: {} as never,
      tokenService,
      scopeResolver: async () => ({ repos: [], accountId: null }),
    });
    const get = (token: string) =>
      app.request("/tokens", { headers: { Authorization: `Bearer ${token}` } });

    await tokenService.seed("seed-a");
    expect((await get("seed-a")).status).toBe(200);

    await tokenService.seed("seed-b");
    expect((await get("seed-a")).status).toBe(401);
    expect((await get("seed-b")).status).toBe(200);
  });

  it("read-only seed: GET succeeds, POST gets 403, admin seed stays valid", async () => {
    const app = createTaskStoreApp({
      taskService: {} as never,
      sessionService: {} as never,
      tokenService,
      scopeResolver: async () => ({ repos: [], accountId: null }),
    });
    const call = (token: string, method: string) =>
      app.request("/tokens", {
        method,
        headers: { Authorization: `Bearer ${token}` },
      });

    await tokenService.seed("admin-seed");
    await tokenService.seedReadOnly("ro-seed-a");
    expect((await call("ro-seed-a", "GET")).status).toBe(200);
    expect((await call("ro-seed-a", "POST")).status).toBe(403);

    await tokenService.seedReadOnly("ro-seed-b");
    expect((await call("ro-seed-a", "GET")).status).toBe(401);
    expect((await call("ro-seed-b", "GET")).status).toBe(200);
    expect((await call("admin-seed", "GET")).status).toBe(200);
  });
});
