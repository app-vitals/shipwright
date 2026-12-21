/**
 * task-store/src/verification-check-service.integration.test.ts
 *
 * Integration tests (real Postgres) for VerificationCheckService repo/account
 * scoping (SSP-6.10): the parent existence checks and the repo+checkName
 * history read must not leak or accept rows across repos or accounts.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import {
  type VerificationCheckScope,
  VerificationCheckService,
} from "./verification-check-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO_A = "app-vitals/shipwright";
const REPO_B = "other-org/other-repo";

const scopeA: VerificationCheckScope = {
  agentId: "test-agent",
  repos: [REPO_A],
  accountId: "acct-a",
};

describeOrSkip("VerificationCheckService scoping (integration)", () => {
  let prisma: PrismaClient;
  let service: VerificationCheckService;
  let taskA: string;
  let taskOtherRepo: string;
  let taskOtherAccount: string;
  let prA: string;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new VerificationCheckService(prisma);
    await prisma.verificationCheck.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.task.deleteMany();

    taskA = (
      await prisma.task.create({
        data: {
          title: "a",
          status: "pending",
          repo: REPO_A,
          accountId: "acct-a",
        },
      })
    ).id;
    taskOtherRepo = (
      await prisma.task.create({
        data: {
          title: "b",
          status: "pending",
          repo: REPO_B,
          accountId: "acct-a",
        },
      })
    ).id;
    taskOtherAccount = (
      await prisma.task.create({
        data: {
          title: "c",
          status: "pending",
          repo: REPO_A,
          accountId: "acct-b",
        },
      })
    ).id;
    prA = (
      await prisma.pullRequest.create({
        data: { repo: REPO_A, prNumber: 6100, accountId: "acct-a" },
      })
    ).id;
  });

  afterEach(async () => {
    // VerificationCheck FKs are ON DELETE RESTRICT — leave nothing behind that
    // would block other integration files' task/pullRequest deleteMany().
    await prisma.verificationCheck.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.$disconnect();
  });

  const base = {
    repo: REPO_A,
    checkName: "unit",
    status: "ran_passed" as const,
  };

  it("record() stamps the parent's accountId and persists in scope", async () => {
    const task = await service.record({ ...base, taskId: taskA }, scopeA);
    expect(task.accountId).toBe("acct-a");
    const pr = await service.record({ ...base, prId: prA }, scopeA);
    expect(pr.accountId).toBe("acct-a");
  });

  it("record() rejects an out-of-scope repo (403) and out-of-scope parents (404) without writing", async () => {
    await expect(
      service.record({ ...base, repo: REPO_B, taskId: taskA }, scopeA),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      service.record({ ...base, taskId: taskOtherRepo }, scopeA),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.record({ ...base, taskId: taskOtherAccount }, scopeA),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await prisma.verificationCheck.count()).toBe(0);
  });

  it("listForTask()/listForPr() 404 for out-of-scope parents", async () => {
    await expect(
      service.listForTask(taskOtherRepo, {}, scopeA),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.listForTask(taskOtherAccount, {}, scopeA),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.listForPr(
        prA,
        {},
        { agentId: "test-agent", repos: [], accountId: "acct-a" },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.listForPr(
        prA,
        {},
        { agentId: "test-agent", repos: [REPO_A], accountId: "acct-b" },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("listByRepoAndCheck() only returns the caller's account and in-scope repos", async () => {
    // Unscoped (admin) writes land in each parent's own account.
    await service.record({ ...base, taskId: taskA }, SYSTEM_PRINCIPAL);
    await service.record(
      { ...base, taskId: taskOtherAccount },
      SYSTEM_PRINCIPAL,
    );
    await service.record(
      { ...base, repo: REPO_B, taskId: taskOtherRepo },
      SYSTEM_PRINCIPAL,
    );

    const mine = await service.listByRepoAndCheck(REPO_A, "unit", {}, scopeA);
    expect(mine.total).toBe(1);
    expect(mine.checks[0]?.taskId).toBe(taskA);

    const outOfScopeRepo = await service.listByRepoAndCheck(
      REPO_B,
      "unit",
      {},
      scopeA,
    );
    expect(outOfScopeRepo).toEqual({ checks: [], total: 0 });

    // Admin: unrestricted, optionally narrowed by account.
    const all = await service.listByRepoAndCheck(
      REPO_A,
      "unit",
      undefined,
      SYSTEM_PRINCIPAL,
    );
    expect(all.total).toBe(2);
    const narrowed = await service.listByRepoAndCheck(
      REPO_A,
      "unit",
      {},
      { agentId: null, repos: null, accountId: "acct-b" },
    );
    expect(narrowed.checks.map((c) => c.taskId)).toEqual([taskOtherAccount]);
  });

  it("listSince() returns every in-scope parent's checks at or after since, oldest first", async () => {
    const at = (d: string) => `2026-09-0${d}T00:00:00.000Z`;
    await service.record(
      { ...base, taskId: taskA, at: at("1") },
      SYSTEM_PRINCIPAL,
    );
    await service.record(
      { ...base, taskId: taskA, at: at("5") },
      SYSTEM_PRINCIPAL,
    );
    await service.record({ ...base, prId: prA, at: at("3") }, SYSTEM_PRINCIPAL);
    await service.record(
      { ...base, taskId: taskOtherAccount, at: at("6") },
      SYSTEM_PRINCIPAL,
    );
    await service.record(
      {
        ...base,
        repo: REPO_B,
        taskId: taskOtherRepo,
        at: at("4"),
      },
      SYSTEM_PRINCIPAL,
    );

    const since = "2026-09-02T00:00:00Z";
    const mine = await service.listSince(since, {}, scopeA);
    expect(mine.checks.map((c) => c.at)).toEqual([at("3"), at("5")]);
    expect(mine.total).toBe(2);

    // Admin: every account and repo, optionally narrowed by account.
    const all = await service.listSince(since, undefined, SYSTEM_PRINCIPAL);
    expect(all.checks.map((c) => c.at)).toEqual([
      at("3"),
      at("4"),
      at("5"),
      at("6"),
    ]);
    const narrowed = await service.listSince(
      since,
      {},
      { agentId: null, repos: null, accountId: "acct-b" },
    );
    expect(narrowed.checks.map((c) => c.taskId)).toEqual([taskOtherAccount]);

    // Pages follow nextCursor without repeats.
    const first = await service.listSince(
      since,
      { limit: 3 },
      SYSTEM_PRINCIPAL,
    );
    const second = await service.listSince(
      since,
      {
        limit: 3,
        cursor: first.nextCursor ?? undefined,
      },
      SYSTEM_PRINCIPAL,
    );
    expect([...first.checks, ...second.checks].map((c) => c.at)).toEqual(
      all.checks.map((c) => c.at),
    );
    expect(second.nextCursor ?? null).toBeNull();

    expect(
      await service.listSince(
        since,
        {},
        { agentId: "test-agent", repos: [], accountId: "acct-a" },
      ),
    ).toEqual({ checks: [], total: 0 });
  });

  describe("summary", () => {
    const FROM = "2026-12-01T00:00:00.000Z";
    const TO = "2026-12-08T00:00:00.000Z";

    async function seed(
      accountId: string,
      repo: string,
      checkName: string,
      status: "ran_passed" | "ran_failed" | "skipped" | "timed_out",
      at: string,
    ) {
      await prisma.verificationCheck.create({
        data: { accountId, taskId: null, repo, checkName, status, at },
      });
    }

    it("counts by check name and status, scoped by account, repo and range", async () => {
      const inRange = "2026-12-03T10:00:00.000Z";
      await seed("acct-a", REPO_A, "unit", "ran_passed", inRange);
      await seed("acct-a", REPO_A, "unit", "ran_passed", inRange);
      await seed("acct-a", REPO_A, "unit", "ran_failed", inRange);
      await seed("acct-a", REPO_A, "lint", "skipped", FROM); // inclusive
      await seed("acct-a", REPO_A, "lint", "skipped", TO); // exclusive
      await seed(
        "acct-a",
        REPO_A,
        "lint",
        "skipped",
        "2026-11-30T23:59:59.999Z",
      );
      await seed("acct-a", REPO_B, "unit", "ran_passed", inRange);
      await seed("acct-b", REPO_A, "unit", "ran_passed", inRange);

      const a = await service.summary({ from: FROM, to: TO }, scopeA);
      expect(a.checks).toEqual([
        { checkName: "lint", status: "skipped", count: 1 },
        { checkName: "unit", status: "ran_failed", count: 1 },
        { checkName: "unit", status: "ran_passed", count: 2 },
      ]);

      const b = await service.summary(
        { from: FROM, to: TO },
        { agentId: "test-agent", repos: [REPO_A], accountId: "acct-b" },
      );
      expect(b.checks).toEqual([
        { checkName: "unit", status: "ran_passed", count: 1 },
      ]);

      // Admin without ?accountId= sees every account and repo.
      const all = await service.summary(
        { from: FROM, to: TO },
        { agentId: null, repos: null, accountId: null },
      );
      expect(
        all.checks.find(
          (r) => r.checkName === "unit" && r.status === "ran_passed",
        )?.count,
      ).toBe(4);

      // Empty repo scope = zero access.
      const none = await service.summary(
        { from: FROM, to: TO },
        { agentId: "test-agent", repos: [], accountId: "acct-a" },
      );
      expect(none.checks).toEqual([]);
    });

    it("rejects malformed and inverted ranges", async () => {
      await expect(
        service.summary({ from: "nope", to: TO }, scopeA),
      ).rejects.toThrow(BadRequestError);
      await expect(
        service.summary({ from: TO, to: FROM }, scopeA),
      ).rejects.toThrow(BadRequestError);
    });
  });
});

describeOrSkip("VerificationCheckService latest=true (integration)", () => {
  let prisma: PrismaClient;
  let service: VerificationCheckService;
  let taskA: string;
  let taskB: string;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new VerificationCheckService(prisma);
    await prisma.verificationCheck.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    taskA = (
      await prisma.task.create({
        data: {
          title: "a",
          status: "pending",
          repo: REPO_A,
          accountId: "acct-a",
        },
      })
    ).id;
    taskB = (
      await prisma.task.create({
        data: {
          title: "b",
          status: "pending",
          repo: REPO_A,
          accountId: "acct-a",
        },
      })
    ).id;
  });

  afterEach(async () => {
    await prisma.verificationCheck.deleteMany();
    await prisma.task.deleteMany();
    await prisma.$disconnect();
  });

  const rec = (
    taskId: string,
    checkName: string,
    day: string,
    status: "ran_passed" | "ran_failed" = "ran_passed",
  ) =>
    service.record(
      {
        taskId,
        repo: REPO_A,
        checkName,
        status,
        at: `2026-09-0${day}T00:00:00.000Z`,
      },
      SYSTEM_PRINCIPAL,
    );

  it("listForTask({ latest }) returns one row per checkName, the most recent, sorted by name", async () => {
    await rec(taskA, "unit", "1", "ran_failed");
    await rec(taskA, "lint", "2");
    const newest = await rec(taskA, "unit", "3");
    await rec(taskB, "unit", "5");

    const all = await service.listForTask(taskA, {}, scopeA);
    expect(all.checks).toHaveLength(3);

    const latest = await service.listForTask(taskA, { latest: true }, scopeA);
    expect(latest.checks.map((c) => c.checkName)).toEqual(["lint", "unit"]);
    expect(latest.checks[1]?.id).toBe(newest.id);
    expect(latest.total).toBe(2);
    expect(latest.nextCursor ?? null).toBeNull();
  });

  it("latest ignores limit so every name is returned", async () => {
    for (const n of ["a", "b", "c"]) await rec(taskA, n, "1");
    const r = await service.listForTask(
      taskA,
      { latest: true, limit: 1 },
      scopeA,
    );
    expect(r.checks.map((c) => c.checkName)).toEqual(["a", "b", "c"]);
  });

  it("listByRepoAndCheck({ latest }) returns the single newest row", async () => {
    await rec(taskA, "unit", "1");
    const newest = await rec(taskB, "unit", "4");
    const r = await service.listByRepoAndCheck(
      REPO_A,
      "unit",
      { latest: true },
      scopeA,
    );
    expect(r.checks.map((c) => c.id)).toEqual([newest.id]);
  });

  it("listSince({ latest }) reduces the window across tasks", async () => {
    await rec(taskA, "unit", "1");
    const a = await rec(taskA, "lint", "4");
    const b = await rec(taskB, "unit", "5");
    const r = await service.listSince(
      "2026-09-02T00:00:00Z",
      { latest: true },
      scopeA,
    );
    expect(r.checks.map((c) => c.id)).toEqual([a.id, b.id]);
  });
});
