/**
 * task-store/src/write-account-stamping.integration.test.ts
 *
 * The readiness-snapshot, coverage-snapshot, cron-run, patrol-finding and
 * document services own write-account resolution (routes only parse the
 * body's admin override). Covers agent stamping over a client value, the
 * admin override (body over ?accountId=), the no-account 422/403 and the
 * documents ambiguous-account error, against a real Postgres DB.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import type { AccountLookup } from "./account-lookup.ts";
import { CoverageSnapshotService } from "./coverage-snapshot-service.ts";
import { DocumentService } from "./document-service.ts";
import { AccountChoiceRequiredError, ForbiddenError } from "./errors.ts";
import { PatrolFindingService } from "./patrol-finding-service.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { ReadinessSnapshotService } from "./readiness-snapshot-service.ts";
import { RepoCronRunService } from "./repo-cron-run-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const A = "acct-ws-a";
const B = "acct-ws-b";
const REPO = "org/a";

const agent: Principal = { agentId: "ag", repos: [REPO], accountId: A };
const noAccessAgent: Principal = {
  agentId: "ag",
  repos: [REPO],
  accountId: "",
};
/** An admin whose ?accountId= narrowed it to B (principalFromContext). */
const adminQueryB: Principal = { ...SYSTEM_PRINCIPAL, accountId: B };

const lookup: AccountLookup = async (repos) => ({
  repos: repos.map((repo) => ({
    repo,
    accountIds: repo === "org/a" ? [A] : repo === "org/b" ? [B] : [],
  })),
  singleAccount: false,
  singleAccountId: null,
});

const readiness = (accountId?: string) => ({
  accountId,
  repo: REPO,
  commitSha: "sha-ws",
  level: 1,
  passing: 1,
  failing: 0,
  checks: [],
  catalogueVersion: "v1",
});
const coverage = (accountId?: string) => ({
  accountId,
  repo: REPO,
  branch: "main",
  commitSha: "sha-ws",
  linesCovered: 1,
  linesTotal: 2,
  tool: "bun",
});
const cronRun = (accountId?: string) => ({
  accountId,
  cronId: "ws-cron",
  repo: REPO,
  startedAt: "2026-11-27T06:00:00.000Z",
  finishedAt: "2026-11-27T06:01:00.000Z",
  commitSha: "sha-ws",
  outcome: "ok",
  metrics: {},
});
const patrol = (accountId?: string) => ({
  accountId,
  cronId: "ws-cron",
  repo: REPO,
  findings: [{ fingerprint: "fp-ws", status: "tracking" }],
});

describeOrSkip("write-account resolution in services (integration)", () => {
  let prisma: PrismaClient;
  let readinessSvc: ReadinessSnapshotService;
  let coverageSvc: CoverageSnapshotService;
  let cronSvc: RepoCronRunService;
  let patrolSvc: PatrolFindingService;
  let docSvc: DocumentService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    readinessSvc = new ReadinessSnapshotService(prisma);
    coverageSvc = new CoverageSnapshotService(prisma);
    cronSvc = new RepoCronRunService(prisma);
    patrolSvc = new PatrolFindingService(prisma);
    docSvc = new DocumentService(prisma);
    await prisma.readinessSnapshot.deleteMany();
    await prisma.coverageSnapshot.deleteMany();
    await prisma.repoCronRun.deleteMany();
    await prisma.patrolFinding.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.planDocument.deleteMany();
    await prisma.session.deleteMany();
  });

  afterEach(async () => {
    await prisma.readinessSnapshot.deleteMany();
    await prisma.coverageSnapshot.deleteMany();
    await prisma.repoCronRun.deleteMany();
    await prisma.patrolFinding.deleteMany();
    await prisma.planDocument.deleteMany();
    await prisma.session.deleteMany();
    await prisma.$disconnect();
  });

  type Writer = (
    p: Principal,
    accountId?: string,
  ) => Promise<{ accountId: string }>;
  const writers: Record<string, Writer> = {
    readiness: async (p, a) =>
      (await readinessSvc.record(readiness(a), p)).snapshot,
    coverage: async (p, a) =>
      (await coverageSvc.record(coverage(a), p)).snapshot,
    "cron-runs": (p, a) => cronSvc.record(cronRun(a), p),
    "patrol-findings": async (p, a) =>
      (await patrolSvc.upsertBatch(patrol(a), p))[0] as { accountId: string },
  };

  for (const [name, write] of Object.entries(writers)) {
    describe(name, () => {
      it("agent stamps its own account, ignoring a client override", async () => {
        expect((await write(agent, B)).accountId).toBe(A);
      });

      it("agent without an account is a 403", async () => {
        await expect(write(noAccessAgent)).rejects.toBeInstanceOf(
          ForbiddenError,
        );
      });

      it("admin override wins over the ?accountId= on the principal", async () => {
        expect((await write(adminQueryB, A)).accountId).toBe(A);
      });

      it("admin falls back to the principal's ?accountId=", async () => {
        expect((await write(adminQueryB)).accountId).toBe(B);
      });

      it("admin with no account is a 422 account_required", async () => {
        const err = await write(SYSTEM_PRINCIPAL).catch((e) => e);
        expect(err).toBeInstanceOf(AccountChoiceRequiredError);
        expect(err.statusCode).toBe(422);
        expect(err.details.reason).toBe("account_required");
      });
    });
  }

  describe("documents", () => {
    const spec = (repo: string, extra: Record<string, unknown> = {}) => ({
      session: "ws-sess",
      kind: "spec" as const,
      number: 1,
      repo,
      path: "planning/ws-sess/SPEC-0001.md",
      ...extra,
    });

    it("agent stamps its own account", async () => {
      const doc = await docSvc.create(spec(REPO), agent, {
        accountLookup: lookup,
      });
      expect(doc.accountId).toBe(A);
    });

    it("admin ?accountId= wins over the repo lookup", async () => {
      const doc = await docSvc.create(spec(REPO), adminQueryB, {
        accountLookup: lookup,
      });
      expect(doc.accountId).toBe(B);
    });

    it("admin resolves the account from the repo lookup", async () => {
      const doc = await docSvc.create(spec("org/b"), SYSTEM_PRINCIPAL, {
        accountLookup: lookup,
      });
      expect(doc.accountId).toBe(B);
    });

    it("repos spanning accounts are an ambiguous-account 422", async () => {
      const err = await docSvc
        .create(spec(REPO, { repos: ["org/b"] }), SYSTEM_PRINCIPAL, {
          accountLookup: lookup,
        })
        .catch((e) => e);
      expect(err).toBeInstanceOf(AccountChoiceRequiredError);
      expect(err.statusCode).toBe(422);
      expect(await prisma.planDocument.count()).toBe(0);
    });

    it("admin with no lookup is a 422 account_required", async () => {
      const err = await docSvc
        .create(spec(REPO), SYSTEM_PRINCIPAL)
        .catch((e) => e);
      expect(err).toBeInstanceOf(AccountChoiceRequiredError);
      expect(err.details.reason).toBe("account_required");
    });

    it("a document with no repo falls to the principal's account, else 422", async () => {
      const err = await docSvc
        .create(spec(""), SYSTEM_PRINCIPAL, { accountLookup: lookup })
        .catch((e) => e);
      expect(err).toBeInstanceOf(AccountChoiceRequiredError);
    });
  });
});
