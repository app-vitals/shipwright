import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";
/**
 * task-store/src/owner-id-writes.integration.test.ts
 *
 * ACM-3.1 / ACM-5.2: the owner lives only on Session.ownerId/ownerType. An
 * owner email is accepted as input and resolved to the principal, never
 * stored. Covers Task create (owner fields ignored), Session update, and
 * PlanDocument register incl. first-owner-wins on Session.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DocumentService } from "./document-service.ts";
import type { PrincipalLookup } from "./owner-sync.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { SessionPlanService } from "./session-plan-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;
const ADMIN = { agentId: null, repos: null, accountId: null };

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

  it("TaskService.create ignores owner fields and stores none on the row", async () => {
    const svc = new TaskService(prisma);
    await svc.create(
      TEST_PRINCIPAL,
      {
        id: "t-own",

        title: "owned",
        status: "pending",
        repo: "a/b",
        owner: "dev@example.com",
        ownerId: "mem_1",
        ownerType: "user",
      } as never,
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    const row = await prisma.task.findUniqueOrThrow({ where: { id: "t-own" } });
    for (const dropped of ["owner", "ownerId", "ownerType"]) {
      expect(row).not.toHaveProperty(dropped);
    }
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
    // The document's owner is read from its session.
    expect(doc).toMatchObject({ ownerId: "mem_1", ownerType: "user" });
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
    expect(session).not.toHaveProperty("owner");
    expect(session.ownerId).toBe("mem_1");
    expect(session.ownerType).toBe("user");
  });

  it("SessionService.update sets ownerId/ownerType and returns them", async () => {
    await prisma.session.create({
      data: { accountId: DEFAULT_ACCOUNT_ID, slug: "s3" },
    });
    const svc = new SessionService(prisma);
    const updated = await svc.update(
      "s3",
      { ownerId: "mem_9", ownerType: "user" },
      "admin",
      DEFAULT_ACCOUNT_ID,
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
      expect(await row("d1")).not.toHaveProperty("owner");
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
      expect(d4.ownerId).toBeNull();
      expect(d4.ownerType).toBeNull();
    });

    it("PATCH path: a resolvable email sets the principal; an unmatched one changes nothing", async () => {
      await prisma.session.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          slug: "p1",
          ownerId: "mem_dev",
          ownerType: "user",
        },
      });
      const svc = new SessionService(prisma, undefined, undefined, lookup);
      let r = await svc.update(
        "p1",
        { owner: "bot@example.com" },
        "admin",
        DEFAULT_ACCOUNT_ID,
      );
      expect([r.ownerId, r.ownerType]).toEqual(["agt_bot", "agent"]);
      r = await svc.update(
        "p1",
        { owner: "stranger@example.com" },
        "admin",
        DEFAULT_ACCOUNT_ID,
      );
      expect([r.ownerId, r.ownerType]).toEqual(["agt_bot", "agent"]);
      expect(r.owner).toBeNull();
    });

    it("PATCH path: explicit ownerId wins, owner null clears the principal, outage and no lookup change nothing", async () => {
      await prisma.session.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          slug: "p3",
          ownerId: "mem_dev",
          ownerType: "user",
        },
      });
      const svc = new SessionService(prisma, undefined, undefined, lookup);
      let r = await svc.update(
        "p3",
        { owner: "bot@example.com", ownerId: "mine", ownerType: "agent" },
        "admin",
        DEFAULT_ACCOUNT_ID,
      );
      expect([r.ownerId, r.ownerType]).toEqual(["mine", "agent"]);
      r = await svc.update(
        "p3",
        { owner: "outage@example.com" },
        "admin",
        DEFAULT_ACCOUNT_ID,
      );
      expect([r.ownerId, r.ownerType]).toEqual(["mine", "agent"]);
      const bare = new SessionService(prisma);
      r = await bare.update(
        "p3",
        { owner: "dev@example.com" },
        "admin",
        DEFAULT_ACCOUNT_ID,
      );
      expect([r.ownerId, r.ownerType]).toEqual(["mine", "agent"]);
      r = await svc.update("p3", { owner: null }, "admin", DEFAULT_ACCOUNT_ID);
      expect([r.ownerId, r.ownerType]).toEqual([null, null]);
    });

    it("PATCH path: an unknown session is a 404", async () => {
      const svc = new SessionService(prisma, undefined, undefined, lookup);
      await expect(
        svc.update(
          "nope",
          { owner: "dev@example.com" },
          "admin",
          DEFAULT_ACCOUNT_ID,
        ),
      ).rejects.toThrow("session not found");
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
        SYSTEM_PRINCIPAL,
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
        SYSTEM_PRINCIPAL,
      );
      const down = await row("plan-down");
      expect([down.ownerId, down.ownerType]).toEqual([null, null]);
    });
  });
});
