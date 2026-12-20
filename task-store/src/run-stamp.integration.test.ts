import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
/**
 * task-store/src/run-stamp.integration.test.ts
 *
 * Integration tests (real Postgres) for the plugin stamp (`pluginVersion`,
 * `stampModel`) on the three run records: the review pass
 * (ReviewerOutcome rows, pass level), the dev-task hand-off (Task) and the
 * patch record (PullRequest). First stamp wins; a write without a stamp stores
 * null and never fails.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "./app.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import type { ReviewPassInput } from "./review-pass.ts";
import { ReviewPassService } from "./review-pass-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const STAMP_A = { pluginVersion: "1.2.3", stampModel: "model-a" };
const STAMP_B = { pluginVersion: "9.9.9", stampModel: "model-b" };

function pass(extra: Partial<ReviewPassInput> = {}): ReviewPassInput {
  return {
    commitSha: "sha-1",
    verdict: "COMMENT",
    totalFindings: 0,
    outcomes: [
      {
        reviewerType: "a:one",
        returnedCount: 0,
        survivedCount: 0,
        postedCount: 0,
      },
      {
        reviewerType: "b:two",
        returnedCount: 0,
        survivedCount: 0,
        postedCount: 0,
      },
    ],
    findings: [],
    ...extra,
  };
}

describeOrSkip("run stamp (integration)", () => {
  let prisma: PrismaClient;
  let prId: string;
  let ADMIN: string;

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
    ADMIN = (
      await new TaskTokenService(prisma).create(SYSTEM_PRINCIPAL, "stamp-admin")
    ).rawToken;
    prId = (
      await prisma.pullRequest.create({
        data: { accountId: DEFAULT_ACCOUNT_ID, repo: "org/r", prNumber: 7 },
      })
    ).id;
  });
  afterEach(async () => {
    await prisma.$disconnect();
  });

  function app() {
    return createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService: new TaskTokenService(prisma),
      sessionService: new SessionService(prisma),
      pullRequestService: new PullRequestService(prisma),
      reviewPassService: new ReviewPassService(prisma),
    });
  }
  const call = (method: string, path: string, body: unknown) =>
    app().request(path, {
      method,
      headers: {
        Authorization: `Bearer ${ADMIN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

  describe("review pass", () => {
    it("stores the stamp on every outcome row and the pass", async () => {
      const res = await call("POST", `/prs/${prId}/review-passes`, {
        ...pass(),
        ...STAMP_A,
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.pluginVersion).toBe("1.2.3");
      expect(body.stampModel).toBe("model-a");
      const rows = await prisma.reviewerOutcome.findMany();
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect([r.pluginVersion, r.stampModel]).toEqual(["1.2.3", "model-a"]);
      }
    });

    it("stores nulls without a stamp", async () => {
      const res = await call("POST", `/prs/${prId}/review-passes`, pass());
      expect(res.status).toBe(201);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.pluginVersion).toBeNull();
      expect(body.stampModel).toBeNull();
      const rows = await prisma.reviewerOutcome.findMany();
      for (const r of rows) {
        expect([r.pluginVersion, r.stampModel]).toEqual([null, null]);
      }
    });

    it("first write wins when the pass is re-sent", async () => {
      await call("POST", `/prs/${prId}/review-passes`, {
        ...pass(),
        ...STAMP_A,
      });
      const again = await call("POST", `/prs/${prId}/review-passes`, {
        ...pass(),
        ...STAMP_B,
      });
      expect(again.status).toBe(200);
      const rows = await prisma.reviewerOutcome.findMany();
      for (const r of rows) {
        expect([r.pluginVersion, r.stampModel]).toEqual(["1.2.3", "model-a"]);
      }
      // A resend with no stamp keeps it too.
      await call("POST", `/prs/${prId}/review-passes`, pass());
      const kept = await prisma.reviewerOutcome.findMany();
      for (const r of kept) expect(r.pluginVersion).toBe("1.2.3");
    });

    it("a later stamp fills an unstamped pass; a new commit is stamped on its own", async () => {
      await call("POST", `/prs/${prId}/review-passes`, pass());
      await call("POST", `/prs/${prId}/review-passes`, {
        ...pass(),
        ...STAMP_A,
      });
      await call("POST", `/prs/${prId}/review-passes`, {
        ...pass({ commitSha: "sha-2" }),
        ...STAMP_B,
      });
      const s1 = await prisma.reviewerOutcome.findMany({
        where: { passKey: "commit:sha-1" },
      });
      const s2 = await prisma.reviewerOutcome.findMany({
        where: { passKey: "commit:sha-2" },
      });
      expect(s1.every((r) => r.pluginVersion === "1.2.3")).toBe(true);
      expect(s2.every((r) => r.pluginVersion === "9.9.9")).toBe(true);
    });

    it("rejects a non-string stamp with 400", async () => {
      const res = await call("POST", `/prs/${prId}/review-passes`, {
        ...pass(),
        pluginVersion: 5,
      });
      expect(res.status).toBe(400);
    });
  });

  describe("dev-task hand-off (Task)", () => {
    async function mkTask(id: string) {
      await prisma.task.create({
        data: {
          id,
          accountId: DEFAULT_ACCOUNT_ID,
          title: id,
          status: "in_progress",
        },
      });
    }

    it("stores the stamp sent with the hand-off PATCH", async () => {
      await mkTask("t1");
      const res = await call("PATCH", "/tasks/t1", {
        status: "pr_open",
        pr: 5,
        repo: "org/r",
        model: "sonnet",
        ...STAMP_A,
      });
      expect(res.status).toBe(200);
      const t = await prisma.task.findUniqueOrThrow({ where: { id: "t1" } });
      expect([t.pluginVersion, t.stampModel, t.model]).toEqual([
        "1.2.3",
        "model-a",
        "sonnet",
      ]);
    });

    it("stores null without a stamp", async () => {
      await mkTask("t2");
      await call("PATCH", "/tasks/t2", { status: "pr_open" });
      const t = await prisma.task.findUniqueOrThrow({ where: { id: "t2" } });
      expect([t.pluginVersion, t.stampModel]).toEqual([null, null]);
    });

    it("first write wins, and the rest of the PATCH still applies", async () => {
      await mkTask("t3");
      await call("PATCH", "/tasks/t3", { ...STAMP_A });
      const res = await call("PATCH", "/tasks/t3", {
        ...STAMP_B,
        ciGateResult: "passed",
      });
      expect(res.status).toBe(200);
      const t = await prisma.task.findUniqueOrThrow({ where: { id: "t3" } });
      expect([t.pluginVersion, t.stampModel, t.ciGateResult]).toEqual([
        "1.2.3",
        "model-a",
        "passed",
      ]);
    });

    it("a malformed stamp is ignored, named in ignoredFields, and never fails the hand-off", async () => {
      await mkTask("t4");
      const res = await call("PATCH", "/tasks/t4", {
        pluginVersion: 5,
        ciGateResult: "passed",
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ignoredFields?: { field: string }[];
      };
      expect(body.ignoredFields?.map((f) => f.field)).toEqual([
        "pluginVersion",
      ]);
      const t = await prisma.task.findUniqueOrThrow({ where: { id: "t4" } });
      expect([t.pluginVersion, t.ciGateResult]).toEqual([null, "passed"]);
    });
  });

  describe("patch record (PullRequest)", () => {
    it("stores the stamp on the patch cycle", async () => {
      const res = await call("POST", `/prs/${prId}/patch`, {
        commitSha: "c1",
        ...STAMP_A,
      });
      expect(res.status).toBe(200);
      const pr = await prisma.pullRequest.findUniqueOrThrow({
        where: { id: prId },
      });
      expect([pr.patchPluginVersion, pr.patchStampModel]).toEqual([
        "1.2.3",
        "model-a",
      ]);
      expect(pr.patchCycles).toBe(1);
    });

    it("stores null without a stamp", async () => {
      await call("POST", `/prs/${prId}/patch`, { commitSha: "c1" });
      const pr = await prisma.pullRequest.findUniqueOrThrow({
        where: { id: prId },
      });
      expect([pr.patchPluginVersion, pr.patchStampModel]).toEqual([null, null]);
    });

    it("first write wins across patch cycles", async () => {
      await call("POST", `/prs/${prId}/patch`, { commitSha: "c1", ...STAMP_A });
      const res = await call("POST", `/prs/${prId}/patch`, {
        commitSha: "c2",
        ...STAMP_B,
      });
      expect(res.status).toBe(200);
      const pr = await prisma.pullRequest.findUniqueOrThrow({
        where: { id: prId },
      });
      expect([pr.patchPluginVersion, pr.patchStampModel]).toEqual([
        "1.2.3",
        "model-a",
      ]);
      expect(pr.patchCycles).toBe(2);
    });

    it("a malformed stamp is ignored and never fails the patch", async () => {
      const res = await call("POST", `/prs/${prId}/patch`, {
        commitSha: "c1",
        pluginVersion: 5,
      });
      expect(res.status).toBe(200);
      const pr = await prisma.pullRequest.findUniqueOrThrow({
        where: { id: prId },
      });
      expect(pr.patchPluginVersion).toBeNull();
      expect(pr.patchCycles).toBe(1);
    });
  });
});
