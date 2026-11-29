/**
 * task-store/src/agent-owned-tasks.integration.test.ts
 *
 * ACM-3.4: tasks filed by scanners and crons (agent token, originKind
 * skill|cron) are owned by the filing agent principal: ownerType "agent",
 * ownerId = the token's agentId. No default-owner fallback exists: admin
 * tokens and human-provenance creates stay ownerless, and an explicit owner
 * always wins.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; the suite skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";
import type { ScopeResolver } from "./auth.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "org/scanned";
const AGENT_ID = "agent-scanner";

describeOrSkip("agent-owned scanner/cron tasks (integration)", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createTaskStoreApp>;
  let agentToken = "";
  let adminToken = "";

  const scopeResolver: ScopeResolver = async () => ({
    repos: [REPO],
    accountId: null,
  });

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskToken.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    const tokenService = new TaskTokenService(prisma);
    adminToken = (await tokenService.create("admin")).rawToken;
    agentToken = (await tokenService.create("scanner", AGENT_ID)).rawToken;
    app = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService,
      sessionService: new SessionService(prisma),
      scopeResolver,
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  function post(token: string, path: string, body: unknown) {
    return app.request(path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  const base = (id: string) => ({
    id,
    title: id,
    status: "pending",
    repo: REPO,
  });

  async function row(id: string) {
    return prisma.task.findUniqueOrThrow({ where: { id } });
  }

  it("a scanner-filed task (skill origin) is owned by the filing agent", async () => {
    const res = await post(agentToken, "/tasks", {
      ...base("scan-1"),
      originKind: "skill",
      originRef: "error-fix",
    });
    expect(res.status).toBe(201);
    const t = await row("scan-1");
    expect(t.ownerId).toBe(AGENT_ID);
    expect(t.ownerType).toBe("agent");
    expect(t.owner).toBeNull();
  });

  it("a cron-filed task by an agent token is agent-owned", async () => {
    await post(agentToken, "/tasks", { ...base("cron-1"), originKind: "cron" });
    const t = await row("cron-1");
    expect(t.ownerId).toBe(AGENT_ID);
    expect(t.ownerType).toBe("agent");
  });

  it("bulk-filed scanner tasks are all agent-owned", async () => {
    const res = await post(agentToken, "/tasks/bulk", [
      { ...base("bulk-1"), originKind: "skill" },
      { ...base("bulk-2"), originKind: "skill" },
    ]);
    expect(res.status).toBe(200);
    for (const id of ["bulk-1", "bulk-2"]) {
      const t = await row(id);
      expect(t.ownerId).toBe(AGENT_ID);
      expect(t.ownerType).toBe("agent");
    }
  });

  it("an explicit principal or requester owner wins over the agent", async () => {
    await post(agentToken, "/tasks", {
      ...base("exp-1"),
      originKind: "skill",
      ownerId: "mem_1",
      ownerType: "user",
    });
    await post(agentToken, "/tasks", {
      ...base("exp-2"),
      originKind: "skill",
      owner: "dev@example.com",
    });
    expect(await row("exp-1")).toMatchObject({
      ownerId: "mem_1",
      ownerType: "user",
    });
    expect(await row("exp-2")).toMatchObject({
      owner: "dev@example.com",
      ownerId: null,
      ownerType: null,
    });
  });

  it("no default owner: human-origin, unprovenanced and admin creates stay ownerless", async () => {
    await post(agentToken, "/tasks", { ...base("h-1"), originKind: "human" });
    await post(agentToken, "/tasks", base("h-2"));
    await post(adminToken, "/tasks", { ...base("a-1"), originKind: "skill" });
    for (const id of ["h-1", "h-2", "a-1"]) {
      expect(await row(id)).toMatchObject({ ownerId: null, ownerType: null });
    }
  });
});
