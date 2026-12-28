/**
 * TaskService single-record ops enforce ownership through a Principal
 * (service-layer-consolidation 2.1). Real Postgres; skipped without
 * DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const OTHER_ACCOUNT = "acct-other";

const agentA: Principal = {
  agentId: "agent-a",
  repos: ["org/repo-a"],
  accountId: DEFAULT_ACCOUNT_ID,
};

describeOrSkip("TaskService Principal enforcement (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new TaskService(prisma);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const seed = (data: Record<string, unknown> = {}) =>
    prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "t",
        status: "pending",
        ...data,
      } as never,
    });

  // Every single-record op, invoked with a principal against an id.
  const ops: Record<string, (p: Principal, id: string) => Promise<unknown>> = {
    get: (p, id) => service.get(p, id),
    update: (p, id) => service.update(p, id, { title: "x" }),
    remove: (p, id) => service.remove(p, id),
    claim: (p, id) => service.claim(p, id, "agent-a"),
    heartbeat: (p, id) => service.heartbeat(p, id),
    complete: (p, id) => service.complete(p, id),
    fail: (p, id) => service.fail(p, id, "why"),
    release: (p, id) => service.release(p, id),
  };

  for (const [name, op] of Object.entries(ops)) {
    describe(name, () => {
      it("403 when the task belongs to a different agent", async () => {
        const t = await seed({ repo: "org/other", assignee: "agent-b" });
        const err = await op(agentA, t.id).catch((e) => e);
        expect(err).toBeInstanceOf(ForbiddenError);
        expect((err as Error).message).toBe(
          "task belongs to a different agent",
        );
        expect(await prisma.task.count({ where: { id: t.id } })).toBe(1);
      });

      it("404 for a missing id", async () => {
        const err = await op(agentA, "nope").catch((e) => e);
        expect(err).toBeInstanceOf(NotFoundError);
        expect((err as Error).message).toBe("task not found");
      });

      it("404 (not 403) for a task in another account", async () => {
        const t = await seed({
          accountId: OTHER_ACCOUNT,
          repo: "org/repo-a",
          assignee: "agent-a",
        });
        const err = await op(agentA, t.id).catch((e) => e);
        expect(err).toBeInstanceOf(NotFoundError);
      });
    });
  }

  it("get: account-narrowed system principal sees only its account", async () => {
    const t = await seed({ accountId: OTHER_ACCOUNT });
    await expect(service.get(SYSTEM_PRINCIPAL, t.id)).resolves.toMatchObject({
      id: t.id,
    });
    const narrowed: Principal = { ...SYSTEM_PRINCIPAL, accountId: "zzz" };
    await expect(service.get(narrowed, t.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("get: owner by repo scope succeeds", async () => {
    const t = await seed({ repo: "org/repo-a" });
    await expect(service.get(agentA, t.id)).resolves.toMatchObject({
      id: t.id,
    });
  });

  it("claim: agent principal's claimedBy is pinned to its agentId", async () => {
    const t = await seed({ repo: "org/repo-a" });
    const claimed = await service.claim(agentA, t.id, "someone-else");
    expect(claimed.claimedBy).toBe("agent-a");
  });

  it("claim: system principal supplies claimedBy; missing is a 400", async () => {
    const t = await seed();
    await expect(service.claim(SYSTEM_PRINCIPAL, t.id)).rejects.toBeInstanceOf(
      BadRequestError,
    );
    const claimed = await service.claim(SYSTEM_PRINCIPAL, t.id, "agent-z");
    expect(claimed.claimedBy).toBe("agent-z");
  });

  it("update: agent principal cannot set accountId", async () => {
    const t = await seed({ repo: "org/repo-a" });
    const err = await service
      .update(agentA, t.id, { accountId: OTHER_ACCOUNT } as never)
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect((err as Error).message).toBe("agent tokens cannot set 'accountId'");
    const row = await prisma.task.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.accountId).toBe(DEFAULT_ACCOUNT_ID);
  });

  it("update: agent principal cannot write claim-lifecycle fields or status 'pending'", async () => {
    const t = await seed({
      repo: "org/repo-a",
      claimedBy: "agent-z",
      status: "in_progress",
    });
    for (const data of [
      { claimedBy: null },
      { claimedAt: null },
      { heartbeatAt: new Date().toISOString() },
      { status: "pending" as const },
    ]) {
      const err = await service.update(agentA, t.id, data).catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestError);
    }
    const row = await prisma.task.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.claimedBy).toBe("agent-z");
    expect(row.status).toBe("in_progress");
  });

  it("update: agent principal cannot move a task to an out-of-scope repo", async () => {
    const t = await seed({ repo: "org/repo-a" });
    const err = await service
      .update(agentA, t.id, { repo: "org/other" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect((err as Error).message).toBe(
      "repo 'org/other' is not in this agent's scope",
    );
    const row = await prisma.task.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.repo).toBe("org/repo-a");
  });

  it("update: system principal may write claim-lifecycle fields", async () => {
    const t = await seed({ claimedBy: "agent-z", status: "in_progress" });
    const updated = await service.update(SYSTEM_PRINCIPAL, t.id, {
      claimedBy: null,
      status: "pending",
    });
    expect(updated.claimedBy).toBeNull();
    expect(updated.status).toBe("pending");
  });

  it("update: system principal may set accountId", async () => {
    const t = await seed();
    const updated = await service.update(SYSTEM_PRINCIPAL, t.id, {
      accountId: OTHER_ACCOUNT,
    } as never);
    expect(updated.accountId).toBe(OTHER_ACCOUNT);
  });

  it("update: assignee force-assigned to the agent when it is assignee/claimedBy", async () => {
    const assigned = await seed({ assignee: "agent-a" });
    const u1 = await service.update(agentA, assigned.id, {
      assignee: "agent-b",
    });
    expect(u1.assignee).toBe("agent-a");

    const claimed = await seed({
      assignee: "agent-c",
      claimedBy: "agent-a",
      status: "in_progress",
    });
    const u2 = await service.update(agentA, claimed.id, {
      assignee: "agent-b",
    });
    expect(u2.assignee).toBe("agent-a");
  });

  it("update: no force-assign via repo scope alone, or when unassigned", async () => {
    const viaRepo = await seed({ repo: "org/repo-a", assignee: "agent-b" });
    const u1 = await service.update(agentA, viaRepo.id, {
      assignee: "agent-d",
    });
    expect(u1.assignee).toBe("agent-d");

    const unassigned = await seed({
      repo: "org/repo-a",
      claimedBy: "agent-a",
      status: "in_progress",
    });
    const u2 = await service.update(agentA, unassigned.id, {
      title: "renamed",
    });
    expect(u2.assignee).toBeNull();
  });

  it("system principal bypasses ownership on every op's read", async () => {
    const t = await seed({ assignee: "agent-b", repo: "org/other" });
    await expect(
      service.heartbeat(SYSTEM_PRINCIPAL, t.id),
    ).resolves.toBeTruthy();
    await expect(
      service.remove(SYSTEM_PRINCIPAL, t.id),
    ).resolves.toBeUndefined();
  });
});
