/**
 * task-store/src/block-episode-reason-source.integration.test.ts
 *
 * Real-database tests for how each block reason arrived (block-reasons 5.1):
 * `reasonSource` and `startedMethod` on the episode, in each mode of
 * SHIPWRIGHT_BLOCK_REASON_REQUIRED. No mode refuses a write. Requires
 * DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import type { BlockReasonRequiredMode } from "./block-episode.ts";
import { createBlockEpisodeRecorder } from "./block-episode-recorder.ts";
import { BlockEpisodeService } from "./block-episode-service.ts";
import { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl.ts";
import { FixedClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { DocumentService } from "./document-service.ts";
import type { Prisma } from "./index.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import {
  PullRequestService,
  parsePrPatchInput,
} from "./pull-request-service.ts";
import { SessionPlanService } from "./session-plan-service.ts";
import { StaleClaimReaper } from "./stale-claim-reaper.ts";
import { NO_PROGRESS_SKIP_REASON, TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const NOW = new Date("2026-09-01T12:00:00.000Z");
const STALE = new Date(
  NOW.getTime() - DEFAULT_CLAIM_TTL_MS - 5 * 60_000,
).toISOString();
const account = { accountOverride: DEFAULT_ACCOUNT_ID };
const miss = {
  phase: "dev-task" as const,
  outcome: "miss" as const,
  missing: ["shipwright:spec-compliance-reviewer"],
  mode: "enforce" as const,
};

describeOrSkip("block reason source (integration)", () => {
  let prisma: PrismaClient;
  let episodes: BlockEpisodeService;

  async function clean() {
    await prisma.blockEpisode.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.planDocument.deleteMany();
    await prisma.session.deleteMany();
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    episodes = new BlockEpisodeService(prisma);
    await clean();
  });
  afterEach(async () => {
    await clean();
    await prisma.$disconnect();
  });

  /** Services as main.ts wires them; `mode` undefined is the unset switch. */
  function wire(mode?: BlockReasonRequiredMode) {
    const recorder = createBlockEpisodeRecorder(prisma, mode);
    const prs = new PullRequestService(
      prisma,
      FixedClock(NOW),
      undefined,
      recorder.pr,
    );
    const tasks = new TaskService(
      prisma,
      FixedClock(NOW),
      undefined,
      prs,
      undefined,
      recorder.task,
    );
    return { prs, tasks };
  }

  const seedTask = (id: string, extra: Record<string, unknown> = {}) =>
    prisma.task.create({
      data: {
        id,
        accountId: DEFAULT_ACCOUNT_ID,
        title: id,
        status: "pending",
        repo: "org/r",
        ...extra,
      },
    });

  const seedPr = (prNumber: number, extra: Record<string, unknown> = {}) =>
    prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "org/r",
        prNumber,
        ...extra,
      },
    });

  const newTask = (id: string, extra: Record<string, unknown> = {}) =>
    ({
      id,
      title: id,
      repo: "org/r",
      status: "blocked",
      ...extra,
    }) as unknown as Prisma.TaskCreateInput;

  /** [reasonSource, startedMethod] of the subject's only episode. */
  async function arrived(kind: "task" | "pull_request", id: string) {
    const all = await episodes.listForSubject(DEFAULT_ACCOUNT_ID, kind, id);
    expect(all).toHaveLength(1);
    return [all[0]?.reasonSource, all[0]?.startedMethod];
  }
  const taskArrived = (id: string) => arrived("task", id);
  const prArrived = (id: string) => arrived("pull_request", id);

  /**
   * Run every path that opens an episode. Returns what each episode stored, and
   * asserts no write was refused.
   */
  async function everyPath(mode?: BlockReasonRequiredMode) {
    const { tasks, prs } = wire(mode);
    const out: Record<string, unknown[]> = {};

    await seedTask("PATCH-sent");
    await tasks.update(SYSTEM_PRINCIPAL, "PATCH-sent", {
      status: "blocked",
      blockedReason: "free text",
      blockedReasonCode: "needs_decision",
    });
    out.patchSent = await taskArrived("PATCH-sent");

    await seedTask("PATCH-blank");
    await tasks.update(SYSTEM_PRINCIPAL, "PATCH-blank", { status: "blocked" });
    out.patchBlank = await taskArrived("PATCH-blank");

    await seedTask("FAIL-parsed");
    await tasks.fail(SYSTEM_PRINCIPAL, "FAIL-parsed", "pr_creation_failed");
    out.failParsed = await taskArrived("FAIL-parsed");

    await seedTask("FAIL-unmatched");
    await tasks.fail(SYSTEM_PRINCIPAL, "FAIL-unmatched", "the sky is green");
    out.failUnmatched = await taskArrived("FAIL-unmatched");

    await seedTask("FAIL-sent");
    await tasks.fail(SYSTEM_PRINCIPAL, "FAIL-sent", undefined, "policy_guard");
    out.failSent = await taskArrived("FAIL-sent");

    // A code left on the record by an earlier block is not sent by this write.
    await seedTask("FAIL-leftover", {
      blockedReason: "old text",
      blockedReasonCode: "needs_decision",
    });
    await tasks.fail(SYSTEM_PRINCIPAL, "FAIL-leftover", "pr_creation_failed");
    out.failLeftover = await taskArrived("FAIL-leftover");

    await tasks.create(
      SYSTEM_PRINCIPAL,
      newTask("CREATE-sent", { blockedReasonCode: "needs_decision" }),
      account,
    );
    out.createSent = await taskArrived("CREATE-sent");

    await tasks.bulk(
      SYSTEM_PRINCIPAL,
      [newTask("BULK-parsed", { blockedReason: "pr_creation_failed" })],
      undefined,
      account,
    );
    out.bulkParsed = await taskArrived("BULK-parsed");

    await new SessionPlanService(
      prisma,
      tasks,
      new DocumentService(prisma),
    ).plan(
      {
        session: "reason-plan",
        accountId: DEFAULT_ACCOUNT_ID,
        holder: "h",
        plan: { repo: "org/r", path: "planning/x/PLAN.md" },
        tasks: [newTask("PLAN-missing")],
        specs: [],
      },
      SYSTEM_PRINCIPAL,
    );
    out.planMissing = await taskArrived("PLAN-missing");

    await seedTask("SKIP-task");
    for (let i = 0; i < 3; i++) {
      await tasks.recordSkip(SYSTEM_PRINCIPAL, "SKIP-task", "nothing to do");
    }
    out.taskSkip = await taskArrived("SKIP-task");

    await seedTask("REAP-task", {
      status: "in_progress",
      claimedBy: "agent-a",
      claimedAt: STALE,
      heartbeatAt: STALE,
      skipCount: 2,
      lastSkipReason: NO_PROGRESS_SKIP_REASON,
    });
    expect(await new StaleClaimReaper(tasks, prs, FixedClock(NOW)).reap()).toBe(
      1,
    );
    out.reap = await taskArrived("REAP-task");

    await seedTask("GATE-task", { pr: 30, status: "pr_open" });
    const gatedPr = await seedPr(30);
    await tasks.recordGate(SYSTEM_PRINCIPAL, "GATE-task", miss, "agent-a");
    await tasks.recordGate(SYSTEM_PRINCIPAL, "GATE-task", miss, "agent-a");
    out.taskGate = await taskArrived("GATE-task");
    out.taskGatePr = await prArrived(gatedPr.id);

    const routeGatePr = await seedPr(31, { blockedReasonCode: "policy_guard" });
    await prs.recordGate(SYSTEM_PRINCIPAL, routeGatePr.id, miss, "agent-a");
    out.prGate = await prArrived(routeGatePr.id);

    const sentPr = await seedPr(32);
    await prs.update(
      SYSTEM_PRINCIPAL,
      sentPr.id,
      parsePrPatchInput({ blocked: true, reasonCode: "needs_decision" }),
    );
    out.prPatchSent = await prArrived(sentPr.id);

    const leftoverPr = await seedPr(33, {
      blockedReason: "old text",
      blockedReasonCode: "needs_decision",
    });
    await prs.update(SYSTEM_PRINCIPAL, leftoverPr.id, { blocked: true });
    out.prPatchLeftover = await prArrived(leftoverPr.id);

    const streakPr = await seedPr(34, { blockedReasonCode: "needs_decision" });
    for (let i = 0; i < 3; i++) {
      await prs.patch(SYSTEM_PRINCIPAL, streakPr.id, undefined, "build:abc");
    }
    out.prCiStreak = await prArrived(streakPr.id);

    const skipPr = await seedPr(35);
    for (let i = 0; i < 3; i++) {
      await prs.recordSkip(SYSTEM_PRINCIPAL, skipPr.id);
    }
    out.prSkip = await prArrived(skipPr.id);

    return out;
  }

  const REPORT = {
    patchSent: ["sent", "update"],
    patchBlank: ["missing", "update"],
    failParsed: ["parsed", "fail"],
    failUnmatched: ["missing", "fail"],
    failSent: ["sent", "fail"],
    failLeftover: ["parsed", "fail"],
    createSent: ["sent", "create"],
    bulkParsed: ["parsed", "create"],
    planMissing: ["missing", "create"],
    taskSkip: ["parsed", "recordSkip"],
    reap: ["parsed", "reap"],
    taskGate: ["parsed", "recordGate"],
    taskGatePr: ["parsed", "recordGate"],
    prGate: ["parsed", "recordGate"],
    prPatchSent: ["sent", "update"],
    prPatchLeftover: ["missing", "update"],
    prCiStreak: ["parsed", "patch"],
    prSkip: ["parsed", "recordSkip"],
  };

  it("report: stores the source and method on every path", async () => {
    expect(await everyPath("report")).toEqual(REPORT);
  });

  it("unset behaves as report", async () => {
    expect(await everyPath()).toEqual(REPORT);
  });

  it("off: stores no source, keeps the method, refuses nothing", async () => {
    expect(await everyPath("off")).toEqual(
      Object.fromEntries(
        Object.entries(REPORT).map(([k, [, method]]) => [k, [null, method]]),
      ),
    );
  });
});
