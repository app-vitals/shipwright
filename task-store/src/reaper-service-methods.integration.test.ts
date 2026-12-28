/**
 * task-store/src/reaper-service-methods.integration.test.ts
 *
 * Integration tests for the service methods the reapers call through
 * SYSTEM_PRINCIPAL: TaskService.reapStale, PullRequestService.reapStaleClaims
 * and SessionService.listUnarchived / listTasksForSession / archive.
 *
 * Needs a real Postgres: skipped unless DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST
 * is set.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { FixedClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { ForbiddenError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { SessionService } from "./session-service.ts";
import { NO_PROGRESS_SKIP_REASON, TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const NOW = new Date("2026-09-01T12:00:00.000Z");
const CUTOFF = new Date(NOW.getTime() - 3_600_000).toISOString();
const STALE = new Date(NOW.getTime() - 2 * 3_600_000).toISOString();
const FRESH = new Date(NOW.getTime() - 60_000).toISOString();
const AT = NOW.toISOString();

const AGENT: Principal = {
  agentId: "agent-x",
  repos: ["app-vitals/shipwright"],
  accountId: DEFAULT_ACCOUNT_ID,
};

describeOrSkip("reaper service methods (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.session.deleteMany();
  });

  describe("TaskService.reapStale", () => {
    it("resets stale claims, writes reap audit rows, bumps the no-progress skip streak and fires transitions after commit", async () => {
      const stale = await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "stale",
          status: "in_progress",
          claimedBy: "agent-a",
          claimedAt: STALE,
          heartbeatAt: STALE,
          startedAt: STALE,
        },
      });
      // Never heartbeated, claimed long ago -> also stale.
      const neverBeat = await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "never-beat",
          status: "in_progress",
          claimedBy: "agent-b",
          claimedAt: STALE,
        },
      });
      const fresh = await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "fresh",
          status: "in_progress",
          claimedBy: "agent-c",
          claimedAt: FRESH,
          heartbeatAt: FRESH,
        },
      });

      const fired: Array<[string, string | null]> = [];
      const service = new TaskService(
        prisma,
        FixedClock(NOW),
        undefined,
        undefined,
        undefined,
        async (_before, after, method) => {
          fired.push([after.id, method]);
        },
      );

      expect(await service.reapStale(SYSTEM_PRINCIPAL, CUTOFF, AT)).toBe(2);

      for (const id of [stale.id, neverBeat.id]) {
        const row = await prisma.task.findUniqueOrThrow({ where: { id } });
        expect(row.status).toBe("pending");
        expect(row.claimedBy).toBeNull();
        expect(row.heartbeatAt).toBeNull();
        expect(row.skipCount).toBe(1);
        expect(row.lastSkipReason).toBe(NO_PROGRESS_SKIP_REASON);
        expect(row.lastSkippedAt).toBe(AT);
        const events = await prisma.taskEvent.findMany({
          where: { taskId: id },
        });
        expect(events.length).toBeGreaterThan(0);
        expect(events.every((e) => e.method === "reap")).toBe(true);
        expect(events.every((e) => e.actor === null && e.at === AT)).toBe(true);
        expect(events.map((e) => e.field)).toContain("status");
      }

      const untouched = await prisma.task.findUniqueOrThrow({
        where: { id: fresh.id },
      });
      expect(untouched.status).toBe("in_progress");
      expect(
        await prisma.taskEvent.count({ where: { taskId: fresh.id } }),
      ).toBe(0);

      expect(fired.map(([, m]) => m)).toEqual(["reap", "reap"]);
      expect(fired.map(([id]) => id).sort()).toEqual(
        [stale.id, neverBeat.id].sort(),
      );
    });

    it("auto-blocks on the third consecutive no-progress reap and returns 0 when nothing is stale", async () => {
      const t = await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "streak",
          status: "in_progress",
          claimedBy: "agent-a",
          claimedAt: STALE,
          heartbeatAt: STALE,
          skipCount: 2,
          lastSkipReason: NO_PROGRESS_SKIP_REASON,
        },
      });
      const service = new TaskService(prisma, FixedClock(NOW));
      expect(await service.reapStale(SYSTEM_PRINCIPAL, CUTOFF, AT)).toBe(1);
      const row = await prisma.task.findUniqueOrThrow({ where: { id: t.id } });
      expect(row.skipCount).toBe(3);
      expect(row.status).toBe("blocked");
      expect(row.blockedAt).toBe(AT);
      expect(await service.reapStale(SYSTEM_PRINCIPAL, CUTOFF, AT)).toBe(0);
    });

    it("rejects a non-system principal without writing", async () => {
      const t = await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "stale",
          status: "in_progress",
          claimedBy: "agent-a",
          claimedAt: STALE,
          heartbeatAt: STALE,
        },
      });
      const service = new TaskService(prisma, FixedClock(NOW));
      await expect(
        (async () => service.reapStale(AGENT, CUTOFF, AT))(),
      ).rejects.toBeInstanceOf(ForbiddenError);
      const row = await prisma.task.findUniqueOrThrow({ where: { id: t.id } });
      expect(row.status).toBe("in_progress");
    });
  });

  describe("PullRequestService.reapStaleClaims", () => {
    const pr = (
      prNumber: number,
      reviewState: "pending" | "in_progress" | "posted" | "approved",
      stamp: string,
      heartbeat: string | null = stamp,
    ) => ({
      accountId: DEFAULT_ACCOUNT_ID,
      repo: "app-vitals/shipwright",
      prNumber,
      reviewState,
      phase: "review" as const,
      claimedBy: "agent-a",
      claimedAt: stamp,
      heartbeatAt: heartbeat,
    });

    it("releases stale claims, regressing only pending/in_progress reviewState (#1016)", async () => {
      await prisma.pullRequest.createMany({
        data: [
          pr(1, "pending", STALE),
          pr(2, "in_progress", STALE),
          pr(3, "posted", STALE),
          pr(4, "approved", STALE, null),
          pr(5, "in_progress", FRESH),
        ],
      });
      const service = new PullRequestService(prisma, FixedClock(NOW));
      expect(await service.reapStaleClaims(SYSTEM_PRINCIPAL, CUTOFF)).toBe(4);

      const rows = await prisma.pullRequest.findMany({
        orderBy: { prNumber: "asc" },
      });
      expect(rows.map((r) => r.reviewState)).toEqual([
        "pending",
        "pending",
        "posted",
        "approved",
        "in_progress",
      ]);
      for (const r of rows.slice(0, 4)) {
        expect(r.claimedBy).toBeNull();
        expect(r.claimedAt).toBeNull();
        expect(r.heartbeatAt).toBeNull();
        expect(r.phase).toBeNull();
      }
      expect(rows[4]?.claimedBy).toBe("agent-a");
      expect(await service.reapStaleClaims(SYSTEM_PRINCIPAL, CUTOFF)).toBe(0);
    });

    it("rejects a non-system principal", async () => {
      const service = new PullRequestService(prisma, FixedClock(NOW));
      await expect(
        (async () => service.reapStaleClaims(AGENT, CUTOFF))(),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  describe("SessionService retention methods", () => {
    const ACCOUNT_B = "account-b";

    it("listUnarchived returns only non-archived sessions across accounts", async () => {
      await prisma.session.createMany({
        data: [
          { accountId: DEFAULT_ACCOUNT_ID, slug: "open-a" },
          { accountId: ACCOUNT_B, slug: "open-b" },
          {
            accountId: DEFAULT_ACCOUNT_ID,
            slug: "gone",
            archivedAt: NOW,
            archivedBy: "system",
          },
        ],
      });
      const service = new SessionService(prisma, FixedClock(NOW));
      const rows = await service.listUnarchived(SYSTEM_PRINCIPAL);
      expect(rows.map((r) => r.slug).sort()).toEqual(["open-a", "open-b"]);
    });

    it("listTasksForSession is keyed by slug AND account", async () => {
      await prisma.task.createMany({
        data: [
          {
            accountId: DEFAULT_ACCOUNT_ID,
            title: "a",
            status: "pending",
            session: "shared",
          },
          {
            accountId: ACCOUNT_B,
            title: "b",
            status: "pending",
            session: "shared",
          },
          {
            accountId: DEFAULT_ACCOUNT_ID,
            title: "c",
            status: "pending",
            session: "other",
          },
        ],
      });
      const service = new SessionService(prisma, FixedClock(NOW));
      const tasks = await service.listTasksForSession(
        SYSTEM_PRINCIPAL,
        DEFAULT_ACCOUNT_ID,
        "shared",
      );
      expect(tasks.map((t) => t.title)).toEqual(["a"]);
    });

    it("archive stamps archivedAt/archivedBy on only the keyed session", async () => {
      await prisma.session.createMany({
        data: [
          { accountId: DEFAULT_ACCOUNT_ID, slug: "s" },
          { accountId: ACCOUNT_B, slug: "s" },
        ],
      });
      const service = new SessionService(prisma, FixedClock(NOW));
      const archived = await service.archive(
        SYSTEM_PRINCIPAL,
        DEFAULT_ACCOUNT_ID,
        "s",
        NOW,
      );
      expect(archived.archivedAt?.toISOString()).toBe(AT);
      expect(archived.archivedBy).toBe("system");
      const other = await prisma.session.findUniqueOrThrow({
        where: { accountId_slug: { accountId: ACCOUNT_B, slug: "s" } },
      });
      expect(other.archivedAt).toBeNull();
    });

    it("rejects a non-system principal on every method", async () => {
      const service = new SessionService(prisma, FixedClock(NOW));
      await expect(service.listUnarchived(AGENT)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      await expect(
        service.listTasksForSession(AGENT, DEFAULT_ACCOUNT_ID, "s"),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        service.archive(AGENT, DEFAULT_ACCOUNT_ID, "s", NOW),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });
  });
});
