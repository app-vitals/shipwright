/**
 * task-store/src/prs.expand.integration.test.ts
 *
 * GET /prs/:id?expand=task,ci,passes,events against a real Postgres DB: each
 * expansion, finding outcomes on pass findings, the bounded events list, the
 * unchanged base response, and scoping (out-of-scope and other-account PRs
 * are the same masked 404, expansions never carry another account's rows).
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { MAX_EXPAND_EVENTS } from "./pr-expansion.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { ReviewPassService } from "./review-pass-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "org/expand";
const OTHER_ACCOUNT = "other-account";

describeOrSkip("GET /prs/:id?expand (integration)", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createTaskStoreApp>;
  let adminHeaders: Record<string, string>;

  async function seedPr(
    prNumber: number,
    over: Record<string, unknown> = {},
    repo = REPO,
    accountId = DEFAULT_ACCOUNT_ID,
  ) {
    return prisma.pullRequest.create({
      data: { accountId, repo, prNumber, state: "open", ...over },
    });
  }

  async function seedTask(
    over: Record<string, unknown> = {},
    accountId = DEFAULT_ACCOUNT_ID,
  ) {
    return prisma.task.create({
      data: {
        accountId,
        title: "Linked task",
        status: "pr_open",
        repo: REPO,
        ...over,
      },
    });
  }

  async function seedPass(prId: string, accountId = DEFAULT_ACCOUNT_ID) {
    await prisma.reviewerOutcome.create({
      data: {
        accountId,
        prRecordId: prId,
        repo: REPO,
        passKey: "commit:abc",
        commitSha: "abc",
        reviewerType: "code",
        returnedCount: 2,
        survivedCount: 2,
        postedCount: 1,
        verdict: "COMMENT",
        totalFindings: 2,
      },
    });
    const common = {
      accountId,
      prRecordId: prId,
      repo: REPO,
      passKey: "commit:abc",
      commitSha: "abc",
      reviewers: ["code"],
      verification: "verified" as const,
      title: "t",
    };
    await prisma.reviewFinding.create({
      data: { ...common, position: 0, posted: false },
    });
    await prisma.reviewFinding.create({
      data: {
        ...common,
        position: 1,
        posted: true,
        threadId: "T1",
        commentId: "c1",
      },
    });
    await prisma.prFinding.create({
      data: {
        prRecordId: prId,
        ref: "thread:T1@1",
        disposition: "resolved",
        source: "patch",
        evidence: "fixed in abc",
        at: "2026-01-01T00:00:00.000Z",
      },
    });
  }

  async function get(id: string, qs = "", headers = adminHeaders) {
    return app.request(`/prs/${id}${qs}`, { headers });
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    for (const m of [
      "reviewFinding",
      "reviewerOutcome",
      "ciCheckResult",
      "prFinding",
      "pullRequestEvent",
      "pullRequest",
      "taskEvent",
      "task",
    ] as const) {
      await (
        prisma[m] as unknown as { deleteMany(): Promise<unknown> }
      ).deleteMany();
    }
    const tokenService = new TaskTokenService(prisma);
    const { SYSTEM_PRINCIPAL } = await import("./access-policy.ts");
    const raw = (await tokenService.create(SYSTEM_PRINCIPAL, "expand-it"))
      .rawToken;
    adminHeaders = { Authorization: `Bearer ${raw}` };
    app = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService,
      pullRequestService: new PullRequestService(prisma),
      sessionService: new SessionService(prisma),
      reviewPassService: new ReviewPassService(prisma),
    });
  });

  afterEach(async () => {
    // Leave no rows behind: sibling suites assume empty PR/task tables.
    for (const m of [
      "reviewFinding",
      "reviewerOutcome",
      "ciCheckResult",
      "prFinding",
      "pullRequestEvent",
      "pullRequest",
      "taskEvent",
      "task",
    ] as const) {
      await (
        prisma[m] as unknown as { deleteMany(): Promise<unknown> }
      ).deleteMany();
    }
    await prisma.$disconnect();
  });

  it("without expand the response has no expanded key and is unchanged", async () => {
    const pr = await seedPr(1);
    const res = await get(pr.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect("expanded" in body).toBe(false);
    const empty = await get(pr.id, "?expand=");
    expect("expanded" in ((await empty.json()) as object)).toBe(false);
  });

  it("expand=task returns the task linked by taskId, else by repo and PR number", async () => {
    const task = await seedTask({ pr: 2 });
    const byId = await seedPr(2, { taskId: task.id });
    const body = (await (await get(byId.id, "?expand=task")).json()) as {
      expanded: { task: { id: string; title: string } };
    };
    expect(body.expanded.task.id).toBe(task.id);

    const byRef = await seedPr(3);
    const t3 = await seedTask({ pr: 3, title: "By ref" });
    const b3 = (await (await get(byRef.id, "?expand=task")).json()) as {
      expanded: { task: { id: string } };
    };
    expect(b3.expanded.task.id).toBe(t3.id);

    const none = await seedPr(4);
    const b4 = (await (await get(none.id, "?expand=task")).json()) as {
      expanded: { task: unknown };
    };
    expect(b4.expanded.task).toBeNull();
  });

  it("expand=task does not pick up another account's task for the same repo and PR", async () => {
    const pr = await seedPr(5);
    await seedTask({ pr: 5, title: "Foreign" }, OTHER_ACCOUNT);
    const body = (await (await get(pr.id, "?expand=task")).json()) as {
      expanded: { task: unknown };
    };
    expect(body.expanded.task).toBeNull();
  });

  it("expand=ci returns the PR's CI results", async () => {
    const pr = await seedPr(6);
    await prisma.ciCheckResult.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        prRecordId: pr.id,
        repo: REPO,
        commitSha: "abc",
        workflowName: "CI",
        phase: "pre_merge",
        firstConclusion: "failure",
        finalConclusion: "success",
        attemptCount: 2,
        verdict: "flake",
        failedJobNames: [],
      },
    });
    const body = (await (await get(pr.id, "?expand=ci")).json()) as {
      expanded: { ci: Array<{ workflowName: string; verdict: string }> };
    };
    expect(body.expanded.ci).toHaveLength(1);
    expect(body.expanded.ci[0].workflowName).toBe("CI");
    expect(body.expanded.ci[0].verdict).toBe("flake");
  });

  it("expand=passes returns passes whose findings carry their outcome", async () => {
    const pr = await seedPr(7, { state: "merged" });
    await seedPass(pr.id);
    const body = (await (await get(pr.id, "?expand=passes")).json()) as {
      expanded: {
        passes: Array<{
          passKey: string;
          findings: Array<{ position: number; outcome: string }>;
        }>;
      };
    };
    expect(body.expanded.passes).toHaveLength(1);
    const byPos = Object.fromEntries(
      body.expanded.passes[0].findings.map((f) => [f.position, f.outcome]),
    );
    expect(byPos[0]).toBe("not posted");
    expect(byPos[1]).toBe("fixed");
  });

  it("expand=events returns events oldest first and flags truncation past the limit", async () => {
    const pr = await seedPr(8);
    const rows = Array.from({ length: MAX_EXPAND_EVENTS + 3 }, (_, i) => ({
      prRecordId: pr.id,
      field: "state",
      newValue: String(i),
      method: "test",
      at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    }));
    await prisma.pullRequestEvent.createMany({ data: rows });
    const body = (await (await get(pr.id, "?expand=events")).json()) as {
      expanded: {
        events: Array<{ newValue: string }>;
        eventsTruncated: boolean;
      };
    };
    expect(body.expanded.events).toHaveLength(MAX_EXPAND_EVENTS);
    expect(body.expanded.events[0].newValue).toBe("0");
    expect(body.expanded.eventsTruncated).toBe(true);

    const small = await seedPr(9);
    await prisma.pullRequestEvent.createMany({
      data: [
        {
          prRecordId: small.id,
          field: "state",
          method: "t",
          at: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const b = (await (await get(small.id, "?expand=events")).json()) as {
      expanded: { events: unknown[]; eventsTruncated: boolean };
    };
    expect(b.expanded.events).toHaveLength(1);
    expect(b.expanded.eventsTruncated).toBe(false);
  });

  it("expand=task,ci,passes,events returns all four in one response, only those asked for", async () => {
    const pr = await seedPr(10);
    await seedTask({ pr: 10 });
    await seedPass(pr.id);
    const all = (await (
      await get(pr.id, "?expand=task,ci,passes,events")
    ).json()) as { expanded: Record<string, unknown> };
    expect(Object.keys(all.expanded).sort()).toEqual([
      "ci",
      "events",
      "eventsTruncated",
      "passes",
      "task",
    ]);
    const one = (await (await get(pr.id, "?expand=ci")).json()) as {
      expanded: Record<string, unknown>;
    };
    expect(Object.keys(one.expanded)).toEqual(["ci"]);
  });

  it("an unknown expand value is a 400", async () => {
    const pr = await seedPr(11);
    expect((await get(pr.id, "?expand=task,bogus")).status).toBe(400);
  });

  it("scope: out-of-repo and other-account PRs are the same 404 with or without expand", async () => {
    const tokenService = new TaskTokenService(prisma);
    const { SYSTEM_PRINCIPAL } = await import("./access-policy.ts");
    const mine = await seedPr(12);
    const outOfRepo = await seedPr(13, {}, "org/elsewhere");
    const foreign = await seedPr(14, {}, REPO, OTHER_ACCOUNT);
    await seedPass(foreign.id, OTHER_ACCOUNT);

    const scoped = await tokenService.create(
      SYSTEM_PRINCIPAL,
      "scoped-agent",
      "agent-x",
    );
    const scopedApp = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService,
      pullRequestService: new PullRequestService(prisma),
      sessionService: new SessionService(prisma),
      reviewPassService: new ReviewPassService(prisma),
      scopeResolver: async () => ({
        repos: [REPO],
        accountId: DEFAULT_ACCOUNT_ID,
      }),
    });
    const h = { Authorization: `Bearer ${scoped.rawToken}` };
    const get = (id: string, qs = "", headers = h) =>
      scopedApp.request(`/prs/${id}${qs}`, { headers });
    const miss = await get("does-not-exist", "", h);
    for (const id of [outOfRepo.id, foreign.id]) {
      for (const qs of ["", "?expand=task,ci,passes,events"]) {
        const res = await get(id, qs, h);
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual(await miss.clone().json());
      }
    }
    expect((await get(mine.id, "?expand=passes", h)).status).toBe(200);
  });
});
