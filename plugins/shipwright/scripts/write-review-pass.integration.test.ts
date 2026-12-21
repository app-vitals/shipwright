/**
 * write-review-pass.ts against a real task-store app (real Postgres): the CLI's
 * request is served by createTaskStoreApp over a local Bun.serve.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "../../../task-store/src/access-policy.ts";
import { createTaskStoreApp } from "../../../task-store/src/app.ts";
import { DEFAULT_ACCOUNT_ID } from "../../../task-store/src/default-account.ts";
import {
  createPrismaClient,
  type PrismaClient,
} from "../../../task-store/src/prisma-client.ts";
import { PullRequestService } from "../../../task-store/src/pull-request-service.ts";
import { ReviewPassService } from "../../../task-store/src/review-pass-service.ts";
import { SessionService } from "../../../task-store/src/session-service.ts";
import { TaskService } from "../../../task-store/src/task-service.ts";
import { TaskTokenService } from "../../../task-store/src/token-service.ts";
import { readPluginVersion } from "./stamp";
import { writeReviewPass } from "./write-review-pass";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;
const CR = "shipwright:code-reviewer";

describeOrSkip("write-review-pass (integration)", () => {
  let prisma: PrismaClient;
  let prId: string;
  let token: string;
  let server: ReturnType<typeof Bun.serve>;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.reviewFinding.deleteMany();
    await prisma.reviewerOutcome.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.taskToken.deleteMany();
    token = (
      await new TaskTokenService(prisma).create(SYSTEM_PRINCIPAL, "wrp-admin")
    ).rawToken;
    prId = (
      await prisma.pullRequest.create({
        data: { accountId: DEFAULT_ACCOUNT_ID, repo: "org/r", prNumber: 7 },
      })
    ).id;
    const app = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService: new TaskTokenService(prisma),
      sessionService: new SessionService(prisma),
      pullRequestService: new PullRequestService(prisma),
      reviewPassService: new ReviewPassService(prisma),
    });
    server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
  });
  afterEach(async () => {
    server.stop(true);
    await prisma.$disconnect();
  });

  const env = () => ({
    SHIPWRIGHT_TASK_STORE_URL: `http://localhost:${server.port}`,
    SHIPWRIGHT_TASK_STORE_TOKEN: token,
    PR_RECORD_ID: prId,
    ANTHROPIC_MODEL: "claude-test",
  });
  const input = {
    commitSha: "sha-1",
    verdict: "COMMENT" as const,
    reviewers: [CR],
    verifierRan: false,
    findings: [
      { title: "t", file: "a.ts", line: 3, sources: [CR], posted: true },
    ],
    postedComments: [{ id: 9, path: "a.ts", line: 3 }],
    siblingMode: "available",
    scan: { status: "clean", reason: "none", durationMs: 42 },
  };

  it("stores the stamped pass with sibling mode and scan fields", async () => {
    const r = await writeReviewPass({
      input,
      env: env(),
      fetchFn: (url, init) => fetch(url, init),
    });
    expect(r.ok).toBe(true);
    expect(r.line).toBe(
      `Review pass recorded for PR record ${prId} (HTTP 201)`,
    );
    const rows = await prisma.reviewerOutcome.findMany();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.pluginVersion).toBe(
      readPluginVersion(`${import.meta.dir}/..`) ?? null,
    );
    expect(row?.stampModel).toBe("claude-test");
    expect(row?.siblingMode).toBe("available");
    expect(row?.privateScanStatus).toBe("clean");
    expect(row?.privateScanReason).toBe("none");
    expect(await prisma.reviewFinding.count()).toBe(1);
  });

  it("a wrong token surfaces the status code as a warning", async () => {
    const r = await writeReviewPass({
      input,
      env: { ...env(), SHIPWRIGHT_TASK_STORE_TOKEN: "nope" },
      fetchFn: (url, init) => fetch(url, init),
    });
    expect(r.ok).toBe(false);
    expect(r.line).toMatch(/returned HTTP 40[13]$/);
  });
});
