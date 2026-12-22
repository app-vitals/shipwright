/**
 * TaskService.get with the admin-only multi-agent scope: a task is visible iff
 * its assignee is in agentIds OR its repo is in repos (same rule as the list's
 * `scope`); out-of-scope reads as the same not-found as a missing task; agent
 * principals get a 400. Real Postgres; skipped without
 * DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { BadRequestError, NotFoundError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const admin: Principal = TEST_PRINCIPAL;
const agent: Principal = {
  agentId: "agent-a",
  repos: ["org/pool"],
  accountId: DEFAULT_ACCOUNT_ID,
};

describeOrSkip("TaskService.get scope (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new TaskService(prisma);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    const seed = (id: string, assignee: string | null, repo: string) =>
      prisma.task.create({
        data: {
          id,
          accountId: DEFAULT_ACCOUNT_ID,
          title: "t",
          status: "pending",
          assignee,
          repo,
        } as never,
      });
    await seed("by-assignee", "agent-a", "org/elsewhere");
    await seed("by-repo", "agent-z", "org/r1");
    await seed("neither", "agent-z", "org/other");
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const notFound = (id: string, scope?: Parameters<TaskService["get"]>[2]) =>
    expect(service.get(admin, id, scope)).rejects.toThrow(
      new NotFoundError("task not found"),
    );

  it("visible when the assignee is in agentIds", async () => {
    const t = await service.get(admin, "by-assignee", {
      agentIds: ["agent-a"],
      repos: [],
    });
    expect(t.id).toBe("by-assignee");
  });

  it("visible when the repo is in repos", async () => {
    const t = await service.get(admin, "by-repo", {
      agentIds: [],
      repos: ["org/r1"],
    });
    expect(t.id).toBe("by-repo");
  });

  it("out of scope reads as the same not-found as a missing task", async () => {
    const scope = { agentIds: ["agent-a"], repos: ["org/r1"] };
    await notFound("neither", scope);
    await notFound("does-not-exist", scope);
  });

  it("empty scope matches nothing, as on the list", async () => {
    await notFound("by-assignee", { agentIds: [], repos: [] });
    const list = await service.list(admin, {
      scope: { agentIds: [], repos: [] },
    });
    expect(list.tasks).toEqual([]);
  });

  it("matches the list's visibility for every task", async () => {
    const scope = { agentIds: ["agent-a"], repos: ["org/r1"] };
    const listed = (await service.list(admin, { scope })).tasks
      .map((t) => t.id)
      .sort();
    const readable: string[] = [];
    for (const id of ["by-assignee", "by-repo", "neither"]) {
      if (await service.get(admin, id, scope).catch(() => null))
        readable.push(id);
    }
    expect(readable.sort()).toEqual(listed);
  });

  it("without a scope the read is unchanged", async () => {
    expect((await service.get(admin, "neither")).id).toBe("neither");
  });

  it("an agent principal sending a scope is a 400", async () => {
    await expect(
      service.get(agent, "by-assignee", { agentIds: ["agent-a"], repos: [] }),
    ).rejects.toThrow(BadRequestError);
  });
});
