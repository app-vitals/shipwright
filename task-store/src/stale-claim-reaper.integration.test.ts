/**
 * task-store/src/stale-claim-reaper.integration.test.ts
 *
 * Integration tests for StaleClaimReaper against a real Postgres DB. Verifies
 * the phase/reviewState-aware reap semantics end to end (raw SQL CASE + WHERE
 * behaviour that the unit tests can only assert on as SQL text).
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl.ts";
import { FixedClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { StaleClaimReaper } from "./stale-claim-reaper.ts";
import { NO_PROGRESS_SKIP_REASON, TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createPrismaClient(TEST_DB as string);
}

// Import the real shared constant rather than a hardcoded literal so this
// test tracks any future bump to DEFAULT_CLAUDE_TIMEOUT_MS automatically.
const DEFAULT_TTL_MS = DEFAULT_CLAIM_TTL_MS;

function makeReaper(prisma: PrismaClient, now: Date): StaleClaimReaper {
  const clock = FixedClock(now);
  return new StaleClaimReaper(
    new TaskService(prisma, clock),
    new PullRequestService(prisma, clock),
    clock,
  );
}

describeOrSkip("StaleClaimReaper Task reaping (integration)", () => {
  const NOW = new Date("2026-09-01T12:00:00.000Z");
  const STALE = new Date(
    NOW.getTime() - DEFAULT_TTL_MS - 5 * 60_000,
  ).toISOString();
  const FRESH = new Date(NOW.getTime() - 60_000).toISOString();

  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = makePrisma();
    // TaskEvent's FK is ON DELETE RESTRICT (TCS-1.1) — clear event rows
    // before their parent Task rows, in case another test file sharing
    // TEST_DB left rows behind. reap() also touches PullRequest in the same
    // pass, so clear that table (and its FK-restricted event rows) too —
    // otherwise a stray PullRequest row left by the sibling describe block
    // below would inflate this suite's `reaped` count.
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  it("(TCS-1.3) reaps a stale in_progress task and writes the expected TaskEvent rows", async () => {
    const staleTask = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "stale-in-progress-task",
        status: "in_progress",
        claimedBy: "agent-stale",
        claimedAt: STALE,
        heartbeatAt: STALE,
        startedAt: STALE,
      },
    });

    const freshTask = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "fresh-in-progress-task",
        status: "in_progress",
        claimedBy: "agent-fresh",
        claimedAt: FRESH,
        heartbeatAt: FRESH,
        startedAt: FRESH,
      },
    });

    const reaper = makeReaper(prisma, NOW);
    const reaped = await reaper.reap();

    expect(reaped).toBe(1);

    const row = await prisma.task.findUnique({ where: { id: staleTask.id } });
    expect(row).not.toBeNull();
    expect(row?.status).toBe("pending");
    expect(row?.claimedBy).toBeNull();
    expect(row?.claimedAt).toBeNull();
    expect(row?.heartbeatAt).toBeNull();
    expect(row?.startedAt).toBeNull();
    // SRB-1.1: the reap also feeds the reason-aware skip-streak counter with
    // the fixed reason "dispatch:no-progress" — this task's first-ever skip
    // starts a new streak at 1, well under SKIP_BLOCK_THRESHOLD.
    expect(row?.skipCount).toBe(1);
    expect(row?.lastSkipReason).toBe("dispatch:no-progress");
    expect(row?.lastSkippedAt).toBe(NOW.toISOString());

    // The fresh control is untouched.
    const freshRow = await prisma.task.findUnique({
      where: { id: freshTask.id },
    });
    expect(freshRow?.status).toBe("in_progress");
    expect(freshRow?.claimedBy).toBe("agent-fresh");

    const events = await prisma.taskEvent.findMany({
      where: { taskId: staleTask.id },
      orderBy: { field: "asc" },
    });

    // status/claimedBy/claimedAt/startedAt are audited fields that changed
    // from the claim-reset, and skipCount/lastSkippedAt/lastSkipReason are
    // audited fields that changed from the SRB-1.1 skip-tracking follow-up
    // (this task had never been skipped before, so its first
    // dispatch:no-progress reap starts a new streak); heartbeatAt is excluded
    // from the audit trail (matches computeTaskTransitionDiff's
    // TASK_AUDITED_FIELDS allowlist and every other TaskEvent-writing call
    // site in this codebase — see claim()'s TCS-1.1 integration test for the
    // identical exclusion).
    const byField = Object.fromEntries(events.map((e) => [e.field, e]));
    expect(Object.keys(byField).sort()).toEqual(
      [
        "claimedAt",
        "claimedBy",
        "lastSkipReason",
        "lastSkippedAt",
        "skipCount",
        "startedAt",
        "status",
      ].sort(),
    );

    expect(byField.status.oldValue).toBe("in_progress");
    expect(byField.status.newValue).toBe("pending");
    expect(byField.status.method).toBe("reap");
    expect(byField.status.actor).toBeNull();

    expect(byField.claimedBy.oldValue).toBe("agent-stale");
    expect(byField.claimedBy.newValue).toBeNull();
    expect(byField.claimedBy.method).toBe("reap");
    expect(byField.claimedBy.actor).toBeNull();

    expect(byField.claimedAt.oldValue).toBe(STALE);
    expect(byField.claimedAt.newValue).toBeNull();

    expect(byField.startedAt.oldValue).toBe(STALE);
    expect(byField.startedAt.newValue).toBeNull();

    expect(byField.skipCount.oldValue).toBe("0");
    expect(byField.skipCount.newValue).toBe("1");

    expect(byField.lastSkipReason.oldValue).toBeNull();
    expect(byField.lastSkipReason.newValue).toBe("dispatch:no-progress");

    // No heartbeatAt row, even though heartbeatAt was nulled on the Task row.
    expect(byField.heartbeatAt).toBeUndefined();

    // All rows from this reap share the same `at` stamp.
    const atValues = new Set(events.map((e) => e.at));
    expect(atValues.size).toBe(1);

    // The fresh, untouched task produced no events at all.
    const freshEvents = await prisma.taskEvent.findMany({
      where: { taskId: freshTask.id },
    });
    expect(freshEvents).toHaveLength(0);
  });

  it("(TCS-1.3) reaps 0 tasks and writes 0 TaskEvent rows when nothing is stale", async () => {
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "fresh-task",
        status: "in_progress",
        claimedBy: "agent-fresh",
        claimedAt: FRESH,
        heartbeatAt: FRESH,
      },
    });

    const reaper = makeReaper(prisma, NOW);
    const reaped = await reaper.reap();

    expect(reaped).toBe(0);
    const events = await prisma.taskEvent.findMany();
    expect(events).toHaveLength(0);
  });

  it("(SRB-1.1) three consecutive stale-claim reaps of the same task auto-block it", async () => {
    const task = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "repeatedly-stale-task",
        status: "in_progress",
        claimedBy: "agent-stale",
        claimedAt: STALE,
        heartbeatAt: STALE,
        startedAt: STALE,
      },
    });

    const reaper = makeReaper(prisma, NOW);

    // First reap: starts the dispatch:no-progress streak at 1, back to pending.
    expect(await reaper.reap()).toBe(1);
    let row = await prisma.task.findUnique({ where: { id: task.id } });
    expect(row?.status).toBe("pending");
    expect(row?.skipCount).toBe(1);
    expect(row?.lastSkipReason).toBe("dispatch:no-progress");

    // Simulate a second claim that also times out (a real agent re-claims
    // the pending task, then never heartbeats): flip back to in_progress
    // with a stale heartbeat/claimedAt, independent of the reap mechanism.
    await prisma.task.update({
      where: { id: task.id },
      data: {
        status: "in_progress",
        claimedBy: "agent-stale-2",
        claimedAt: STALE,
        heartbeatAt: STALE,
        startedAt: STALE,
      },
    });
    expect(await reaper.reap()).toBe(1);
    row = await prisma.task.findUnique({ where: { id: task.id } });
    expect(row?.status).toBe("pending");
    expect(row?.skipCount).toBe(2);
    expect(row?.lastSkipReason).toBe("dispatch:no-progress");

    // Third consecutive stale claim, same reason — crosses the threshold.
    await prisma.task.update({
      where: { id: task.id },
      data: {
        status: "in_progress",
        claimedBy: "agent-stale-3",
        claimedAt: STALE,
        heartbeatAt: STALE,
        startedAt: STALE,
      },
    });
    expect(await reaper.reap()).toBe(1);
    row = await prisma.task.findUnique({ where: { id: task.id } });
    expect(row?.skipCount).toBe(3);
    expect(row?.status).toBe("blocked");
    expect(row?.hitl).not.toBe(true);
    expect(row?.blockedReason).toContain("3");
    expect(row?.blockedReason).toContain("dispatch:no-progress");
  });

  it("alternating reaps and no-progress dispatch skips share one streak and auto-block at 3", async () => {
    const task = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "alternating-no-progress-task",
        status: "in_progress",
        claimedBy: "agent-stale",
        claimedAt: STALE,
        heartbeatAt: STALE,
        startedAt: STALE,
      },
    });
    const reaper = makeReaper(prisma, NOW);
    const service = new TaskService(prisma);

    // 1: reap
    expect(await reaper.reap()).toBe(1);
    // 2: a no-progress dispatch (what the loop records) continues the streak
    await service.recordSkip(
      SYSTEM_PRINCIPAL,
      task.id,
      NO_PROGRESS_SKIP_REASON,
    );
    let row = await prisma.task.findUnique({ where: { id: task.id } });
    expect(row?.skipCount).toBe(2);
    expect(row?.status).toBe("pending");

    // 3: another reap crosses the threshold
    await prisma.task.update({
      where: { id: task.id },
      data: {
        status: "in_progress",
        claimedBy: "agent-stale-2",
        claimedAt: STALE,
        heartbeatAt: STALE,
        startedAt: STALE,
      },
    });
    expect(await reaper.reap()).toBe(1);
    row = await prisma.task.findUnique({ where: { id: task.id } });
    expect(row?.skipCount).toBe(3);
    expect(row?.status).toBe("blocked");
    expect(row?.blockedReason).toContain(NO_PROGRESS_SKIP_REASON);
  });
});

describeOrSkip("StaleClaimReaper PR reaping (integration)", () => {
  const NOW = new Date("2026-07-10T12:00:00.000Z");
  // Well past the TTL window → stale; comfortably within it → fresh.
  const STALE = new Date(
    NOW.getTime() - DEFAULT_TTL_MS - 5 * 60_000,
  ).toISOString();
  const FRESH = new Date(NOW.getTime() - 60_000).toISOString();

  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = makePrisma();
    // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
    // rows before their parent PullRequest rows, in case another test file
    // sharing TEST_DB left rows behind. reap() also touches Task in the same
    // pass (TCS-1.3), so clear that table too for the same reason as the
    // sibling Task-reaping describe block above.
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  it("releases stale claims, regressing only pending/in_progress reviewState and preserving posted/approved", async () => {
    // Four stale-claimed rows, one per reviewState, plus a fresh-claimed control.
    await prisma.pullRequest.createMany({
      data: [
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2001,
          reviewState: "pending",
          phase: "review",
          claimedBy: "agent-stale",
          claimedAt: STALE,
          heartbeatAt: STALE,
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2002,
          reviewState: "in_progress",
          phase: "review",
          claimedBy: "agent-stale",
          claimedAt: STALE,
          heartbeatAt: STALE,
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2003,
          reviewState: "posted",
          phase: "review",
          claimedBy: "agent-stale",
          claimedAt: STALE,
          heartbeatAt: STALE,
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2004,
          reviewState: "approved",
          phase: "review",
          claimedBy: "agent-stale",
          claimedAt: STALE,
          heartbeatAt: STALE,
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2005,
          reviewState: "in_progress",
          phase: "review",
          claimedBy: "agent-fresh",
          claimedAt: FRESH,
          heartbeatAt: FRESH,
        },
      ],
    });

    const reaper = makeReaper(prisma, NOW);
    const reaped = await reaper.reap();

    // Four stale PRs reaped; the fresh control is not.
    expect(reaped).toBe(4);

    const byNumber = async (prNumber: number) => {
      const row = await prisma.pullRequest.findUnique({
        where: {
          accountId_repo_prNumber: {
            accountId: DEFAULT_ACCOUNT_ID,
            repo: "app-vitals/shipwright",
            prNumber,
          },
        },
      });
      if (!row) throw new Error(`expected PR ${prNumber} to exist`);
      return row;
    };

    // pending + in_progress → regressed to pending, claim released.
    for (const prNumber of [2001, 2002]) {
      const row = await byNumber(prNumber);
      expect(row.reviewState).toBe("pending");
      expect(row.claimedBy).toBeNull();
      expect(row.claimedAt).toBeNull();
      expect(row.heartbeatAt).toBeNull();
      expect(row.phase).toBeNull();
    }

    // posted → reviewState preserved, claim released.
    const posted = await byNumber(2003);
    expect(posted.reviewState).toBe("posted");
    expect(posted.claimedBy).toBeNull();
    expect(posted.claimedAt).toBeNull();
    expect(posted.heartbeatAt).toBeNull();
    expect(posted.phase).toBeNull();

    // approved → reviewState preserved, claim released.
    const approved = await byNumber(2004);
    expect(approved.reviewState).toBe("approved");
    expect(approved.claimedBy).toBeNull();
    expect(approved.claimedAt).toBeNull();
    expect(approved.heartbeatAt).toBeNull();
    expect(approved.phase).toBeNull();

    // Fresh control → completely untouched.
    const fresh = await byNumber(2005);
    expect(fresh.reviewState).toBe("in_progress");
    expect(fresh.claimedBy).toBe("agent-fresh");
    expect(fresh.claimedAt).toBe(FRESH);
    expect(fresh.heartbeatAt).toBe(FRESH);
    expect(fresh.phase).toBe("review");
  });
});
