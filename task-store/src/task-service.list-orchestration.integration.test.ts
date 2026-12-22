/**
 * TaskService.list owns the GET /tasks orchestration (service-layer
 * consolidation 23.1): state=ready / state=blocked resolve the whole task
 * graph and keyset-page only when limit/cursor are sent, an owner email is
 * resolved once and reported as ownerLookup, and status lists are parsed and
 * validated. Real Postgres; skipped without
 * DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { BadRequestError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("TaskService.list orchestration (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;
  let seq = 0;

  const seed = (data: Record<string, unknown>) =>
    prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "t",
        status: "pending",
        repo: "org/repo",
        // Strictly increasing so keyset order is deterministic.
        createdAt: new Date(Date.UTC(2026, 0, 1) + seq++ * 1000),
        ...data,
      } as never,
    });

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new TaskService(prisma);
    seq = 0;
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await seed({ id: "r1" });
    await seed({ id: "r2" });
    await seed({ id: "r3" });
    await seed({ id: "dep", status: "in_progress" });
    // Blocked: explicit status, an unmet dependency, and a hitl gate.
    await seed({ id: "b1", status: "blocked" });
    await seed({ id: "b2", dependencies: ["dep"] });
    await seed({ id: "d1", status: "done" });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  describe("state=ready", () => {
    it("returns the ready set, unpaged, with a null cursor and no limit", async () => {
      const res = await service.list(TEST_PRINCIPAL, { state: "ready" });
      expect(res.tasks.map((t) => t.id)).toEqual(["r1", "r2", "r3"]);
      expect(res.total).toBe(3);
      expect(res.nextCursor).toBeNull();
      expect(res.limit).toBeUndefined();
      expect(res.ownerLookup).toBeUndefined();
    });

    it("pages by keyset when limit/cursor are sent", async () => {
      const first = await service.list(TEST_PRINCIPAL, {
        state: "ready",
        limit: 2,
      });
      expect(first.tasks.map((t) => t.id)).toEqual(["r1", "r2"]);
      expect(first.total).toBe(3);
      expect(first.nextCursor).not.toBeNull();
      const second = await service.list(TEST_PRINCIPAL, {
        state: "ready",
        limit: 2,
        cursor: first.nextCursor as string,
      });
      expect(second.tasks.map((t) => t.id)).toEqual(["r3"]);
      expect(second.nextCursor).toBeNull();
    });

    it("applies post-filters", async () => {
      await seed({ id: "x1", repo: "org/other" });
      const res = await service.list(TEST_PRINCIPAL, {
        state: "ready",
        repo: ["org/other"],
      });
      expect(res.tasks.map((t) => t.id)).toEqual(["x1"]);
    });
  });

  describe("state=blocked", () => {
    it("returns blocked tasks with blockedBy, unpaged", async () => {
      const res = await service.list(TEST_PRINCIPAL, { state: "blocked" });
      expect(res.tasks.map((t) => t.id)).toEqual(["b1", "b2"]);
      expect(res.total).toBe(2);
      expect(res.nextCursor).toBeNull();
      expect(res.limit).toBeUndefined();
      expect(res.tasks.find((t) => t.id === "b2")?.blockedBy.length).toBe(1);
    });

    it("sort=desc reverses the order and pages in that order", async () => {
      const first = await service.list(TEST_PRINCIPAL, {
        state: "blocked",
        sort: "desc",
        limit: 1,
      });
      expect(first.tasks.map((t) => t.id)).toEqual(["b2"]);
      expect(first.nextCursor).not.toBeNull();
      const second = await service.list(TEST_PRINCIPAL, {
        state: "blocked",
        sort: "desc",
        limit: 1,
        cursor: first.nextCursor as string,
      });
      expect(second.tasks.map((t) => t.id)).toEqual(["b1"]);
      expect(second.nextCursor).toBeNull();
    });

    it("ignores status (the blocked set is structural)", async () => {
      const res = await service.list(TEST_PRINCIPAL, {
        state: "blocked",
        status: "done",
      });
      expect(res.tasks.map((t) => t.id)).toEqual(["b1", "b2"]);
    });
  });

  describe("paged (no ready/blocked state)", () => {
    it("returns the page shape with limit and a null cursor on the last page", async () => {
      const res = await service.list(TEST_PRINCIPAL, { limit: 3 });
      expect(res.tasks).toHaveLength(3);
      expect(res.total).toBe(7);
      expect(res.limit).toBe(3);
      expect(res.nextCursor).not.toBeNull();
    });

    it("parses a comma-separated status list as any-of", async () => {
      const res = await service.list(TEST_PRINCIPAL, {
        status: "blocked, done",
      });
      expect(res.tasks.map((t) => t.id).sort()).toEqual(["b1", "d1"]);
    });

    it("400s on an unknown status or an empty list", async () => {
      await expect(
        (async () =>
          service.list(TEST_PRINCIPAL, { status: "pending,nope" }))(),
      ).rejects.toBeInstanceOf(BadRequestError);
      await expect(
        (async () => service.list(TEST_PRINCIPAL, { status: " , " }))(),
      ).rejects.toBeInstanceOf(BadRequestError);
    });
  });

  describe("hasPr filter", () => {
    beforeEach(async () => {
      await seed({ id: "pr-a", pr: 101, status: "pr_open" });
      await seed({ id: "pr-b", pr: 102, status: "pr_open", hitl: true });
    });

    it("hasPr=true returns only tasks with a pr", async () => {
      const res = await service.list(TEST_PRINCIPAL, { hasPr: true });
      expect(res.tasks.map((t) => t.id).sort()).toEqual(["pr-a", "pr-b"]);
      expect(res.total).toBe(2);
    });

    it("hasPr=false returns only tasks without a pr", async () => {
      const res = await service.list(TEST_PRINCIPAL, { hasPr: false });
      expect(res.tasks.map((t) => t.id)).not.toContain("pr-a");
      expect(res.tasks.map((t) => t.id)).not.toContain("pr-b");
      expect(res.total).toBe(7);
    });

    it("composes with other filters and is a no-op when omitted", async () => {
      const both = await service.list(TEST_PRINCIPAL, {
        hasPr: true,
        hitl: true,
      });
      expect(both.tasks.map((t) => t.id)).toEqual(["pr-b"]);
      const all = await service.list(TEST_PRINCIPAL, {});
      expect(all.total).toBe(9);
    });

    it("ANDs with an explicit pr filter", async () => {
      const yes = await service.list(TEST_PRINCIPAL, { pr: 101, hasPr: true });
      expect(yes.tasks.map((t) => t.id)).toEqual(["pr-a"]);
      const no = await service.list(TEST_PRINCIPAL, { pr: 101, hasPr: false });
      expect(no.tasks).toEqual([]);
    });

    it("is not dropped by the repo/org block (org, repo+org)", async () => {
      await seed({ id: "o-pr", pr: 104, repo: "other/repo" });
      const org = await service.list(TEST_PRINCIPAL, {
        org: "org",
        hasPr: true,
      });
      expect(org.tasks.map((t) => t.id).sort()).toEqual(["pr-a", "pr-b"]);
      const both = await service.list(TEST_PRINCIPAL, {
        repo: ["org/repo", "other/repo"],
        org: "org",
        hasPr: true,
      });
      expect(both.tasks.map((t) => t.id).sort()).toEqual(["pr-a", "pr-b"]);
      const none = await service.list(TEST_PRINCIPAL, {
        org: "org",
        hasPr: false,
      });
      expect(none.tasks.map((t) => t.id)).not.toContain("pr-a");
      expect(none.tasks.map((t) => t.id)).toContain("r1");
    });

    it("applies in-memory for state=ready", async () => {
      await seed({ id: "r-pr", pr: 103 });
      const yes = await service.list(TEST_PRINCIPAL, {
        state: "ready",
        hasPr: true,
      });
      expect(yes.tasks.map((t) => t.id)).toEqual(["r-pr"]);
      const no = await service.list(TEST_PRINCIPAL, {
        state: "ready",
        hasPr: false,
      });
      expect(no.tasks.map((t) => t.id)).toEqual(["r1", "r2", "r3"]);
    });
  });
});
