/**
 * task-store/src/pull-request.integration.test.ts
 *
 * Integration tests for the PullRequest model and PullRequestService against a
 * real Postgres DB.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { FixedClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { ConflictError, NotFoundError } from "./errors.ts";
import { claimNextPr, claimPr } from "./pr-claim-test-helpers.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createPrismaClient(TEST_DB as string);
}

describeOrSkip("PullRequest model (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = makePrisma();
    // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
    // rows before their parent PullRequest rows, since claim()/etc. write them.
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("inserts a PullRequest with all defaults", async () => {
    const created = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 42,
      },
    });

    const read = await prisma.pullRequest.findUnique({
      where: { id: created.id },
    });

    expect(read).not.toBeNull();
    if (!read) return;

    expect(read.repo).toBe("app-vitals/shipwright");
    expect(read.prNumber).toBe(42);
    expect(read.state).toBe("open");
    expect(read.reviewState).toBe("pending");
    expect(read.patchCycles).toBe(0);
    expect(read.staged).toBe(false);
    expect(read.commitSha).toBeNull();
    expect(read.reviewedCommitSha).toBeNull();
    expect(read.agentId).toBeNull();
    expect(read.reviewedAt).toBeNull();
    expect(read.patchedAt).toBeNull();
    expect(read.mergedAt).toBeNull();
    expect(read.claimedBy).toBeNull();
    expect(read.claimedAt).toBeNull();
    expect(read.heartbeatAt).toBeNull();
    expect(read.phase).toBeNull();
    expect(read.readyForReviewAt).toBeNull();
    expect(read.readyForPatchAt).toBeNull();
    expect(read.readyForMergeAt).toBeNull();
    expect(read.prCreatedAt).toBeNull();
    expect(read.createdAt).toBeInstanceOf(Date);
    expect(read.updatedAt).toBeInstanceOf(Date);
  });

  it("readyFor*At timestamps default to null on creation", async () => {
    const created = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 500,
      },
    });
    expect(created.readyForReviewAt).toBeNull();
    expect(created.readyForPatchAt).toBeNull();
    expect(created.readyForMergeAt).toBeNull();
    expect(created.phase).toBeNull();
  });

  it("COALESCE(readyForReviewAt, readyForPatchAt, readyForMergeAt) ordering returns oldest item first across mixed phases", async () => {
    // Insert PRs with different phase timestamps — oldest ready timestamp wins
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 601,
        phase: "patch",
        readyForPatchAt: "2026-07-01T02:00:00.000Z",
      },
    });
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 602,
        phase: "review",
        readyForReviewAt: "2026-07-01T01:00:00.000Z",
      },
    });
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 603,
        phase: "merge",
        readyForMergeAt: "2026-07-01T03:00:00.000Z",
      },
    });

    const rows = await prisma.$queryRaw<{ prNumber: number; ready: string }[]>`
      SELECT "prNumber",
             COALESCE("readyForReviewAt", "readyForPatchAt", "readyForMergeAt") AS ready
        FROM "PullRequest"
       WHERE "prNumber" IN (601, 602, 603)
       ORDER BY COALESCE("readyForReviewAt", "readyForPatchAt", "readyForMergeAt") ASC
    `;

    expect(rows).toHaveLength(3);
    expect(rows[0].prNumber).toBe(602); // earliest: readyForReviewAt 01:00
    expect(rows[1].prNumber).toBe(601); // middle:   readyForPatchAt  02:00
    expect(rows[2].prNumber).toBe(603); // latest:   readyForMergeAt 03:00
  });

  it("round-trips prCreatedAt", async () => {
    const prCreatedAt = "2026-06-15T08:30:00.000Z";

    const created = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 55,
        prCreatedAt,
      },
    });

    const read = await prisma.pullRequest.findUnique({
      where: { id: created.id },
    });

    expect(read).not.toBeNull();
    if (!read) return;

    expect(read.prCreatedAt).toBe(prCreatedAt);
  });

  it("round-trips reviewedCommitSha", async () => {
    const reviewedCommitSha = "abc123def456";

    const created = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 56,
        reviewedCommitSha,
      },
    });

    const read = await prisma.pullRequest.findUnique({
      where: { id: created.id },
    });

    expect(read).not.toBeNull();
    if (!read) return;

    expect(read.reviewedCommitSha).toBe(reviewedCommitSha);
  });

  it("rejects duplicate (repo, prNumber)", async () => {
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 99,
      },
    });

    let threw = false;
    try {
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 99,
        },
      });
    } catch {
      threw = true;
    }

    expect(threw).toBe(true);
  });
});

describeOrSkip("PullRequestService.claim() atomicity (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;

  beforeEach(async () => {
    prisma = makePrisma();
    service = new PullRequestService(prisma);
    // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
    // rows before their parent PullRequest rows, since claim()/etc. write them.
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("concurrent claims on same (repo, prNumber): one succeeds, one gets ConflictError", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 100;
    const commitSha = "abc123";

    // Race two simultaneous claim() calls against an empty table.
    const results = await Promise.allSettled([
      claimPr(
        service,
        repo,
        prNumber,
        commitSha,
        "agent-a",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      ),
      claimPr(
        service,
        repo,
        prNumber,
        commitSha,
        "agent-b",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      ),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    // Exactly one INSERT wins (status 201); the other hits the P2002 unique
    // constraint and the service maps it to ConflictError(409).
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);

    // The winning caller gets a 201 with an in_progress record.
    const winner = fulfilled[0];
    if (winner.status === "fulfilled") {
      expect(winner.value.status).toBe(201);
      expect(winner.value.record.repo).toBe(repo);
      expect(winner.value.record.prNumber).toBe(prNumber);
      expect(winner.value.record.reviewState).toBe("in_progress");
    }

    // The losing caller must reject with ConflictError, not a generic 500.
    const loser = rejected[0];
    if (loser.status === "rejected") {
      expect(loser.reason).toBeInstanceOf(ConflictError);
    }

    // Verify exactly one record in the DB
    const records = await prisma.pullRequest.findMany({
      where: { repo, prNumber },
    });
    expect(records).toHaveLength(1);
  });

  it("second claim with same commitSha on in_progress record returns ConflictError", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 200;
    const commitSha = "def456";

    // First claim — creates the record
    const first = await claimPr(
      service,
      repo,
      prNumber,
      commitSha,
      "agent-a",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(first.status).toBe(201);
    expect(first.record.reviewState).toBe("in_progress");

    // Second claim with same commitSha — should conflict (same sha + in_progress)
    let threw = false;
    try {
      await claimPr(
        service,
        repo,
        prNumber,
        commitSha,
        "agent-b",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  it("claim with different commitSha resets the record (200)", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 300;

    // First claim
    await claimPr(
      service,
      repo,
      prNumber,
      "sha-1",
      "agent-a",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );

    // Second claim with different sha — should reset (200)
    const second = await claimPr(
      service,
      repo,
      prNumber,
      "sha-2",
      "agent-b",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(second.status).toBe(200);
    expect(second.record.commitSha).toBe("sha-2");
    expect(second.record.claimedBy).toBe("agent-b");
    expect(second.record.reviewState).toBe("in_progress");
  });

  it("claim on pending record (same sha) resets to in_progress (200)", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 400;
    const commitSha = "sha-pending";

    // Create a record with same sha but pending state (simulating a released claim)
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo,
        prNumber,
        commitSha,
        reviewState: "pending",
      },
    });

    // Claim should succeed (200) even with same sha because reviewState is pending
    const result = await claimPr(
      service,
      repo,
      prNumber,
      commitSha,
      "agent-a",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(result.status).toBe(200);
    expect(result.record.reviewState).toBe("in_progress");
    expect(result.record.claimedBy).toBe("agent-a");
  });
});

// ─── Phase-aware claim() integration tests ────────────────────────────────────

describeOrSkip("PullRequestService.claim() phase support (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;

  beforeEach(async () => {
    prisma = makePrisma();
    service = new PullRequestService(prisma);
    // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
    // rows before their parent PullRequest rows, since claim()/etc. write them.
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("claim(phase=patch) does not reset reviewState — stays posted", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 700;
    const commitSha = "sha-patch";

    // Create a record that has reviewState=posted (review complete, waiting for patch)
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo,
        prNumber,
        commitSha,
        reviewState: "posted",
        phase: "review",
        claimedBy: null,
      },
    });

    // Claim with phase=patch — should NOT reset reviewState to pending/in_progress
    const result = await claimPr(
      service,
      repo,
      prNumber,
      commitSha,
      "agent-b",
      "patch",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(result.record.reviewState).toBe("posted");
    expect(result.record.phase).toBe("patch");
    expect(result.record.claimedBy).toBe("agent-b");
  });

  it.each([
    ["pending", 710],
    ["in_progress", 711],
    ["posted", 712],
    ["approved", 713],
  ] as const)(
    "claim(phase=patch) never mutates reviewState=%s",
    async (priorReviewState, prNumber) => {
      const repo = "app-vitals/shipwright";
      const commitSha = `sha-patch-${priorReviewState}`;

      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo,
          prNumber,
          commitSha,
          reviewState: priorReviewState,
          phase: "review",
          claimedBy: null,
        },
      });

      const result = await claimPr(
        service,
        repo,
        prNumber,
        commitSha,
        "agent-b",
        "patch",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );
      expect(result.record.reviewState).toBe(priorReviewState);
      expect(result.record.phase).toBe("patch");
    },
  );

  it("claim(phase=merge) sets phase=merge, readyForMergeAt if null, does not clear reviewState", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 701;
    const commitSha = "sha-merge";

    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo,
        prNumber,
        commitSha,
        reviewState: "approved",
        phase: "patch",
        claimedBy: null,
      },
    });

    const result = await claimPr(
      service,
      repo,
      prNumber,
      commitSha,
      "agent-c",
      "merge",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(result.record.phase).toBe("merge");
    expect(result.record.reviewState).toBe("approved");
    expect(result.record.readyForMergeAt).not.toBeNull();
  });

  it("claim(phase=review) sets phase=review and reviewState=in_progress", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 702;
    const commitSha = "sha-review";

    const result = await claimPr(
      service,
      repo,
      prNumber,
      commitSha,
      "agent-a",
      "review",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(result.status).toBe(201);
    expect(result.record.phase).toBe("review");
    expect(result.record.reviewState).toBe("in_progress");
  });

  it("claim(phase=review) stamps readyForReviewAt=now on record creation", async () => {
    const now = new Date("2026-07-01T12:00:00.000Z");
    const clock = FixedClock(now);
    const svc = new PullRequestService(prisma, clock);

    const repo = "app-vitals/shipwright";
    const prNumber = 704;
    const commitSha = "sha-review-created";

    const result = await claimPr(
      svc,
      repo,
      prNumber,
      commitSha,
      "agent-a",
      "review",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(result.status).toBe(201);
    expect(result.record.readyForReviewAt).toBe(now.toISOString());
  });

  it("claim(phase=patch) does not stamp readyForReviewAt on record creation", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 705;
    const commitSha = "sha-patch-created";

    const result = await claimPr(
      service,
      repo,
      prNumber,
      commitSha,
      "agent-a",
      "patch",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(result.status).toBe(201);
    expect(result.record.readyForReviewAt).toBeNull();
  });

  it("claim(phase=patch) conflict: 409 if same commitSha and phase=patch and already claimed", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 703;
    const commitSha = "sha-conflict-patch";
    const now = new Date().toISOString();

    // Create record already claimed for patch with fresh heartbeat
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo,
        prNumber,
        commitSha,
        reviewState: "posted",
        phase: "patch",
        claimedBy: "agent-x",
        claimedAt: now,
        heartbeatAt: now,
      },
    });

    let threw = false;
    try {
      await claimPr(
        service,
        repo,
        prNumber,
        commitSha,
        "agent-y",
        "patch",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );
    } catch (err) {
      threw = true;
      expect(err).toBeInstanceOf(ConflictError);
    }
    expect(threw).toBe(true);
  });

  it("claim(phase=review) at unchanged commitSha with reviewState=posted and claimedBy=null succeeds (idle re-claim / fresh-author-reply case)", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 706;
    const commitSha = "sha-idle-reclaim";

    // First claim creates the record and reviews it.
    const first = await claimPr(
      service,
      repo,
      prNumber,
      commitSha,
      "agent-a",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(first.status).toBe(201);

    // Simulate the review flow completing: reviewState -> posted, claim
    // released (mirrors complete()/release()'s real behavior — claimedBy,
    // claimedAt, heartbeatAt, and phase are all cleared).
    await service.complete(SYSTEM_PRINCIPAL, first.record.id);

    const idle = await prisma.pullRequest.findUnique({
      where: { id: first.record.id },
    });
    expect(idle?.reviewState).toBe("posted");
    expect(idle?.claimedBy).toBeNull();
    expect(idle?.phase).toBeNull();

    // A fresh-author-reply re-candidacy claim attempt at the SAME commitSha
    // for phase=review must succeed (200), not 409 — nobody actually holds
    // the claim, so the legacy guard must not block it.
    const result = await claimPr(
      service,
      repo,
      prNumber,
      commitSha,
      "agent-b",
      "review",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(result.status).toBe(200);
    expect(result.record.claimedBy).toBe("agent-b");
    expect(result.record.reviewState).toBe("in_progress");
    expect(result.record.phase).toBe("review");
  });
});

// ─── claim() prCreatedAt wiring ────────────────────────────────────────────────

describeOrSkip(
  "PullRequestService.claim() prCreatedAt wiring (integration)",
  () => {
    let prisma: PrismaClient;
    let service: PullRequestService;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new PullRequestService(prisma);
      // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
      // rows before their parent PullRequest rows, since claim()/etc. write them.
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    it("claim() sets prCreatedAt on first claim (record creation) when provided", async () => {
      const repo = "app-vitals/shipwright";
      const prNumber = 800;
      const prCreatedAt = "2026-01-01T00:00:00.000Z";

      const result = await claimPr(
        service,
        repo,
        prNumber,
        "sha-1",
        "agent-a",
        "review",
        prCreatedAt,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );

      expect(result.status).toBe(201);
      expect(result.record.prCreatedAt).toBe(prCreatedAt);
    });

    it("claim() leaves prCreatedAt null on record creation when not provided", async () => {
      const repo = "app-vitals/shipwright";
      const prNumber = 801;

      const result = await claimPr(
        service,
        repo,
        prNumber,
        "sha-1",
        "agent-a",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );

      expect(result.status).toBe(201);
      expect(result.record.prCreatedAt).toBeNull();
    });

    it("claim() never overwrites an existing prCreatedAt on subsequent claims (immutable)", async () => {
      const repo = "app-vitals/shipwright";
      const prNumber = 802;
      const originalPrCreatedAt = "2026-01-01T00:00:00.000Z";

      // First claim sets prCreatedAt.
      await claimPr(
        service,
        repo,
        prNumber,
        "sha-1",
        "agent-a",
        "review",
        originalPrCreatedAt,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );

      // Release so a new claim can proceed, then claim again with a different
      // sha and a different (bogus) prCreatedAt — it must not be applied since
      // the field is read-only once set.
      const releaseTarget = await prisma.pullRequest.findUnique({
        where: {
          accountId_repo_prNumber: {
            accountId: DEFAULT_ACCOUNT_ID,
            repo,
            prNumber,
          },
        },
      });
      if (!releaseTarget) throw new Error("expected record to exist");
      await service.release(SYSTEM_PRINCIPAL, releaseTarget.id);

      const second = await claimPr(
        service,
        repo,
        prNumber,
        "sha-2",
        "agent-b",
        "review",
        "2026-12-31T00:00:00.000Z",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );

      expect(second.status).toBe(200);
      expect(second.record.prCreatedAt).toBe(originalPrCreatedAt);
    });
  },
);

// ─── complete() sets readyForPatchAt ──────────────────────────────────────────

describeOrSkip(
  "PullRequestService.complete() readyForPatchAt (integration)",
  () => {
    let prisma: PrismaClient;
    let _service: PullRequestService;

    beforeEach(async () => {
      prisma = makePrisma();
      _service = new PullRequestService(prisma);
      // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
      // rows before their parent PullRequest rows, since claim()/etc. write them.
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    it("complete() sets readyForPatchAt=now alongside reviewState=posted", async () => {
      const now = new Date("2026-07-01T10:00:00.000Z");
      const clock = FixedClock(now);
      const svc = new PullRequestService(prisma, clock);

      const { record: created } = await claimPr(
        svc,
        "app-vitals/shipwright",
        800,
        "sha-complete",
        "agent-a",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );

      const completed = await svc.complete(SYSTEM_PRINCIPAL, created.id);
      expect(completed.reviewState).toBe("posted");
      expect(completed.reviewedAt).toBe(now.toISOString());
      expect(completed.readyForPatchAt).toBe(now.toISOString());
    });

    it("update() sets readyForMergeAt=now when reviewState transitions to approved and it is unset", async () => {
      const now = new Date("2026-07-01T11:00:00.000Z");
      const clock = FixedClock(now);
      const svc = new PullRequestService(prisma, clock);

      const { record: created } = await claimPr(
        svc,
        "app-vitals/shipwright",
        801,
        "sha-approve",
        "agent-a",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );
      expect(created.readyForMergeAt).toBeNull();

      const updated = await svc.update(SYSTEM_PRINCIPAL, created.id, {
        reviewState: "approved",
      });
      expect(updated.reviewState).toBe("approved");
      expect(updated.readyForMergeAt).toBe(now.toISOString());
    });

    it("update() does not overwrite readyForMergeAt if already set when approving", async () => {
      const now = new Date("2026-07-01T12:00:00.000Z");
      const clock = FixedClock(now);
      const svc = new PullRequestService(prisma, clock);

      const { record: created } = await claimPr(
        svc,
        "app-vitals/shipwright",
        802,
        "sha-approve-2",
        "agent-a",
        "merge",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );
      expect(created.readyForMergeAt).toBe(now.toISOString());

      const later = new Date("2026-07-01T13:00:00.000Z");
      const laterClock = FixedClock(later);
      const svcLater = new PullRequestService(prisma, laterClock);
      const updated = await svcLater.update(SYSTEM_PRINCIPAL, created.id, {
        reviewState: "approved",
      });
      expect(updated.readyForMergeAt).toBe(now.toISOString());
    });

    it("update() respects an explicitly provided readyForMergeAt when approving", async () => {
      const now = new Date("2026-07-01T14:00:00.000Z");
      const clock = FixedClock(now);
      const svc = new PullRequestService(prisma, clock);

      const { record: created } = await claimPr(
        svc,
        "app-vitals/shipwright",
        803,
        "sha-approve-3",
        "agent-a",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );
      expect(created.readyForMergeAt).toBeNull();

      const explicit = "2026-06-30T00:00:00.000Z";
      const updated = await svc.update(SYSTEM_PRINCIPAL, created.id, {
        reviewState: "approved",
        readyForMergeAt: explicit,
      });
      expect(updated.readyForMergeAt).toBe(explicit);
    });
  },
);

// ─── claimNext() integration tests ───────────────────────────────────────────

describeOrSkip("claimNextPr(PullRequestService, ) (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;

  beforeEach(async () => {
    prisma = makePrisma();
    service = new PullRequestService(prisma);
    // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
    // rows before their parent PullRequest rows, since claim()/etc. write them.
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("claimNext() returns null when active claim count >= maxConcurrent", async () => {
    const now = new Date();
    const freshHb = now.toISOString();

    // Create maxConcurrent=2 PRs already claimed by agent-a with fresh heartbeat
    await prisma.pullRequest.createMany({
      data: [
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 901,
          commitSha: "sha-a",
          reviewState: "in_progress",
          state: "open",
          claimedBy: "agent-a",
          claimedAt: freshHb,
          heartbeatAt: freshHb,
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 902,
          commitSha: "sha-b",
          reviewState: "in_progress",
          state: "open",
          claimedBy: "agent-a",
          claimedAt: freshHb,
          heartbeatAt: freshHb,
        },
      ],
    });

    // Also create an unclaimed PR that would normally be picked up
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 903,
        reviewState: "pending",
        state: "open",
      },
    });

    const result = await claimNextPr(service, "agent-a", 2);
    expect(result).toBeNull();
  });

  it("claimNext() returns oldest eligible PR by COALESCE timestamp ordering across phases", async () => {
    // PR 1: posted (ready for patch), readyForPatchAt=T+2
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 910,
        commitSha: "sha-patch",
        reviewState: "posted",
        state: "open",
        claimedBy: null,
        readyForPatchAt: "2026-07-01T02:00:00.000Z",
      },
    });

    // PR 2: pending (ready for review), readyForReviewAt=T+1 (oldest)
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 911,
        commitSha: "sha-review",
        reviewState: "pending",
        state: "open",
        claimedBy: null,
        readyForReviewAt: "2026-07-01T01:00:00.000Z",
      },
    });

    // PR 3: approved (ready for merge), readyForMergeAt=T+3
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 912,
        commitSha: "sha-merge",
        reviewState: "approved",
        state: "open",
        claimedBy: null,
        readyForMergeAt: "2026-07-01T03:00:00.000Z",
      },
    });

    // Should pick PR 911 (oldest COALESCE timestamp = readyForReviewAt T+1)
    const result = await claimNextPr(service, "agent-z", 5);
    expect(result).not.toBeNull();
    expect(result?.pr.prNumber).toBe(911);
    expect(result?.phase).toBe("review");
  });

  it("claimNext() determines phase from reviewState: pending→review, posted→patch, approved→merge", async () => {
    // Only one PR, posted
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 920,
        commitSha: "sha-phase",
        reviewState: "posted",
        state: "open",
        claimedBy: null,
        readyForPatchAt: "2026-07-01T01:00:00.000Z",
      },
    });

    const result = await claimNextPr(service, "agent-z", 5);
    expect(result).not.toBeNull();
    expect(result?.phase).toBe("patch");
    expect(result?.pr.phase).toBe("patch");
  });

  it("claimNext() claims an approved PR in phase=merge and stamps readyForMergeAt when null (MPD-3.5)", async () => {
    const now = new Date("2026-07-01T10:00:00.000Z");
    const svc = new PullRequestService(prisma, FixedClock(now));

    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 925,
        commitSha: "sha-approved",
        reviewState: "approved",
        state: "open",
        claimedBy: null,
        readyForMergeAt: null,
      },
    });

    const result = await claimNextPr(svc, "agent-z", 5);
    expect(result).not.toBeNull();
    expect(result?.phase).toBe("merge");
    expect(result?.pr.phase).toBe("merge");
    expect(result?.pr.readyForMergeAt).toBe(now.toISOString());
  });

  it("claimNext() sets readyForReviewAt=now on first claim (when null)", async () => {
    const now = new Date("2026-07-01T10:00:00.000Z");
    const clock = FixedClock(now);
    const svc = new PullRequestService(prisma, clock);

    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 930,
        reviewState: "pending",
        state: "open",
        claimedBy: null,
        readyForReviewAt: null,
      },
    });

    const result = await claimNextPr(svc, "agent-z", 5);
    expect(result).not.toBeNull();
    expect(result?.pr.readyForReviewAt).toBe(now.toISOString());
  });

  it("claimNext() returns null when no eligible PRs exist", async () => {
    // Only a closed PR — should not be picked up
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 940,
        reviewState: "pending",
        state: "closed",
        claimedBy: null,
      },
    });

    const result = await claimNextPr(service, "agent-z", 5);
    expect(result).toBeNull();
  });

  it("claimNext() skips PRs already claimed by others with fresh heartbeat", async () => {
    const now = new Date().toISOString();

    // PR claimed by someone else with fresh heartbeat
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 950,
        commitSha: "sha-claimed",
        reviewState: "pending",
        state: "open",
        claimedBy: "agent-other",
        claimedAt: now,
        heartbeatAt: now,
        readyForReviewAt: "2026-07-01T01:00:00.000Z",
      },
    });

    const result = await claimNextPr(service, "agent-a", 5);
    expect(result).toBeNull();
  });

  it("claimNext() with repos scope skips out-of-scope PRs and claims in-scope ones", async () => {
    // Out-of-scope PR is globally older (would win without SQL filter)
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/other-repo",
        prNumber: 1,
        commitSha: "sha-out",
        reviewState: "pending",
        state: "open",
        readyForReviewAt: "2026-07-01T00:00:00.000Z",
      },
    });

    // In-scope PR is newer
    const inScopePr = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 2,
        commitSha: "sha-in",
        reviewState: "pending",
        state: "open",
        readyForReviewAt: "2026-07-01T01:00:00.000Z",
      },
    });

    const result = await claimNextPr(service, "agent-scoped", 5, [
      "app-vitals/shipwright",
    ]);

    expect(result).not.toBeNull();
    expect(result?.pr.id).toBe(inScopePr.id);
    expect(result?.pr.repo).toBe("app-vitals/shipwright");
    expect(result?.phase).toBe("review");
  });
});

// ─── list() / get() (reads) ──────────────────────────────────────────────────

describeOrSkip("PullRequestService.list() and get() (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;

  beforeEach(async () => {
    prisma = makePrisma();
    service = new PullRequestService(prisma);
    // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
    // rows before their parent PullRequest rows, since claim()/etc. write them.
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("list() with no filters returns all PRs with pagination defaults", async () => {
    await prisma.pullRequest.createMany({
      data: [
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 1001,
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 1002,
        },
      ],
    });

    const result = await service.list(SYSTEM_PRINCIPAL);
    expect(result.total).toBe(2);
    expect(result.limit).toBe(50);
    expect(result.prs).toHaveLength(2);
  });

  it("list() filters by repo, prNumber, state, reviewState, and staged", async () => {
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1010,
        state: "open",
        reviewState: "pending",
        staged: true,
      },
    });
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/other-repo",
        prNumber: 1011,
        state: "closed",
        reviewState: "approved",
        staged: false,
      },
    });

    const byRepo = await service.list(SYSTEM_PRINCIPAL, {
      repo: "app-vitals/shipwright",
    });
    expect(byRepo.total).toBe(1);
    expect(byRepo.prs[0].prNumber).toBe(1010);

    const byPrNumber = await service.list(SYSTEM_PRINCIPAL, { prNumber: 1011 });
    expect(byPrNumber.total).toBe(1);
    expect(byPrNumber.prs[0].repo).toBe("app-vitals/other-repo");

    const byState = await service.list(SYSTEM_PRINCIPAL, { state: "closed" });
    expect(byState.total).toBe(1);
    expect(byState.prs[0].prNumber).toBe(1011);

    const byReviewState = await service.list(SYSTEM_PRINCIPAL, {
      reviewState: "approved",
    });
    expect(byReviewState.total).toBe(1);
    expect(byReviewState.prs[0].prNumber).toBe(1011);

    const byStaged = await service.list(SYSTEM_PRINCIPAL, { staged: true });
    expect(byStaged.total).toBe(1);
    expect(byStaged.prs[0].prNumber).toBe(1010);
  });

  it("list() filters by repo array, org, and combined repo-list + org", async () => {
    await prisma.pullRequest.createMany({
      data: [
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2001,
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/other-repo",
          prNumber: 2002,
        },
        { accountId: DEFAULT_ACCOUNT_ID, repo: "acme/widgets", prNumber: 2003 },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "other-org/thing",
          prNumber: 2004,
        },
      ],
    });

    const byRepoList = await service.list(SYSTEM_PRINCIPAL, {
      repo: ["app-vitals/shipwright", "acme/widgets"],
    });
    expect(byRepoList.total).toBe(2);
    expect(byRepoList.prs.map((pr) => pr.prNumber).sort()).toEqual([
      2001, 2003,
    ]);

    const byOrg = await service.list(SYSTEM_PRINCIPAL, { org: "app-vitals" });
    expect(byOrg.total).toBe(2);
    expect(byOrg.prs.map((pr) => pr.prNumber).sort()).toEqual([2001, 2002]);

    const combined = await service.list(SYSTEM_PRINCIPAL, {
      repo: ["app-vitals/shipwright", "acme/widgets"],
      org: "app-vitals",
    });
    expect(combined.total).toBe(1);
    expect(combined.prs[0].prNumber).toBe(2001);
  });

  it("list() respects limit and cursor for pagination", async () => {
    await prisma.pullRequest.createMany({
      data: [
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 1020,
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 1021,
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 1022,
        },
      ],
    });

    const page1 = await service.list(SYSTEM_PRINCIPAL, { limit: 2 });
    expect(page1.prs).toHaveLength(2);
    expect(page1.total).toBe(3);
    expect(page1.limit).toBe(2);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await service.list(SYSTEM_PRINCIPAL, {
      limit: 2,
      cursor: page1.nextCursor ?? undefined,
    });
    expect(page2.prs).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
  });

  it("get() returns the PR when it exists", async () => {
    const created = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1030,
      },
    });

    const found = await service.get(SYSTEM_PRINCIPAL, created.id);
    expect(found).not.toBeNull();
    expect(found?.id).toBe(created.id);
  });

  it("get() returns null when the PR does not exist", async () => {
    const found = await service.get(
      SYSTEM_PRINCIPAL,
      "00000000-0000-0000-0000-000000000000",
    );
    expect(found).toBeNull();
  });

  it("list({ ready: true }) returns only unclaimed PRs, excluding claimed ones", async () => {
    const claimed = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1040,
        claimedBy: "agent-a",
        claimedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
      },
    });
    const unclaimed = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1041,
        claimedBy: null,
      },
    });

    const readyResult = await service.list(SYSTEM_PRINCIPAL, { ready: true });
    expect(readyResult.total).toBe(1);
    expect(readyResult.prs).toHaveLength(1);
    expect(readyResult.prs[0].id).toBe(unclaimed.id);
    expect(readyResult.prs.some((p) => p.id === claimed.id)).toBe(false);
  });

  it("list({ sort: 'desc' }) orders by createdAt descending; default/asc preserves current order", async () => {
    // Explicit, well-separated createdAt values so ordering is deterministic
    // even when rows are created within the same DB timestamp tick.
    const base = new Date("2026-01-01T00:00:00.000Z").getTime();
    const first = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1060,
        createdAt: new Date(base),
      },
    });
    const second = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1061,
        createdAt: new Date(base + 1000),
      },
    });
    const third = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1062,
        createdAt: new Date(base + 2000),
      },
    });

    const ascDefault = await service.list(SYSTEM_PRINCIPAL);
    expect(ascDefault.prs.map((p) => p.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]);

    const ascExplicit = await service.list(SYSTEM_PRINCIPAL, { sort: "asc" });
    expect(ascExplicit.prs.map((p) => p.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]);

    const desc = await service.list(SYSTEM_PRINCIPAL, { sort: "desc" });
    expect(desc.prs.map((p) => p.id)).toEqual([third.id, second.id, first.id]);
  });

  it("list() without ready returns both claimed and unclaimed PRs (backward compatible)", async () => {
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1050,
        claimedBy: "agent-a",
        claimedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
      },
    });
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1051,
        claimedBy: null,
      },
    });

    const result = await service.list(SYSTEM_PRINCIPAL);
    expect(result.total).toBe(2);
    expect(result.prs).toHaveLength(2);
  });

  // ─── PullRequestService.list() updatedSince filter ─────────────────────────

  it("list({ updatedSince }) excludes PRs whose updatedAt is before the cutoff", async () => {
    const oldPr = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1060,
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const newPr = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1061,
        updatedAt: new Date("2026-06-01T00:00:00Z"),
      },
    });

    const result = await service.list(SYSTEM_PRINCIPAL, {
      updatedSince: "2026-03-01T00:00:00.000Z",
    });

    expect(result.prs.map((p) => p.id)).toEqual([newPr.id]);
    expect(result.prs.map((p) => p.id)).not.toContain(oldPr.id);
  });

  it("list({ updatedBefore }) is exclusive and composes with updatedSince", async () => {
    const mk = (prNumber: number, updatedAt: string) =>
      prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber,
          updatedAt: new Date(updatedAt),
        },
      });
    const a = await mk(1090, "2026-01-01T00:00:00.000Z");
    const b = await mk(1091, "2026-03-01T00:00:00.000Z");
    const c = await mk(1092, "2026-06-01T00:00:00.000Z");
    const ids = async (f: Parameters<typeof service.list>[1]) =>
      (await service.list(SYSTEM_PRINCIPAL, f)).prs.map((p) => p.id).sort();

    // exclusive: a PR updated exactly at the bound is out
    expect(await ids({ updatedBefore: "2026-03-01T00:00:00.000Z" })).toEqual([
      a.id,
    ]);
    expect(await ids({ updatedBefore: "2026-03-01T00:00:00.001Z" })).toEqual(
      [a.id, b.id].sort(),
    );
    // half-open [updatedSince, updatedBefore)
    expect(
      await ids({
        updatedSince: "2026-03-01T00:00:00.000Z",
        updatedBefore: "2026-06-01T00:00:00.000Z",
      }),
    ).toEqual([b.id]);
    expect(await ids({})).toEqual([a.id, b.id, c.id].sort());
  });

  it("list({ anchorFrom, anchorTo }) filters on mergedAt ?? createdAt, inclusive both ends", async () => {
    const mk = (prNumber: number, createdAt: string, mergedAt?: string) =>
      prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber,
          createdAt: new Date(createdAt),
          ...(mergedAt ? { mergedAt } : {}),
        },
      });
    // merged in window; createdAt outside (mergedAt wins)
    const merged = await mk(
      1100,
      "2026-01-01T00:00:00.000Z",
      "2026-01-12T00:00:00.000Z",
    );
    // open, createdAt in window (fallback)
    const open = await mk(1101, "2026-01-16T00:00:00.000Z");
    // createdAt in window but mergedAt after: excluded
    const shadowed = await mk(
      1102,
      "2026-01-15T00:00:00.000Z",
      "2026-02-15T00:00:00.000Z",
    );
    const before = await mk(1103, "2026-01-01T00:00:00.000Z");
    const after = await mk(1104, "2026-01-25T00:00:00.000Z");
    const ids = async (f: Parameters<typeof service.list>[1]) =>
      (await service.list(SYSTEM_PRINCIPAL, f)).prs.map((p) => p.id).sort();

    expect(
      await ids({
        anchorFrom: "2026-01-10T00:00:00.000Z",
        anchorTo: "2026-01-20T00:00:00.000Z",
      }),
    ).toEqual([merged.id, open.id].sort());
    // inclusive on both ends
    expect(
      await ids({
        anchorFrom: "2026-01-12T00:00:00.000Z",
        anchorTo: "2026-01-12T00:00:00.000Z",
      }),
    ).toEqual([merged.id]);
    // second-precision mergedAt (GitHub form) in the bound's second is included
    const secPrecision = await mk(
      1105,
      "2025-12-01T00:00:00.000Z",
      "2026-01-13T00:00:00Z",
    );
    expect(
      await ids({
        anchorFrom: "2026-01-13T00:00:00.000Z",
        anchorTo: "2026-01-13T00:00:00.000Z",
      }),
    ).toEqual([secPrecision.id]);
    expect(await ids({ anchorFrom: "2026-02-01T00:00:00.000Z" })).toEqual([
      shadowed.id,
    ]);
    expect(await ids({ anchorTo: "2026-01-01T00:00:00.000Z" })).toEqual([
      before.id,
    ]);
    // composes with another filter rather than replacing it
    expect(
      await ids({
        anchorFrom: "2026-01-10T00:00:00.000Z",
        anchorTo: "2026-01-30T00:00:00.000Z",
        repo: "app-vitals/other-repo",
      }),
    ).toEqual([]);
    expect((await ids({})).length).toBe(6);
    expect(after.id).toBeDefined();
  });

  it("list() without updatedSince returns PRs regardless of updatedAt (preserves current unfiltered behavior)", async () => {
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1070,
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1071,
        updatedAt: new Date("2026-06-01T00:00:00Z"),
      },
    });

    const result = await service.list(SYSTEM_PRINCIPAL, {});

    expect(result.total).toBe(2);
  });

  it("list({ updatedSince, repo }) applies both filters together", async () => {
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1080,
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const newMatchingPr = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1081,
        updatedAt: new Date("2026-06-01T00:00:00Z"),
      },
    });
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/other-repo",
        prNumber: 1082,
        updatedAt: new Date("2026-06-01T00:00:00Z"),
      },
    });

    const result = await service.list(SYSTEM_PRINCIPAL, {
      updatedSince: "2026-03-01T00:00:00.000Z",
      repo: "app-vitals/shipwright",
    });

    expect(result.prs.map((p) => p.id)).toEqual([newMatchingPr.id]);
  });

  it("list({ updatedSince }) includes a PR whose updatedAt exactly equals the cutoff (gte inclusivity)", async () => {
    const cutoff = "2026-03-01T00:00:00.000Z";

    const boundaryPr = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 1090,
        updatedAt: new Date(cutoff),
      },
    });

    const result = await service.list(SYSTEM_PRINCIPAL, {
      updatedSince: cutoff,
    });

    expect(result.prs.map((p) => p.id)).toContain(boundaryPr.id);
  });

  it("list({ updatedSince: 'not-a-date' }) throws instead of silently matching or 500ing", async () => {
    await expect(
      service.list(SYSTEM_PRINCIPAL, { updatedSince: "not-a-date" }),
    ).rejects.toThrow();
  });
});

// ─── lookupBlockedPrNumbers() — batched (repo, prNumber) blocked lookup (SESH-2.2) ──

describeOrSkip(
  "PullRequestService.lookupBlockedPrNumbers() (integration)",
  () => {
    let prisma: PrismaClient;
    let service: PullRequestService;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new PullRequestService(prisma);
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    it("returns the prNumber of a blocked PR matching (repo, prNumber)", async () => {
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2001,
          blocked: true,
        },
      });

      const result = await service.lookupBlockedPrNumbers([
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2001,
        },
      ]);
      expect(result.has(2001)).toBe(true);
    });

    it("excludes a PR that is not blocked", async () => {
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2002,
          blocked: false,
        },
      });

      const result = await service.lookupBlockedPrNumbers([
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2002,
        },
      ]);
      expect(result.has(2002)).toBe(false);
    });

    it("does not cross-match a blocked PR from an unrelated (repo, prNumber) pair (cross-product guard)", async () => {
      // Same prNumber, different repo — blocked in a repo the caller didn't ask about.
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/other-repo",
          prNumber: 2003,
          blocked: true,
        },
      });

      const result = await service.lookupBlockedPrNumbers([
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2003,
        },
      ]);
      expect(result.has(2003)).toBe(false);
    });

    it("returns an empty set for an empty input array without querying the DB", async () => {
      const result = await service.lookupBlockedPrNumbers([]);
      expect(result.size).toBe(0);
    });

    it("batches multiple (repo, prNumber) pairs in one call", async () => {
      await prisma.pullRequest.createMany({
        data: [
          {
            accountId: DEFAULT_ACCOUNT_ID,
            repo: "app-vitals/shipwright",
            prNumber: 2010,
            blocked: true,
          },
          {
            accountId: DEFAULT_ACCOUNT_ID,
            repo: "app-vitals/shipwright",
            prNumber: 2011,
            blocked: false,
          },
          {
            accountId: DEFAULT_ACCOUNT_ID,
            repo: "app-vitals/other-repo",
            prNumber: 2012,
            blocked: true,
          },
        ],
      });

      const result = await service.lookupBlockedPrNumbers([
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2010,
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2011,
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/other-repo",
          prNumber: 2012,
        },
      ]);
      expect(result).toEqual(new Set([2010, 2012]));
    });
  },
);

// ─── list({ blocked: true }) — joins linked-task status (HBV-2.1 / HSR-1.4) ──

describeOrSkip(
  "PullRequestService.list({ blocked: true }) (integration)",
  () => {
    let prisma: PrismaClient;
    let service: PullRequestService;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new PullRequestService(prisma);
      // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
      // rows before their parent PullRequest rows, since claim()/etc. write them.
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany();
      await prisma.taskEvent.deleteMany();
      await prisma.task.deleteMany();
    });

    afterEach(async () => {
      // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
      // rows before their parent PullRequest rows, since claim()/etc. write them.
      // TaskEvent's FK is ON DELETE RESTRICT too (TCS-1.1) — same ordering.
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany();
      await prisma.taskEvent.deleteMany();
      await prisma.task.deleteMany();
      await prisma.$disconnect();
    });

    it("returns a PR with its own blocked:true, independent of reviewState/status", async () => {
      const ownBlocked = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2001,
          blocked: true,
          reviewState: "approved",
        },
      });

      const result = await service.list(SYSTEM_PRINCIPAL, { blocked: true });

      expect(result.prs.map((p) => p.id)).toEqual([ownBlocked.id]);
      expect(result.total).toBe(1);
    });

    it("returns a PR with no own blocked but a linked task with status:'blocked'", async () => {
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "blocked-via-task-status",
          status: "blocked",
          repo: "app-vitals/shipwright",
          pr: 2002,
        },
      });
      const pr = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2002,
          blocked: false,
          reviewState: "pending",
        },
      });

      const result = await service.list(SYSTEM_PRINCIPAL, { blocked: true });

      expect(result.prs.map((p) => p.id)).toEqual([pr.id]);
      expect(result.total).toBe(1);
    });

    it("returns a bundle PR when any one of the several tasks sharing it is blocked (PTL-3.1)", async () => {
      await prisma.task.createMany({
        data: [
          {
            accountId: DEFAULT_ACCOUNT_ID,
            title: "bundle-mate-open",
            status: "pr_open",
            repo: "app-vitals/shipwright",
            pr: 2020,
          },
          {
            accountId: DEFAULT_ACCOUNT_ID,
            title: "bundle-mate-blocked",
            status: "blocked",
            repo: "app-vitals/shipwright",
            pr: 2020,
          },
        ],
      });
      const pr = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2020,
          blocked: false,
        },
      });

      const result = await service.list(SYSTEM_PRINCIPAL, { blocked: true });

      expect(result.prs.map((p) => p.id)).toEqual([pr.id]);
    });

    it("does not match a blocked task carrying the same PR number in a different repo (PTL-3.1)", async () => {
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "blocked-elsewhere",
          status: "blocked",
          repo: "other-org/other-repo",
          pr: 2021,
        },
      });
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2021,
          blocked: false,
        },
      });

      const result = await service.list(SYSTEM_PRINCIPAL, { blocked: true });

      expect(result.prs).toHaveLength(0);
      expect(result.total).toBe(0);
    });

    it("excludes a PR whose linked task has hitl:true but status is not 'blocked' (task.hitl branch removed)", async () => {
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "hitl-only-not-blocked",
          status: "in_progress",
          hitl: true,
          repo: "app-vitals/shipwright",
          pr: 2003,
        },
      });
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2003,
          blocked: false,
          reviewState: "posted",
        },
      });

      const result = await service.list(SYSTEM_PRINCIPAL, { blocked: true });

      expect(result.prs).toHaveLength(0);
      expect(result.total).toBe(0);
    });

    it("excludes a PR with neither its own blocked nor a blocked linked task", async () => {
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "not-blocked",
          status: "pr_open",
          repo: "app-vitals/shipwright",
          pr: 2004,
        },
      });
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2004,
          blocked: false,
          reviewState: "approved",
        },
      });

      const result = await service.list(SYSTEM_PRINCIPAL, { blocked: true });

      expect(result.prs).toHaveLength(0);
      expect(result.total).toBe(0);
    });

    it("evaluates a PR with no linked task on pr.blocked alone (no crash/false-positive)", async () => {
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2005,
          blocked: false,
        },
      });
      const ownBlockedNoTask = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2006,
          blocked: true,
        },
      });

      const result = await service.list(SYSTEM_PRINCIPAL, { blocked: true });

      expect(result.prs.map((p) => p.id)).toEqual([ownBlockedNoTask.id]);
    });

    it("combines with state=open, only returning blocked PRs that are also open", async () => {
      await prisma.task.createMany({
        data: [
          {
            accountId: DEFAULT_ACCOUNT_ID,
            title: "blocked-task",
            status: "blocked",
            repo: "app-vitals/shipwright",
            pr: 2007,
          },
          {
            accountId: DEFAULT_ACCOUNT_ID,
            title: "blocked-task-closed-pr",
            status: "blocked",
            repo: "app-vitals/shipwright",
            pr: 2008,
          },
        ],
      });
      const blockedOpen = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2007,
          state: "open",
        },
      });
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2008,
          state: "closed",
        },
      });
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2009,
          state: "open",
          blocked: false,
        },
      });

      const result = await service.list(SYSTEM_PRINCIPAL, {
        blocked: true,
        state: "open",
      });

      expect(result.prs.map((p) => p.id)).toEqual([blockedOpen.id]);
      expect(result.total).toBe(1);
    });

    it("list() without blocked param is unaffected by blocked/blocked-status task data (fully additive)", async () => {
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "blocked-task-2",
          status: "blocked",
          repo: "app-vitals/shipwright",
          pr: 2010,
        },
      });
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2010,
        },
      });
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 2011,
        },
      });

      const result = await service.list(SYSTEM_PRINCIPAL, {});

      expect(result.total).toBe(2);
    });
  },
);

// ─── heartbeat() / release() / patch() (liveness + lifecycle) ────────────────

describeOrSkip(
  "PullRequestService.heartbeat/release/patch (integration)",
  () => {
    let prisma: PrismaClient;
    let service: PullRequestService;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new PullRequestService(prisma);
      // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
      // rows before their parent PullRequest rows, since claim()/etc. write them.
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    it("heartbeat() updates heartbeatAt for an existing PR", async () => {
      const now = new Date("2026-07-02T09:00:00.000Z");
      const clock = FixedClock(now);
      const svc = new PullRequestService(prisma, clock);

      const created = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 1100,
        },
      });

      const updated = await svc.heartbeat(SYSTEM_PRINCIPAL, created.id);
      expect(updated.heartbeatAt).toBe(now.toISOString());
    });

    it("heartbeat() throws NotFoundError when the PR does not exist", async () => {
      let caught: unknown;
      try {
        await service.heartbeat(
          SYSTEM_PRINCIPAL,
          "00000000-0000-0000-0000-000000000000",
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NotFoundError);
    });

    it("release() resets claim fields and reviewState to pending for an existing PR", async () => {
      const { record: created } = await claimPr(
        service,
        "app-vitals/shipwright",
        1110,
        "sha-release",
        "agent-a",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );
      expect(created.claimedBy).toBe("agent-a");

      const released = await service.release(SYSTEM_PRINCIPAL, created.id);
      expect(released.reviewState).toBe("pending");
      expect(released.claimedBy).toBeNull();
      expect(released.claimedAt).toBeNull();
      expect(released.heartbeatAt).toBeNull();
    });

    it("release() throws NotFoundError when the PR does not exist", async () => {
      let caught: unknown;
      try {
        await service.release(
          SYSTEM_PRINCIPAL,
          "00000000-0000-0000-0000-000000000000",
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NotFoundError);
    });

    it("patch() increments patchCycles, sets patchedAt, and resets reviewState to pending", async () => {
      const now = new Date("2026-07-02T10:00:00.000Z");
      const clock = FixedClock(now);
      const svc = new PullRequestService(prisma, clock);

      const created = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 1120,
          reviewState: "posted",
          patchCycles: 1,
        },
      });

      const patched = await svc.patch(SYSTEM_PRINCIPAL, created.id);
      expect(patched.patchCycles).toBe(2);
      expect(patched.patchedAt).toBe(now.toISOString());
      expect(patched.reviewState).toBe("pending");
    });

    it("patch() throws NotFoundError when the PR does not exist", async () => {
      let caught: unknown;
      try {
        await service.patch(
          SYSTEM_PRINCIPAL,
          "00000000-0000-0000-0000-000000000000",
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NotFoundError);
    });

    it("patch() with ciFailureSignature matching 3x in a row auto-sets blocked:true (real-Postgres round trip)", async () => {
      const t1 = new Date("2026-07-02T10:00:00.000Z");
      const t2 = new Date("2026-07-02T10:05:00.000Z");
      const t3 = new Date("2026-07-02T10:10:00.000Z");
      const sha = "sha-ci-streak";
      const signature = "npm-test-failed-foo.unit.test.ts";

      const created = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 1130,
          commitSha: sha,
          reviewState: "posted",
        },
      });

      const svc1 = new PullRequestService(prisma, FixedClock(t1));
      const first = await svc1.patch(
        SYSTEM_PRINCIPAL,
        created.id,
        sha,
        signature,
      );
      expect(first.consecutiveCiFailureCount).toBe(1);
      expect(first.lastCiFailureSignature).toBe(signature);
      expect(first.blocked).toBe(false);

      const svc2 = new PullRequestService(prisma, FixedClock(t2));
      const second = await svc2.patch(
        SYSTEM_PRINCIPAL,
        created.id,
        sha,
        signature,
      );
      expect(second.consecutiveCiFailureCount).toBe(2);
      expect(second.blocked).toBe(false);

      const svc3 = new PullRequestService(prisma, FixedClock(t3));
      const third = await svc3.patch(
        SYSTEM_PRINCIPAL,
        created.id,
        sha,
        signature,
      );
      expect(third.consecutiveCiFailureCount).toBe(3);
      expect(third.blocked).toBe(true);
      expect(third.blockedReason).toBeTruthy();
      expect(third.blockedReason).toContain("3");
      expect(third.blockedReason).toContain(signature);

      // Confirm it persisted to the DB, not just returned in-memory.
      const reloaded = await prisma.pullRequest.findUniqueOrThrow({
        where: { id: created.id },
      });
      expect(reloaded.consecutiveCiFailureCount).toBe(3);
      expect(reloaded.blocked).toBe(true);
      expect(reloaded.lastCiFailureSignature).toBe(signature);
    });

    it("patch() with a differing ciFailureSignature resets consecutiveCiFailureCount to 1 instead of accumulating toward the threshold", async () => {
      const sha = "sha-ci-reset";
      const created = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 1131,
          commitSha: sha,
          reviewState: "posted",
        },
      });

      await service.patch(SYSTEM_PRINCIPAL, created.id, sha, "signature-a");
      await service.patch(SYSTEM_PRINCIPAL, created.id, sha, "signature-a");
      const afterDifferentSignature = await service.patch(
        SYSTEM_PRINCIPAL,
        created.id,
        sha,
        "signature-b",
      );

      expect(afterDifferentSignature.consecutiveCiFailureCount).toBe(1);
      expect(afterDifferentSignature.lastCiFailureSignature).toBe(
        "signature-b",
      );
      expect(afterDifferentSignature.blocked).toBe(false);
    });

    it("patch() without ciFailureSignature leaves lastCiFailureSignature/consecutiveCiFailureCount untouched (merge-conflict/review-fix patch calls)", async () => {
      const created = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 1132,
          reviewState: "posted",
          lastCiFailureSignature: "pre-existing-signature",
          consecutiveCiFailureCount: 2,
        },
      });

      const patched = await service.patch(SYSTEM_PRINCIPAL, created.id);
      expect(patched.lastCiFailureSignature).toBe("pre-existing-signature");
      expect(patched.consecutiveCiFailureCount).toBe(2);
      expect(patched.blocked).toBe(false);
    });

    it("update() throws NotFoundError when the PR does not exist", async () => {
      let caught: unknown;
      try {
        await service.update(
          SYSTEM_PRINCIPAL,
          "00000000-0000-0000-0000-000000000000",
          {
            state: "closed",
          },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NotFoundError);
    });

    it("complete() throws NotFoundError when the PR does not exist", async () => {
      let caught: unknown;
      try {
        await service.complete(
          SYSTEM_PRINCIPAL,
          "00000000-0000-0000-0000-000000000000",
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NotFoundError);
    });
  },
);

// ─── review-completion claim release via the HTTP route layer ─────────────────
// Drives the exact endpoints a review session uses — POST /prs/:id/complete
// (the posted path, verified in production as the real review flow) and
// PATCH /prs/:id (the approved path) — through the Hono app with a real
// PullRequestService, and reads the row back to prove the claim was released in
// the same write rather than left for the reaper.

describeOrSkip(
  "PR review-completion claim release (integration, route layer)",
  () => {
    let prisma: PrismaClient;
    let app: ReturnType<typeof createTaskStoreApp>;
    let rawToken: string;

    beforeEach(async () => {
      prisma = makePrisma();
      await prisma.taskToken.deleteMany();
      // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
      // rows before their parent PullRequest rows, since claim()/etc. write them.
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany();

      const tokenService = new TaskTokenService(prisma);
      rawToken = (await tokenService.create(SYSTEM_PRINCIPAL, "integration"))
        .rawToken;

      app = createTaskStoreApp({
        taskService: new TaskService(prisma),
        tokenService,
        pullRequestService: new PullRequestService(prisma),
        sessionService: new SessionService(prisma),
      });
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    function auth(): Record<string, string> {
      return {
        Authorization: `Bearer ${rawToken}`,
        "content-type": "application/json",
      };
    }

    async function seedClaimedReviewPr(prNumber: number): Promise<string> {
      const now = new Date().toISOString();
      const pr = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber,
          commitSha: "sha-review",
          reviewState: "in_progress",
          phase: "review",
          claimedBy: "agent-reviewer",
          claimedAt: now,
          heartbeatAt: now,
        },
      });
      return pr.id;
    }

    it("POST /prs/:id/complete posts the review and releases the claim in the same write", async () => {
      const id = await seedClaimedReviewPr(3100);

      const res = await app.request(`/prs/${id}/complete`, {
        method: "POST",
        headers: auth(),
      });
      expect(res.status).toBe(200);

      const body = (await res.json()) as {
        reviewState: string;
        reviewCycles: number;
        reviewedAt: string | null;
        readyForPatchAt: string | null;
        claimedBy: string | null;
        claimedAt: string | null;
        heartbeatAt: string | null;
        phase: string | null;
      };
      expect(body.reviewState).toBe("posted");
      expect(body.reviewCycles).toBe(1);
      expect(body.reviewedAt).not.toBeNull();
      expect(body.readyForPatchAt).not.toBeNull();
      expect(body.claimedBy).toBeNull();
      expect(body.claimedAt).toBeNull();
      expect(body.heartbeatAt).toBeNull();
      expect(body.phase).toBeNull();

      // Read the row back to confirm the release is persisted, not just serialized.
      const row = await prisma.pullRequest.findUnique({ where: { id } });
      expect(row).not.toBeNull();
      if (!row) return;
      expect(row.reviewState).toBe("posted");
      expect(row.claimedBy).toBeNull();
      expect(row.claimedAt).toBeNull();
      expect(row.heartbeatAt).toBeNull();
      expect(row.phase).toBeNull();
    });

    it("PATCH /prs/:id to approved releases the claim and stamps readyForMergeAt", async () => {
      const id = await seedClaimedReviewPr(3101);

      const res = await app.request(`/prs/${id}`, {
        method: "PATCH",
        headers: auth(),
        body: JSON.stringify({ reviewState: "approved" }),
      });
      expect(res.status).toBe(200);

      const row = await prisma.pullRequest.findUnique({ where: { id } });
      expect(row).not.toBeNull();
      if (!row) return;
      expect(row.reviewState).toBe("approved");
      expect(row.readyForMergeAt).not.toBeNull();
      expect(row.claimedBy).toBeNull();
      expect(row.claimedAt).toBeNull();
      expect(row.heartbeatAt).toBeNull();
      expect(row.phase).toBeNull();
    });
  },
);

// ─── PSA-2.1: PullRequestService.getEvents() ──────────────────────────────────

describeOrSkip("PullRequestService.getEvents() (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = makePrisma();
    // PullRequestEvent's FK is ON DELETE RESTRICT (PSA-1.2) — clear event
    // rows before their parent PullRequest rows, since claim()/etc. write them.
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("returns events seeded via instrumented service methods (claim, complete, patch) in ascending `at` order", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 9100;
    const commitSha = "sha-events-1";

    // Seed an existing, unclaimed record so the first claim() below takes the
    // UPDATE path (existing !== null) — the CREATE path produces zero rows
    // (see computePrTransitionDiff), so it wouldn't exercise the audit trail.
    const seeded = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo,
        prNumber,
        commitSha,
        reviewState: "pending",
        state: "open",
      },
    });

    const t1 = new Date("2026-08-18T10:00:00.000Z");
    const t2 = new Date("2026-08-18T10:05:00.000Z");
    const t3 = new Date("2026-08-18T10:10:00.000Z");

    // 1. claim() — reviewState pending -> in_progress.
    const svc1 = new PullRequestService(prisma, FixedClock(t1));
    const claimed = await claimPr(
      svc1,
      repo,
      prNumber,
      commitSha,
      "agent-a",
      "review",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(claimed.status).toBe(200);

    // 2. complete() — reviewState in_progress -> posted.
    const svc2 = new PullRequestService(prisma, FixedClock(t2));
    await svc2.complete(SYSTEM_PRINCIPAL, seeded.id);

    // 3. patch() — patchCycles 0 -> 1, reviewState -> pending.
    const svc3 = new PullRequestService(prisma, FixedClock(t3));
    await svc3.patch(SYSTEM_PRINCIPAL, seeded.id);

    const result = await svc3.getEvents(SYSTEM_PRINCIPAL, seeded.id);

    expect(result.total).toBeGreaterThanOrEqual(3);
    expect(result.events.length).toBe(result.total);

    // Ascending `at` order — oldest first.
    const ats = result.events.map((e) => e.at);
    const sortedAts = [...ats].sort();
    expect(ats).toEqual(sortedAts);
    expect(ats[0]).toBe(t1.toISOString());
    expect(ats.at(-1)).toBe(t3.toISOString());

    // Every event row belongs to this PR.
    for (const event of result.events) {
      expect(event.prRecordId).toBe(seeded.id);
    }

    // Sanity: the methods that drove each write are represented.
    const methods = result.events.map((e) => e.method);
    expect(methods).toContain("claim");
    expect(methods).toContain("complete");
    expect(methods).toContain("patch");
  });

  it("returns an empty array (not a 404-equivalent error) for a PR with zero events", async () => {
    const created = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 9101,
      },
    });

    const service = new PullRequestService(prisma);
    const result = await service.getEvents(SYSTEM_PRINCIPAL, created.id);
    expect(result.events).toEqual([]);
    expect(result.total).toBe(0);
  });

  it("throws NotFoundError when the PR does not exist", async () => {
    const service = new PullRequestService(prisma);
    let caught: unknown;
    try {
      await service.getEvents(
        SYSTEM_PRINCIPAL,
        "00000000-0000-0000-0000-000000000000",
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NotFoundError);
  });

  it("respects limit/cursor pagination while preserving ascending `at` order", async () => {
    const repo = "app-vitals/shipwright";
    const prNumber = 9102;
    const commitSha = "sha-events-paginate";

    const seeded = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo,
        prNumber,
        commitSha,
        reviewState: "pending",
        state: "open",
      },
    });

    const times = [
      new Date("2026-08-18T11:00:00.000Z"),
      new Date("2026-08-18T11:05:00.000Z"),
      new Date("2026-08-18T11:10:00.000Z"),
    ];

    // claim() (pending -> in_progress), complete() (in_progress -> posted),
    // patch() (posted -> pending) — three distinct auditable transitions.
    const svcClaim = new PullRequestService(prisma, FixedClock(times[0]));
    await claimPr(
      svcClaim,
      repo,
      prNumber,
      commitSha,
      "agent-a",
      "review",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_ACCOUNT_ID,
    );

    const svcComplete = new PullRequestService(prisma, FixedClock(times[1]));
    await svcComplete.complete(SYSTEM_PRINCIPAL, seeded.id);

    const svcPatch = new PullRequestService(prisma, FixedClock(times[2]));
    await svcPatch.patch(SYSTEM_PRINCIPAL, seeded.id);

    const full = await svcPatch.getEvents(SYSTEM_PRINCIPAL, seeded.id);
    expect(full.total).toBeGreaterThanOrEqual(3);

    const page1 = await svcPatch.getEvents(SYSTEM_PRINCIPAL, seeded.id, {
      limit: 1,
    });
    expect(page1.events).toHaveLength(1);
    expect(page1.total).toBe(full.total);
    expect(page1.events[0]?.at).toBe(full.events[0]?.at);

    const page2 = await svcPatch.getEvents(SYSTEM_PRINCIPAL, seeded.id, {
      limit: 1,
      cursor: page1.nextCursor ?? undefined,
    });
    expect(page2.events).toHaveLength(1);
    expect(page2.events[0]?.at).toBe(full.events[1]?.at);
  });
});
