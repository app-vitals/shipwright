/**
 * task-store/src/pull-request-service.integration.test.ts
 *
 * Integration tests for PullRequestService.claim()'s UPDATE-path lost-update
 * race against a real Postgres DB.
 *
 * Distinct from pull-request.integration.test.ts, which covers the CREATE-path
 * race (two claims against an *empty* table — arbitrated by the
 * @@unique([repo, prNumber]) constraint). This file seeds an existing PR row
 * first, then races two more claim() calls at the SAME commitSha/phase against
 * that row, exercising the UPDATE path where the conflict re-check must live in
 * the SQL WHERE clause (not only a pre-update JS `if`) for Postgres to be the
 * sole arbiter under READ COMMITTED.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { ConflictError, NotFoundError } from "./errors.ts";
import { claimNextPr, claimPr } from "./pr-claim-test-helpers.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createPrismaClient(TEST_DB as string);
}

describeOrSkip(
  "PullRequestService.claim() UPDATE-path race (integration)",
  () => {
    let prisma: PrismaClient;
    let service: PullRequestService;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new PullRequestService(prisma);
      // claim() now writes PullRequestEvent rows (PSA-1.2); the FK is
      // ON DELETE RESTRICT (see schema.prisma), so events must be cleared
      // before their parent PullRequest rows.
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    it("concurrent claims (same commitSha/phase) against an EXISTING released record: exactly one wins, the other gets ConflictError", async () => {
      const repo = "app-vitals/shipwright";
      const prNumber = 5100;
      const commitSha = "sha-update-race";

      // Seed an existing, unclaimed record at this commitSha with reviewState
      // 'pending' (so a review-phase claim is legitimately allowed to win). This
      // guarantees both racers take the UPDATE branch (existing !== null), not
      // the CREATE branch — that's the whole point vs. the sibling file's test.
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo,
          prNumber,
          commitSha,
          reviewState: "pending",
          state: "open",
          claimedBy: null,
        },
      });

      // Race two simultaneous claim() calls for phase=review at the same
      // commitSha. Both read the same stale snapshot (claimedBy: null,
      // reviewState: 'pending' → JS-side guards pass for both). Only one UPDATE
      // may actually take the claim; the other must surface ConflictError once
      // the row it tries to update no longer matches the conflict-free WHERE.
      const results = await Promise.allSettled([
        claimPr(
          service,
          repo,
          prNumber,
          commitSha,
          "agent-a",
          undefined,
          "review",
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
          "review",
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

      // The core assertion the fix guarantees: exactly one winner, exactly one
      // ConflictError. Against the pre-fix code both writers could pass the
      // stale JS check and the second's UPDATE (WHERE id = ? only) would
      // silently clobber the first — yielding two fulfilled results.
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const winner = fulfilled[0];
      if (winner.status === "fulfilled") {
        expect(winner.value.status).toBe(200);
        expect(winner.value.record.reviewState).toBe("in_progress");
        expect(winner.value.record.claimedBy).not.toBeNull();
        expect(["agent-a", "agent-b"]).toContain(
          winner.value.record.claimedBy ?? "",
        );
      }

      const loser = rejected[0];
      if (loser.status === "rejected") {
        expect(loser.reason).toBeInstanceOf(ConflictError);
      }

      // Exactly one claim landed in the DB, held by the winner.
      const row = await prisma.pullRequest.findUnique({
        where: {
          accountId_repo_prNumber: {
            accountId: DEFAULT_ACCOUNT_ID,
            repo,
            prNumber,
          },
        },
      });
      expect(row).not.toBeNull();
      if (!row) return;
      expect(row.claimedBy).not.toBeNull();
      if (winner.status === "fulfilled") {
        expect(row.claimedBy).toBe(winner.value.record.claimedBy);
      }
      expect(row.reviewState).toBe("in_progress");
    });

    it("sequential claim after a claim on the same commitSha/phase still returns ConflictError (guard preserved)", async () => {
      const repo = "app-vitals/shipwright";
      const prNumber = 5101;
      const commitSha = "sha-sequential-guard";

      // First claim creates + claims the record for review.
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
      expect(first.record.claimedBy).toBe("agent-a");

      // A second claim at the same commitSha/phase while still claimed must 409
      // — the moved-into-WHERE conflict check must reproduce the old guard
      // exactly, not just for the concurrent case.
      let caught: unknown;
      try {
        await claimPr(
          service,
          repo,
          prNumber,
          commitSha,
          "agent-b",
          undefined,
          "review",
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          DEFAULT_ACCOUNT_ID,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConflictError);

      // The original claim is untouched.
      const row = await prisma.pullRequest.findUnique({
        where: {
          accountId_repo_prNumber: {
            accountId: DEFAULT_ACCOUNT_ID,
            repo,
            prNumber,
          },
        },
      });
      expect(row?.claimedBy).toBe("agent-a");
    });

    it("legacy review guard (claimed, same commitSha, reviewState !== pending) still surfaces ConflictError via the WHERE clause", async () => {
      const repo = "app-vitals/shipwright";
      const prNumber = 5102;
      const commitSha = "sha-legacy-guard";
      const now = new Date().toISOString();

      // Seed a record already claimed at this commitSha with a non-pending,
      // non-matching phase (phase is null) so ONLY the legacy review guard —
      // not the modern phase guard — is what must reject the claim.
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo,
          prNumber,
          commitSha,
          reviewState: "in_progress",
          state: "open",
          phase: null,
          claimedBy: "agent-x",
          claimedAt: now,
          heartbeatAt: now,
        },
      });

      let caught: unknown;
      try {
        await claimPr(
          service,
          repo,
          prNumber,
          commitSha,
          "agent-y",
          undefined,
          "review",
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          DEFAULT_ACCOUNT_ID,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConflictError);

      // Still held by the original claimant.
      const row = await prisma.pullRequest.findUnique({
        where: {
          accountId_repo_prNumber: {
            accountId: DEFAULT_ACCOUNT_ID,
            repo,
            prNumber,
          },
        },
      });
      expect(row?.claimedBy).toBe("agent-x");
    });
  },
);

describeOrSkip("PullRequestService.appendFinding() (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;

  beforeEach(async () => {
    prisma = makePrisma();
    service = new PullRequestService(prisma);
    await prisma.prFinding.deleteMany();
    // PullRequestEvent's FK is ON DELETE RESTRICT — clear before pullRequest,
    // in case an earlier test (this file or another sharing TEST_DB) left rows.
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("persists a finding via the service and a subsequent get() returns it in findings[]", async () => {
    const pr = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 6100,
      },
    });

    const finding = await service.appendFinding(SYSTEM_PRINCIPAL, pr.id, {
      ref: "src/foo.ts:42",
      disposition: "resolved",
      source: "review",
      evidence: "Fixed the null check in the follow-up commit.",
      at: "2026-08-17T12:00:00.000Z",
    });

    expect(finding.prRecordId).toBe(pr.id);
    expect(finding.ref).toBe("src/foo.ts:42");
    expect(finding.disposition).toBe("resolved");
    expect(finding.source).toBe("review");

    const fetched = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(fetched).not.toBeNull();
    if (!fetched) return;
    const withFindings = fetched as typeof fetched & {
      findings: Array<{ id: string; ref: string }>;
    };
    expect(withFindings.findings).toHaveLength(1);
    expect(withFindings.findings[0].id).toBe(finding.id);
    expect(withFindings.findings[0].ref).toBe("src/foo.ts:42");
  });

  it("stamps `at` with the current time via the injected Clock when omitted by the caller", async () => {
    const fixedNow = new Date("2026-08-18T00:00:00.000Z");
    const fixedService = new PullRequestService(prisma, {
      now: () => fixedNow,
    });
    const pr = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 6101,
      },
    });

    const finding = await fixedService.appendFinding(SYSTEM_PRINCIPAL, pr.id, {
      ref: "src/bar.ts:1",
      disposition: "rejected",
      source: "patch",
      evidence: "Not a real issue.",
    });

    expect(finding.at).toBe(fixedNow.toISOString());
  });

  it("throws NotFoundError when the PR does not exist", async () => {
    let caught: unknown;
    try {
      await service.appendFinding(SYSTEM_PRINCIPAL, "does-not-exist", {
        ref: "src/foo.ts:1",
        disposition: "resolved",
        source: "review",
        evidence: "evidence",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(NotFoundError);
  });

  it("allows concurrent appendFinding calls for the same PR (race-safe plain INSERT)", async () => {
    const pr = await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        repo: "app-vitals/shipwright",
        prNumber: 6102,
      },
    });

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        service.appendFinding(SYSTEM_PRINCIPAL, pr.id, {
          ref: `src/concurrent.ts:${i}`,
          disposition: "resolved",
          source: i % 2 === 0 ? "review" : "patch",
          evidence: `finding ${i}`,
          at: "2026-08-17T05:00:00.000Z",
        }),
      ),
    );

    expect(results).toHaveLength(5);

    const fetched = await service.get(SYSTEM_PRINCIPAL, pr.id);
    const withFindings = fetched as typeof fetched & {
      findings: unknown[];
    };
    expect(withFindings?.findings).toHaveLength(5);
  });
});

// ─── recordTransition() audit trail (PSA-1.2) ─────────────────────────────────
//
// Exercises each mutation method against a real Postgres DB and asserts the
// PullRequestEvent rows it lands (field/oldValue/newValue/method/actor), plus
// that a bare heartbeat() writes zero rows. Guarded by describeOrSkip like the
// rest of this file — self-skips without DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST.

describeOrSkip(
  "PullRequestService audit trail — PullRequestEvent rows (integration)",
  () => {
    let prisma: PrismaClient;
    let service: PullRequestService;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new PullRequestService(prisma);
      await prisma.pullRequestEvent.deleteMany();
      await prisma.prFinding.deleteMany();
      await prisma.pullRequest.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    async function events(prRecordId: string) {
      return prisma.pullRequestEvent.findMany({
        where: { prRecordId },
        orderBy: { field: "asc" },
      });
    }

    it("claim() on an existing released record logs the claim transition", async () => {
      const repo = "app-vitals/shipwright";
      const prNumber = 7000;
      const commitSha = "sha-claim-audit";
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo,
          prNumber,
          commitSha,
          reviewState: "pending",
        },
      });

      const { record } = await claimPr(
        service,
        repo,
        prNumber,
        commitSha,
        "agent-a",
        undefined,
        "review",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );

      const rows = await events(record.id);
      const byField = Object.fromEntries(rows.map((r) => [r.field, r]));
      // heartbeatAt must never be logged.
      expect(byField.heartbeatAt).toBeUndefined();
      expect(byField.reviewState).toMatchObject({
        oldValue: "pending",
        newValue: "in_progress",
        method: "claim",
        actor: "agent-a",
      });
      expect(byField.claimedBy).toMatchObject({
        oldValue: null,
        newValue: "agent-a",
      });
    });

    it("claim() creating a brand-new record logs zero events (creation is not audited)", async () => {
      const { record } = await claimPr(
        service,
        "app-vitals/shipwright",
        7001,
        "sha-new",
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
      expect(await events(record.id)).toHaveLength(0);
    });

    it("claimNext() logs the claim transition with actor = agentId", async () => {
      const pr = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 7002,
          reviewState: "pending",
          state: "open",
        },
      });

      const result = await claimNextPr(service, "agent-z", 5);
      expect(result).not.toBeNull();

      const rows = await events(pr.id);
      const byField = Object.fromEntries(rows.map((r) => [r.field, r]));
      expect(byField.claimedBy).toMatchObject({
        newValue: "agent-z",
        method: "claimNext",
        actor: "agent-z",
      });
      expect(byField.heartbeatAt).toBeUndefined();
    });

    it("heartbeat() writes zero event rows", async () => {
      const pr = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 7003,
          claimedBy: "agent-a",
          heartbeatAt: "2026-08-01T00:00:00.000Z",
        },
      });

      await service.heartbeat(SYSTEM_PRINCIPAL, pr.id);

      expect(await events(pr.id)).toHaveLength(0);
    });

    // Guards against the events-field gap flagged on PR #2713: the audit
    // trail is only reachable through the API surface docs/task-store.md
    // describes if get()/list() actually `include` it — a direct
    // prisma.pullRequestEvent.findMany() query (as `events()` above does)
    // would pass even if the service's own include clauses were wrong.
    it("get() includes events[] alongside the audit rows a real transition wrote", async () => {
      const repo = "app-vitals/shipwright";
      const prNumber = 7004;
      const commitSha = "sha-get-events";
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo,
          prNumber,
          commitSha,
          reviewState: "pending",
        },
      });

      const { record } = await claimPr(
        service,
        repo,
        prNumber,
        commitSha,
        "agent-a",
        undefined,
        "review",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );

      const fetched = await service.get(SYSTEM_PRINCIPAL, record.id);
      expect(fetched).not.toBeNull();
      if (!fetched) return;
      const withEvents = fetched as typeof fetched & {
        events: Array<{ field: string; method: string }>;
      };
      expect(withEvents.events.length).toBeGreaterThan(0);
      const byField = Object.fromEntries(
        withEvents.events.map((e) => [e.field, e]),
      );
      expect(byField.reviewState).toMatchObject({
        oldValue: "pending",
        newValue: "in_progress",
        method: "claim",
      });
    });

    it("list() includes events[] on each PR returned, matching the underlying PullRequestEvent rows", async () => {
      const repo = "app-vitals/shipwright";
      const prNumber = 7005;
      const commitSha = "sha-list-events";
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo,
          prNumber,
          commitSha,
          reviewState: "pending",
        },
      });

      const { record } = await claimPr(
        service,
        repo,
        prNumber,
        commitSha,
        "agent-a",
        undefined,
        "review",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        DEFAULT_ACCOUNT_ID,
      );

      const { prs } = await service.list(SYSTEM_PRINCIPAL, { repo, prNumber });
      expect(prs).toHaveLength(1);
      const withEvents = prs[0] as (typeof prs)[0] & {
        events: Array<{ field: string }>;
      };

      const directRows = await events(record.id);
      expect(withEvents.events.length).toBe(directRows.length);
      expect(withEvents.events.length).toBeGreaterThan(0);
      expect(new Set(withEvents.events.map((e) => e.field))).toEqual(
        new Set(directRows.map((r) => r.field)),
      );
    });

    it("complete() logs the review-post transition, actor = prior claimant, no heartbeatAt row", async () => {
      const pr = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 7004,
          reviewState: "in_progress",
          claimedBy: "agent-a",
          claimedAt: "2026-08-01T00:00:00.000Z",
          heartbeatAt: "2026-08-01T01:00:00.000Z",
          phase: "review",
        },
      });

      await service.complete(SYSTEM_PRINCIPAL, pr.id);

      const rows = await events(pr.id);
      const fields = rows.map((r) => r.field);
      expect(fields).not.toContain("heartbeatAt");
      expect(fields).toEqual(
        expect.arrayContaining([
          "reviewState",
          "reviewCycles",
          "reviewedAt",
          "readyForPatchAt",
          "claimedBy",
          "claimedAt",
          "phase",
        ]),
      );
      for (const r of rows) {
        expect(r.method).toBe("complete");
        expect(r.actor).toBe("agent-a");
      }
    });

    it("patch() logs the commitSha + reviewState transition", async () => {
      const pr = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 7005,
          commitSha: "old-sha",
          reviewState: "posted",
          claimedBy: "agent-b",
        },
      });

      await service.patch(SYSTEM_PRINCIPAL, pr.id, "new-sha");

      const byField = Object.fromEntries(
        (await events(pr.id)).map((r) => [r.field, r]),
      );
      expect(byField.commitSha).toMatchObject({
        oldValue: "old-sha",
        newValue: "new-sha",
        method: "patch",
        actor: "agent-b",
      });
      expect(byField.reviewState).toMatchObject({
        oldValue: "posted",
        newValue: "pending",
      });
    });

    it("release() logs the claim-clear transition, actor = prior claimant", async () => {
      const pr = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 7006,
          reviewState: "in_progress",
          claimedBy: "agent-c",
          claimedAt: "2026-08-01T00:00:00.000Z",
        },
      });

      await service.release(SYSTEM_PRINCIPAL, pr.id);

      const byField = Object.fromEntries(
        (await events(pr.id)).map((r) => [r.field, r]),
      );
      expect(byField.claimedBy).toMatchObject({
        oldValue: "agent-c",
        newValue: null,
        method: "release",
        actor: "agent-c",
      });
      expect(byField.reviewState).toMatchObject({
        oldValue: "in_progress",
        newValue: "pending",
      });
    });

    it("recordSkip() crossing the block threshold logs skipCount + blocked in one method", async () => {
      const pr = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 7007,
          skipCount: 2,
        },
      });

      await service.recordSkip(SYSTEM_PRINCIPAL, pr.id);

      const byField = Object.fromEntries(
        (await events(pr.id)).map((r) => [r.field, r]),
      );
      expect(byField.skipCount).toMatchObject({
        oldValue: "2",
        newValue: "3",
        method: "recordSkip",
        // Unclaimed PR → actor attributed to "system".
        actor: "system",
      });
      expect(byField.blocked).toMatchObject({
        oldValue: "false",
        newValue: "true",
      });
    });

    it("resetSkip() logs skipCount reset and block-clear", async () => {
      const pr = await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber: 7008,
          skipCount: 3,
          blocked: true,
          blockedReason:
            "Auto-blocked after 3 consecutive skips (dispatched but found nothing to do)",
        },
      });

      await service.resetSkip(SYSTEM_PRINCIPAL, pr.id);

      const byField = Object.fromEntries(
        (await events(pr.id)).map((r) => [r.field, r]),
      );
      expect(byField.skipCount).toMatchObject({
        oldValue: "3",
        newValue: "0",
        method: "resetSkip",
      });
      expect(byField.blocked).toMatchObject({
        oldValue: "true",
        newValue: "false",
      });
    });
  },
);

describeOrSkip("PullRequestService.list() repoScope (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;
  const A = "app-vitals/shipwright";
  const B = "app-vitals/other-repo";
  const C = "other-org/secret";

  beforeEach(async () => {
    prisma = makePrisma();
    service = new PullRequestService(prisma);
    await prisma.prFinding.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
    for (const [i, repo] of [A, B, C].entries()) {
      await prisma.pullRequest.create({
        data: { accountId: DEFAULT_ACCOUNT_ID, repo, prNumber: 7100 + i },
      });
    }
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  const repos = (r: { prs: Array<{ repo: string }> }) =>
    r.prs.map((p) => p.repo).sort();

  it("restricts results to the scoped repos", async () => {
    const r = await service.list({ ...SYSTEM_PRINCIPAL, repos: [A, B] });
    expect(repos(r)).toEqual([A, B].sort());
    expect(r.total).toBe(2);
  });

  it("intersects with caller repo/org filters; out-of-scope filter yields empty", async () => {
    expect(
      repos(
        await service.list({ ...SYSTEM_PRINCIPAL, repos: [A, B] }, { repo: A }),
      ),
    ).toEqual([A]);
    expect(
      repos(
        await service.list(
          { ...SYSTEM_PRINCIPAL, repos: [A, B] },
          { org: "app-vitals" },
        ),
      ),
    ).toEqual([A, B].sort());
    const out = await service.list(
      { ...SYSTEM_PRINCIPAL, repos: [A] },
      { repo: C },
    );
    expect(out.prs).toEqual([]);
    expect(out.total).toBe(0);
    const outOrg = await service.list(
      { ...SYSTEM_PRINCIPAL, repos: [A] },
      { org: "other-org" },
    );
    expect(outOrg.total).toBe(0);
  });

  it("empty scope returns nothing", async () => {
    const r = await service.list({ ...SYSTEM_PRINCIPAL, repos: [] });
    expect(r.prs).toEqual([]);
    expect(r.total).toBe(0);
  });

  it("no scope (null/undefined) is unrestricted", async () => {
    expect(
      (await service.list({ ...SYSTEM_PRINCIPAL, repos: null })).total,
    ).toBe(3);
    expect((await service.list(SYSTEM_PRINCIPAL)).total).toBe(3);
  });
});

describeOrSkip(
  "PullRequestService.update() stale-block clearing (integration)",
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

    async function seedBlocked(prNumber: number, blockedReason: string) {
      return prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "app-vitals/shipwright",
          prNumber,
          commitSha: `sha-${prNumber}`,
          state: "open",
          blocked: true,
          blockedReason,
          skipCount: 3,
        },
      });
    }

    it("closed clears the persisted block regardless of reason", async () => {
      const pr = await seedBlocked(6001, "Post-merge CI failed — run ID: 1");
      await service.update(SYSTEM_PRINCIPAL, pr.id, { state: "closed" });
      const row = await prisma.pullRequest.findUniqueOrThrow({
        where: { id: pr.id },
      });
      expect(row.blocked).toBe(false);
      expect(row.blockedReason).toBeNull();
      expect(row.skipCount).toBe(0);
    });

    it("merged clears a patch-phase block", async () => {
      const pr = await seedBlocked(
        6002,
        "Auto-blocked after 3 consecutive skips (dispatched but found nothing to do)",
      );
      await service.update(SYSTEM_PRINCIPAL, pr.id, { state: "merged" });
      const row = await prisma.pullRequest.findUniqueOrThrow({
        where: { id: pr.id },
      });
      expect(row.blocked).toBe(false);
      expect(row.blockedReason).toBeNull();
    });

    it("merged keeps a merge-phase block", async () => {
      const pr = await seedBlocked(6003, "Post-merge CI failed — run ID: 9");
      await service.update(SYSTEM_PRINCIPAL, pr.id, { state: "merged" });
      const row = await prisma.pullRequest.findUniqueOrThrow({
        where: { id: pr.id },
      });
      expect(row.blocked).toBe(true);
      expect(row.blockedReason).toBe("Post-merge CI failed — run ID: 9");
    });
  },
);

describeOrSkip(
  "PullRequestService.list({ ready }) priority (integration)",
  () => {
    let prisma: PrismaClient;
    let service: PullRequestService;
    const repo = "app-vitals/priority-join";

    beforeEach(async () => {
      prisma = makePrisma();
      service = new PullRequestService(prisma);
      await prisma.task.deleteMany({ where: { repo } });
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany({ where: { repo } });
    });

    afterEach(async () => {
      await prisma.task.deleteMany({ where: { repo } });
      await prisma.pullRequest.deleteMany({ where: { repo } });
      await prisma.$disconnect();
    });

    it("returns linked, unlinked and highest-of-multiple priority", async () => {
      for (const prNumber of [1, 2, 3]) {
        await prisma.pullRequest.create({
          data: { accountId: DEFAULT_ACCOUNT_ID, repo, prNumber },
        });
      }
      const mk = (id: string, pr: number, priority: string) =>
        prisma.task.create({
          data: {
            accountId: DEFAULT_ACCOUNT_ID,
            id,
            title: id,
            status: "pr_open",
            repo,
            pr,
            priority,
          },
        });
      await mk("pj-1", 1, "high");
      await mk("pj-3a", 3, "low");
      await mk("pj-3b", 3, "high");

      const { prs } = await service.list(SYSTEM_PRINCIPAL, {
        repo,
        ready: true,
      });
      const byNumber = Object.fromEntries(
        prs.map((p) => [
          p.prNumber,
          (p as unknown as { priority: string }).priority,
        ]),
      );
      expect(byNumber).toEqual({ 1: "high", 2: "medium", 3: "high" });
    });
  },
);

describeOrSkip(
  "PullRequestService lifecycle methods enforce Principal scope (integration)",
  () => {
    const IN_REPO = "app-vitals/scope-in";
    const OUT_REPO = "app-vitals/scope-out";
    const OTHER_ACCOUNT = "other-account";
    const repoAgent: Principal = {
      agentId: "agent-scoped",
      repos: [IN_REPO],
      accountId: DEFAULT_ACCOUNT_ID,
    };
    async function rejection(
      p: Promise<unknown>,
    ): Promise<Error & { statusCode?: number }> {
      try {
        await p;
      } catch (e) {
        return e as Error & { statusCode?: number };
      }
      throw new Error("expected the call to reject");
    }

    let prisma: PrismaClient;
    let service: PullRequestService;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new PullRequestService(prisma);
      await prisma.pullRequestEvent.deleteMany();
      await prisma.prFinding.deleteMany();
      await prisma.pullRequest.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    function seed(
      repo: string,
      prNumber: number,
      accountId = DEFAULT_ACCOUNT_ID,
      extra: Record<string, unknown> = {},
    ) {
      return prisma.pullRequest.create({
        data: { accountId, repo, prNumber, state: "open", ...extra },
      });
    }

    /** Every id-based lifecycle call, keyed by method name. */
    const calls: Record<
      string,
      (svc: PullRequestService, p: Principal, id: string) => Promise<unknown>
    > = {
      heartbeat: (svc, p, id) => svc.heartbeat(p, id),
      complete: (svc, p, id) => svc.complete(p, id),
      release: (svc, p, id) => svc.release(p, id),
      recordSkip: (svc, p, id) => svc.recordSkip(p, id, "nothing to do"),
      resetSkip: (svc, p, id) => svc.resetSkip(p, id),
      unblock: (svc, p, id) => svc.unblock(p, id),
      recordGate: (svc, p, id) =>
        svc.recordGate(
          p,
          id,
          { phase: "review", outcome: "ok", mode: "report" } as never,
          "tester",
        ),
      recordClosingMessage: (svc, p, id) =>
        svc.recordClosingMessage(
          p,
          id,
          { phase: "review", message: "done" } as never,
          "tester",
        ),
      appendFinding: (svc, p, id) =>
        svc.appendFinding(p, id, {
          ref: "r1",
          disposition: "resolved",
          source: "review",
          evidence: "e",
        }),
      getEvents: (svc, p, id) => svc.getEvents(p, id),
    };

    for (const [name, call] of Object.entries(calls)) {
      it(`${name}: out-of-scope repo is a masking 404 and writes nothing`, async () => {
        const pr = await seed(OUT_REPO, 1, DEFAULT_ACCOUNT_ID, {
          blocked: true,
          blockedReason: "x",
          skipCount: 2,
        });
        const before = await prisma.pullRequest.findUniqueOrThrow({
          where: { id: pr.id },
        });
        const err = await rejection(call(service, repoAgent, pr.id));
        expect(err).toBeInstanceOf(NotFoundError);
        expect(err.message).toBe("pr not found");
        const after = await prisma.pullRequest.findUniqueOrThrow({
          where: { id: pr.id },
        });
        expect(after).toEqual(before);
        expect(await prisma.pullRequestEvent.count()).toBe(0);
        expect(await prisma.prFinding.count()).toBe(0);
      });

      it(`${name}: another account's PR is a masking 404`, async () => {
        const pr = await seed(IN_REPO, 2, OTHER_ACCOUNT);
        const err = await rejection(call(service, repoAgent, pr.id));
        expect(err).toBeInstanceOf(NotFoundError);
        expect(err.message).toBe("pr not found");
      });

      it(`${name}: missing PR is the same 404`, async () => {
        const err = await rejection(call(service, repoAgent, "missing-id"));
        expect(err).toBeInstanceOf(NotFoundError);
        expect(err.message).toBe("pr not found");
      });
    }

    it("in-scope principal and the system principal both reach the PR", async () => {
      const pr = await seed(IN_REPO, 3);
      expect((await service.heartbeat(repoAgent, pr.id)).id).toBe(pr.id);
      expect(
        (await service.recordSkip(SYSTEM_PRINCIPAL, pr.id)).skipCount,
      ).toBe(1);
      expect((await service.getEvents(repoAgent, pr.id)).total).toBeGreaterThan(
        -1,
      );
    });

    it("heartbeat: out-of-scope does not touch heartbeatAt", async () => {
      const pr = await seed(OUT_REPO, 4);
      await service.heartbeat(repoAgent, pr.id).catch(() => {});
      const row = await prisma.pullRequest.findUniqueOrThrow({
        where: { id: pr.id },
      });
      expect(row.heartbeatAt).toBeNull();
    });

    it("claim: out-of-scope repo is 400 and writes no row", async () => {
      const err = await rejection(
        service.claim(
          repoAgent,
          { repo: OUT_REPO, prNumber: 5, commitSha: "sha" },
          () => DEFAULT_ACCOUNT_ID,
        ),
      );
      expect(err.statusCode).toBe(400);
      expect(await prisma.pullRequest.count()).toBe(0);
    });

    it("claimNext: an agent principal never claims an out-of-scope PR", async () => {
      await seed(OUT_REPO, 6, DEFAULT_ACCOUNT_ID, {
        readyForReviewAt: new Date(0).toISOString(),
      });
      const result = await service.claimNext(
        repoAgent,
        { maxConcurrent: 5 },
        DEFAULT_ACCOUNT_ID,
      );
      expect(result).toBeNull();
    });
  },
);
