/**
 * task-store/src/routes/sessions.read.integration.test.ts
 *
 * Integration tests (real Postgres) for GET /sessions/{slug}: the per-status
 * `taskCounts` and the merged-only Perfect PR verdict (`prs`). Requires
 * DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { createStandaloneAccountLookup } from "../account-lookup.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import type { Clock } from "../clock.ts";
import { DEFAULT_ACCOUNT_ID } from "../default-account.ts";
import { DocumentService } from "../document-service.ts";
import { createPrismaClient, type PrismaClient } from "../prisma-client.ts";
import { PullRequestService } from "../pull-request-service.ts";
import { SessionPlanService } from "../session-plan-service.ts";
import { SessionService } from "../session-service.ts";
import { TaskService } from "../task-service.ts";
import { TEST_PRINCIPAL } from "../test-principal.ts";
import { createSessionsRoutes } from "./sessions.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const NOW = new Date("2026-11-19T12:00:00.000Z");
const clock: Clock = { now: () => NOW };
const SLUG = "read-session";
const REPO = "org/repo";
// More than the 30-day "held" window before NOW.
const OLD_MERGE = "2026-09-01T00:00:00.000Z";

describeOrSkip("GET /sessions/{slug} (integration)", () => {
  let prisma: PrismaClient;
  let tasks: TaskService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    tasks = new TaskService(prisma, clock);
    await prisma.ciCheckResult.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  async function read() {
    const prService = new PullRequestService(prisma, clock);
    const sessions = new SessionService(
      prisma,
      clock,
      (pairs) => prService.lookupBlockedPrNumbers(pairs),
      undefined,
      (accountId, refs) => prService.lookupSessionPrVerdicts(accountId, refs),
    );
    const planner = new SessionPlanService(
      prisma,
      tasks,
      new DocumentService(prisma),
      clock,
    );
    const parent = new OpenAPIHono<TaskStoreAuthEnv>();
    parent.use("*", async (c, next) => {
      c.set("agentId", null);
      c.set("repos", null);
      c.set("accountId", null);
      c.set("scopeDegraded", false);
      await next();
    });
    parent.route(
      "/",
      createSessionsRoutes(sessions, planner, {
        accountLookup: createStandaloneAccountLookup(DEFAULT_ACCOUNT_ID),
      }),
    );
    const res = await parent.request(`/${SLUG}`);
    expect(res.status).toBe(200);
    // biome-ignore lint/suspicious/noExplicitAny: test reads loose JSON
    return (await res.json()) as any;
  }

  async function task(
    id: string,
    status: "pending" | "done" | "cancelled" | "in_progress",
    extra: { repo?: string; pr?: number } = {},
  ) {
    await tasks.create(
      TEST_PRINCIPAL,
      {
        id,
        title: id,
        status,
        session: SLUG,
        ...extra,
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
  }

  async function pr(
    prNumber: number,
    over: Record<string, unknown> = {},
  ): Promise<void> {
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: REPO,
        prNumber,
        ...over,
      },
    });
  }

  it("taskCounts splits every status, not just open/closed", async () => {
    await task("a", "pending");
    await task("b", "pending");
    await task("c", "in_progress");
    await task("d", "done");
    await task("e", "cancelled");

    const body = await read();

    expect(body.taskCounts).toEqual({
      pending: 2,
      in_progress: 1,
      done: 1,
      cancelled: 1,
    });
    // The existing open/closed split is untouched.
    expect(body.counts.total).toBe(5);
  });

  it("returns the verdict for merged PRs only and empties it otherwise", async () => {
    await task("t1", "done", { repo: REPO, pr: 1 });
    await task("t2", "done", { repo: REPO, pr: 2 });
    await task("t3", "pending", { repo: REPO, pr: 3 });
    await pr(1, {
      state: "merged",
      mergedAt: OLD_MERGE,
      verdictOutcome: "perfect",
      ciCheckedAt: OLD_MERGE,
      ciBaseRed: false,
      humanChangeRequests: 0,
    });
    await pr(2, {
      state: "merged",
      mergedAt: OLD_MERGE,
      verdictOutcome: "missed",
      verdictMissedParts: ["ci", "review"],
    });
    // A verdict stamped on a PR that is not merged must not surface.
    await pr(3, {
      state: "open",
      verdictOutcome: "perfect",
      verdictMissedParts: ["ci"],
    });

    const body = await read();
    const byNumber = Object.fromEntries(
      // biome-ignore lint/suspicious/noExplicitAny: loose JSON
      body.prs.map((p: any) => [p.prNumber, p]),
    );

    expect(byNumber[1]).toMatchObject({
      repo: REPO,
      state: "merged",
      perfectPr: "perfect",
      strictPerfect: true,
      missedParts: [],
    });
    expect(byNumber[2]).toMatchObject({
      perfectPr: "missed",
      strictPerfect: false,
      missedParts: ["ci", "review"],
    });
    expect(byNumber[3]).toMatchObject({
      state: "open",
      perfectPr: null,
      strictPerfect: null,
      missedParts: [],
    });
  });

  it("links a PR by its stored taskId when the task has no repo/pr", async () => {
    await task("linked-by-id", "done");
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "org/other",
        prNumber: 77,
        taskId: "linked-by-id",
        state: "merged",
        mergedAt: OLD_MERGE,
        verdictOutcome: "missed",
        verdictMissedParts: ["ci"],
      },
    });

    const body = await read();

    expect(body.prs).toHaveLength(1);
    expect(body.prs[0]).toMatchObject({
      repo: "org/other",
      prNumber: 77,
      state: "merged",
      perfectPr: "missed",
      strictPerfect: false,
      missedParts: ["ci"],
    });
  });

  it("does not surface another account's PR with the same repo and number", async () => {
    await task("t1", "done", { repo: REPO, pr: 1 });
    await pr(1, {
      state: "merged",
      mergedAt: OLD_MERGE,
      verdictOutcome: "perfect",
    });
    await prisma.pullRequest.create({
      data: {
        accountId: "other-account",
        repo: REPO,
        prNumber: 1,
        state: "merged",
        mergedAt: OLD_MERGE,
        verdictOutcome: "missed",
        verdictMissedParts: ["ci"],
      },
    });

    const body = await read();

    expect(body.prs).toHaveLength(1);
    expect(body.prs[0]).toMatchObject({
      perfectPr: "perfect",
      missedParts: [],
    });
  });

  it("returns an empty prs list for a session with no linked PRs", async () => {
    await task("solo", "pending");
    const body = await read();
    expect(body.prs).toEqual([]);
  });
});
