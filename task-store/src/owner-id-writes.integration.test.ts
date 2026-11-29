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
import type { PrincipalLookup } from "./owner-sync.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { SessionPlanService } from "./session-plan-service.ts";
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

  // ─── ACM-8.1: session ownerId sync ────────────────────────────────────────
  describe("session owner sync", () => {
    const calls: string[] = [];
    const lookup: PrincipalLookup = async (email) => {
      calls.push(email);
      if (email === "outage@example.com") throw new Error("down");
      if (email === "dev@example.com") return { id: "mem_dev", type: "user" };
      if (email === "bot@example.com") return { id: "agt_bot", type: "agent" };
      return null;
    };
    beforeEach(() => {
      calls.length = 0;
    });
    const row = (slug: string) =>
      prisma.session.findFirstOrThrow({ where: { slug } });

    it("POST /documents path: first owner is resolved; unmatched stays null; later docs do not change it", async () => {
      const svc = new DocumentService(prisma, lookup);
      const base = { kind: "plan" as const, repo: "a/b" };
      await svc.register(
        { ...base, session: "d1", path: "p1", owner: "Dev@Example.com" },
        "default",
        ADMIN,
      );
      expect((await row("d1")).ownerId).toBe("mem_dev");
      expect((await row("d1")).ownerType).toBe("user");
      await svc.register(
        { ...base, session: "d2", path: "p2", owner: "nobody@example.com" },
        "default",
        ADMIN,
      );
      expect((await row("d2")).ownerId).toBeNull();
      expect((await row("d2")).ownerType).toBeNull();
      await svc.register(
        {
          session: "d1",
          kind: "spec",
          number: 1,
          repo: "a/b",
          path: "s1",
          owner: "bot@example.com",
        },
        "default",
        ADMIN,
      );
      expect((await row("d1")).ownerId).toBe("mem_dev");
    });

    it("POST /documents: explicit ownerId wins and skips the lookup; outage writes null", async () => {
      const svc = new DocumentService(prisma, lookup);
      await svc.register(
        {
          session: "d3",
          kind: "plan",
          repo: "a/b",
          path: "p",
          owner: "dev@example.com",
          ownerId: "explicit",
          ownerType: "agent",
        },
        "default",
        ADMIN,
      );
      expect((await row("d3")).ownerId).toBe("explicit");
      expect(calls).toEqual([]);
      await svc.register(
        {
          session: "d4",
          kind: "plan",
          repo: "a/b",
          path: "p",
          owner: "outage@example.com",
        },
        "default",
        ADMIN,
      );
      const d4 = await row("d4");
      expect(d4.owner).toBe("outage@example.com");
      expect(d4.ownerId).toBeNull();
      expect(d4.ownerType).toBeNull();
    });

    it("PATCH path: changed email re-resolves, never keeps the previous principal", async () => {
      await prisma.session.create({
        data: {
          slug: "p1",
          owner: "dev@example.com",
          ownerId: "mem_dev",
          ownerType: "user",
        },
      });
      const svc = new SessionService(prisma, undefined, undefined, lookup);
      let r = await svc.update("p1", { owner: "bot@example.com" }, "admin");
      expect([r.ownerId, r.ownerType]).toEqual(["agt_bot", "agent"]);
      r = await svc.update("p1", { owner: "stranger@example.com" }, "admin");
      expect([r.ownerId, r.ownerType]).toEqual([null, null]);
    });

    it("PATCH path: unchanged email (case-insensitive) keeps a hand-matched id without a lookup", async () => {
      await prisma.session.create({
        data: {
          slug: "p2",
          owner: "hand@example.com",
          ownerId: "mem_hand",
          ownerType: "user",
        },
      });
      const svc = new SessionService(prisma, undefined, undefined, lookup);
      const r = await svc.update("p2", { owner: "HAND@example.com" }, "admin");
      expect([r.ownerId, r.ownerType]).toEqual(["mem_hand", "user"]);
      expect(calls).toEqual([]);
    });

    it("PATCH path: explicit ownerId wins, owner null clears all three, outage and no lookup null the id", async () => {
      await prisma.session.create({
        data: {
          slug: "p3",
          owner: "dev@example.com",
          ownerId: "mem_dev",
          ownerType: "user",
        },
      });
      const svc = new SessionService(prisma, undefined, undefined, lookup);
      let r = await svc.update(
        "p3",
        { owner: "bot@example.com", ownerId: "mine", ownerType: "agent" },
        "admin",
      );
      expect([r.ownerId, r.ownerType]).toEqual(["mine", "agent"]);
      r = await svc.update("p3", { owner: "outage@example.com" }, "admin");
      expect([r.owner, r.ownerId, r.ownerType]).toEqual([
        "outage@example.com",
        null,
        null,
      ]);
      await svc.update("p3", { owner: "dev@example.com" }, "admin");
      r = await svc.update("p3", { owner: null }, "admin");
      expect([r.owner, r.ownerId, r.ownerType]).toEqual([null, null, null]);
      const bare = new SessionService(prisma);
      r = await bare.update("p3", { owner: "dev@example.com" }, "admin");
      expect([r.owner, r.ownerId, r.ownerType]).toEqual([
        "dev@example.com",
        null,
        null,
      ]);
    });

    it("plan path: owner resolved before the transaction, outage does not fail the plan", async () => {
      const docs = new DocumentService(prisma, lookup);
      const plans = new SessionPlanService(
        prisma,
        new TaskService(prisma),
        docs,
      );
      const plan = (owner: string) => ({
        repo: "a/b",
        path: "planning/x/PLAN.md",
        owner,
      });
      await plans.plan(
        {
          session: "plan-ok",
          accountId: "default",
          holder: "h",
          plan: plan("dev@example.com"),
          tasks: [],
          specs: [],
          releaseLock: true,
          closes: null,
        },
        { repos: null },
      );
      expect((await row("plan-ok")).ownerId).toBe("mem_dev");
      await plans.plan(
        {
          session: "plan-down",
          accountId: "default",
          holder: "h",
          plan: plan("outage@example.com"),
          tasks: [],
          specs: [],
          releaseLock: true,
          closes: null,
        },
        { repos: null },
      );
      const down = await row("plan-down");
      expect([down.owner, down.ownerId, down.ownerType]).toEqual([
        "outage@example.com",
        null,
        null,
      ]);
    });
  });
});
