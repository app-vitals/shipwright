/**
 * task-store/src/owner-id-writes.integration.test.ts
 *
 * ACM-3.1: write paths accept and persist ownerId/ownerType (no resolver on
 * the write path, callers pass the principal). Covers Task create, Session
 * update, and PlanDocument register/patch incl. first-owner-wins on Session.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DocumentService } from "./document-service.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;
const ADMIN = { repos: null, accountId: null };

describeOrSkip("ownerId/ownerType write paths (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.planDocument.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("TaskService.create persists ownerId/ownerType; omitted stays null", async () => {
    const svc = new TaskService(prisma);
    const owned = await svc.create({
      id: "t-own",
      title: "owned",
      status: "pending",
      repo: "a/b",
      owner: "dev@example.com",
      ownerId: "mem_1",
      ownerType: "user",
    });
    expect(owned.ownerId).toBe("mem_1");
    expect(owned.ownerType).toBe("user");
    const plain = await svc.create({
      id: "t-plain",
      title: "plain",
      status: "pending",
      repo: "a/b",
    });
    expect(plain.ownerId).toBeNull();
    expect(plain.ownerType).toBeNull();
  });

  it("DocumentService.register persists the principal and stamps the session once (first wins)", async () => {
    const svc = new DocumentService(prisma);
    const base = {
      session: "s1",
      kind: "plan" as const,
      repo: "a/b",
      path: "planning/s1/PLAN.md",
    };
    const doc = await svc.register(
      {
        ...base,
        owner: "dev@example.com",
        ownerId: "mem_1",
        ownerType: "user",
      },
      "default",
      ADMIN,
    );
    expect(doc.ownerId).toBe("mem_1");
    expect(doc.ownerType).toBe("user");
    await svc.register(
      {
        session: "s1",
        kind: "spec",
        number: 1,
        repo: "a/b",
        path: "planning/s1/SPEC-0001.md",
        owner: "other@example.com",
        ownerId: "mem_2",
        ownerType: "user",
      },
      "default",
      ADMIN,
    );
    const session = await prisma.session.findFirstOrThrow({
      where: { slug: "s1" },
    });
    expect(session.owner).toBe("dev@example.com");
    expect(session.ownerId).toBe("mem_1");
    expect(session.ownerType).toBe("user");
  });

  it("DocumentService.patch sets and clears the principal", async () => {
    const svc = new DocumentService(prisma);
    const doc = await svc.register(
      {
        session: "s2",
        kind: "plan",
        repo: "a/b",
        path: "planning/s2/PLAN.md",
      },
      "default",
      ADMIN,
    );
    const set = await svc.patch(
      doc.id,
      { ownerId: "agt_1", ownerType: "agent" },
      ADMIN,
    );
    expect(set.ownerId).toBe("agt_1");
    expect(set.ownerType).toBe("agent");
    const cleared = await svc.patch(
      doc.id,
      { ownerId: null, ownerType: null },
      ADMIN,
    );
    expect(cleared.ownerId).toBeNull();
    expect(cleared.ownerType).toBeNull();
  });

  it("SessionService.update sets ownerId/ownerType and returns them", async () => {
    await prisma.session.create({ data: { slug: "s3" } });
    const svc = new SessionService(prisma);
    const updated = await svc.update(
      "s3",
      { ownerId: "mem_9", ownerType: "user" },
      "admin",
    );
    expect(updated.ownerId).toBe("mem_9");
    expect(updated.ownerType).toBe("user");
  });
});
