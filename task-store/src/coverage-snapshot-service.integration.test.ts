/**
 * task-store/src/coverage-snapshot-service.integration.test.ts
 *
 * Integration tests (real Postgres) for CoverageSnapshotService (CVT-2.1):
 * record() writes computed percentages, the (accountId, repo, commitSha)
 * unique key makes a repeat write an in-place upsert, list() orders newest
 * first with since/repo filters, and every read/write is account-isolated.
 *
 * "Retention": the service has no prune/delete path, so retention here means
 * rows persist across later writes — a re-record keeps the row's id and
 * createdAt, and older snapshots stay listable.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import {
  CoverageSnapshotService,
  type RecordCoverageSnapshotInput,
} from "./coverage-snapshot-service.ts";
import { BadRequestError, ForbiddenError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "app-vitals/shipwright";
const OTHER_REPO = "app-vitals/squadron";

function input(
  overrides: Partial<RecordCoverageSnapshotInput> = {},
): RecordCoverageSnapshotInput {
  return {
    accountId: "acct-a",
    repo: REPO,
    branch: "main",
    commitSha: "sha-1",
    linesCovered: 80,
    linesTotal: 100,
    tool: "bun",
    measuredAt: "2026-11-27T06:00:00.000Z",
    ...overrides,
  };
}

describeOrSkip("CoverageSnapshotService (integration)", () => {
  let prisma: PrismaClient;
  let service: CoverageSnapshotService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new CoverageSnapshotService(prisma);
    await prisma.coverageSnapshot.deleteMany();
  });

  afterEach(async () => {
    await prisma.coverageSnapshot.deleteMany();
    await prisma.$disconnect();
  });

  describe("write", () => {
    it("persists the row with server-computed percentages", async () => {
      const { snapshot, created } = await service.record(
        input({
          branchesCovered: 1,
          branchesTotal: 4,
          functionsCovered: 0,
          functionsTotal: 0,
          runUrl: "https://ci.example/run/1",
        }),
        SYSTEM_PRINCIPAL,
      );
      expect(created).toBe(true);

      const row = await prisma.coverageSnapshot.findUnique({
        where: { id: snapshot.id },
      });
      expect(row?.accountId).toBe("acct-a");
      expect(row?.linesPct).toBe(80);
      expect(row?.branchesPct).toBe(25);
      // A zero total has no meaningful percentage.
      expect(row?.functionsTotal).toBe(0);
      expect(row?.functionsPct).toBeNull();
      expect(row?.runUrl).toBe("https://ci.example/run/1");
      expect(row?.measuredAt.toISOString()).toBe("2026-11-27T06:00:00.000Z");
    });

    it("stores null optional pairs and runUrl when omitted", async () => {
      const { snapshot } = await service.record(input(), SYSTEM_PRINCIPAL);
      expect(snapshot.branchesCovered).toBeNull();
      expect(snapshot.branchesPct).toBeNull();
      expect(snapshot.functionsPct).toBeNull();
      expect(snapshot.runUrl).toBeNull();
    });

    it("rejects invalid input without writing a row", async () => {
      await expect(
        service.record(input({ linesCovered: 101 }), SYSTEM_PRINCIPAL),
      ).rejects.toBeInstanceOf(BadRequestError);
      await expect(
        service.record(
          input({ linesTotal: 0, linesCovered: 0 }),
          SYSTEM_PRINCIPAL,
        ),
      ).rejects.toBeInstanceOf(BadRequestError);
      await expect(
        service.record(input({ branchesCovered: 1 }), SYSTEM_PRINCIPAL),
      ).rejects.toBeInstanceOf(BadRequestError);
      await expect(
        service.record(input({ repo: "not-an-org-repo" }), SYSTEM_PRINCIPAL),
      ).rejects.toBeInstanceOf(BadRequestError);
      expect(await prisma.coverageSnapshot.count()).toBe(0);
    });

    it("rejects a write outside the caller's repo scope", async () => {
      await expect(
        service.record(input(), {
          agentId: "test-agent",
          repos: [OTHER_REPO],
          accountId: "acct-a",
        }),
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(await prisma.coverageSnapshot.count()).toBe(0);
    });
  });

  describe("unique constraint (accountId, repo, commitSha)", () => {
    it("a repeat write for the same key upserts in place", async () => {
      const first = await service.record(input(), SYSTEM_PRINCIPAL);
      const second = await service.record(
        input({ linesCovered: 90, tool: "vitest", branch: "feature" }),
        SYSTEM_PRINCIPAL,
      );

      expect(first.created).toBe(true);
      expect(second.created).toBe(false);
      expect(await prisma.coverageSnapshot.count()).toBe(1);
      expect(second.snapshot.id).toBe(first.snapshot.id);
      expect(second.snapshot.linesCovered).toBe(90);
      expect(second.snapshot.linesPct).toBe(90);
      expect(second.snapshot.tool).toBe("vitest");
      expect(second.snapshot.branch).toBe("feature");
    });

    it("concurrent first writes for one key yield one row, not an error", async () => {
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          service.record(input(), SYSTEM_PRINCIPAL),
        ),
      );
      expect(await prisma.coverageSnapshot.count()).toBe(1);
      expect(new Set(results.map((r) => r.snapshot.id)).size).toBe(1);
    });

    it("the same commit in another account, or another repo, is a separate row", async () => {
      await service.record(input(), SYSTEM_PRINCIPAL);
      const otherAccount = await service.record(
        input({ accountId: "acct-b" }),
        SYSTEM_PRINCIPAL,
      );
      const otherRepo = await service.record(
        input({ repo: OTHER_REPO }),
        SYSTEM_PRINCIPAL,
      );
      expect(otherAccount.created).toBe(true);
      expect(otherRepo.created).toBe(true);
      expect(await prisma.coverageSnapshot.count()).toBe(3);
    });

    it("the database itself rejects a duplicate key", async () => {
      await service.record(input(), SYSTEM_PRINCIPAL);
      const {
        id: _id,
        createdAt: _c,
        ...row
      } = await prisma.coverageSnapshot.findFirstOrThrow();
      await expect(
        (async () => prisma.coverageSnapshot.create({ data: row }))(),
      ).rejects.toThrow();
    });
  });

  describe("list ordering", () => {
    async function seed() {
      await service.record(
        input({ commitSha: "old", measuredAt: "2026-11-25T00:00:00.000Z" }),
        SYSTEM_PRINCIPAL,
      );
      await service.record(
        input({ commitSha: "new", measuredAt: "2026-11-27T00:00:00.000Z" }),
        SYSTEM_PRINCIPAL,
      );
      await service.record(
        input({ commitSha: "mid", measuredAt: "2026-11-26T00:00:00.000Z" }),
        SYSTEM_PRINCIPAL,
      );
    }

    it("returns newest measuredAt first with an accurate total", async () => {
      await seed();
      const { snapshots, total, nextCursor } = await service.list(
        undefined,
        SYSTEM_PRINCIPAL,
      );
      expect(snapshots.map((s) => s.commitSha)).toEqual(["new", "mid", "old"]);
      expect(total).toBe(3);
      expect(nextCursor).toBeNull();
    });

    it("breaks measuredAt ties by id descending", async () => {
      await service.record(input({ commitSha: "a" }), SYSTEM_PRINCIPAL);
      await service.record(input({ commitSha: "b" }), SYSTEM_PRINCIPAL);
      await service.record(input({ commitSha: "c" }), SYSTEM_PRINCIPAL);
      const { snapshots } = await service.list(undefined, SYSTEM_PRINCIPAL);
      const ids = snapshots.map((s) => s.id);
      expect(ids).toEqual([...ids].sort().reverse());
    });

    it("pages with a keyset cursor, visiting each row once", async () => {
      await seed();
      const page1 = await service.list({ limit: 2 }, SYSTEM_PRINCIPAL);
      expect(page1.snapshots.map((s) => s.commitSha)).toEqual(["new", "mid"]);
      expect(page1.nextCursor).toBeTruthy();
      expect(page1.total).toBe(3);

      const page2 = await service.list(
        {
          limit: 2,
          cursor: page1.nextCursor as string,
        },
        SYSTEM_PRINCIPAL,
      );
      expect(page2.snapshots.map((s) => s.commitSha)).toEqual(["old"]);
      expect(page2.nextCursor).toBeNull();
    });

    it("filters by repo and by since (inclusive)", async () => {
      await seed();
      await service.record(
        input({ repo: OTHER_REPO, commitSha: "other" }),
        SYSTEM_PRINCIPAL,
      );

      const byRepo = await service.list({ repo: OTHER_REPO }, SYSTEM_PRINCIPAL);
      expect(byRepo.snapshots.map((s) => s.commitSha)).toEqual(["other"]);
      expect(byRepo.total).toBe(1);

      const since = await service.list(
        {
          repo: REPO,
          since: "2026-11-26T00:00:00.000Z",
        },
        SYSTEM_PRINCIPAL,
      );
      expect(since.snapshots.map((s) => s.commitSha)).toEqual(["new", "mid"]);
      expect(since.total).toBe(2);
    });

    it("latest narrows to the requested repos and ignores out-of-scope ones", async () => {
      await seed();
      await service.record(
        input({ repo: OTHER_REPO, commitSha: "o-1" }),
        SYSTEM_PRINCIPAL,
      );
      const names = async (
        repos: string[] | undefined,
        scope: Parameters<typeof service.latest>[0] = SYSTEM_PRINCIPAL,
      ) => (await service.latest(scope, { repos })).map((s) => s.repo);
      expect(await names([OTHER_REPO])).toEqual([OTHER_REPO]);
      expect(await names([REPO, OTHER_REPO])).toEqual([REPO, OTHER_REPO]);
      expect(await names([])).toEqual([REPO, OTHER_REPO]);
      expect(await names(undefined)).toEqual([REPO, OTHER_REPO]);
      const scoped = {
        agentId: "test-agent",
        repos: [REPO],
        accountId: SYSTEM_PRINCIPAL.accountId,
      };
      expect(await names([OTHER_REPO], scoped)).toEqual([]);
      expect(await names([REPO, OTHER_REPO], scoped)).toEqual([REPO]);
    });

    it("latest returns the newest snapshot per repo", async () => {
      await seed();
      await service.record(
        input({
          repo: OTHER_REPO,
          commitSha: "o-old",
          measuredAt: "2026-11-20T00:00:00.000Z",
        }),
        SYSTEM_PRINCIPAL,
      );
      await service.record(
        input({
          repo: OTHER_REPO,
          commitSha: "o-new",
          measuredAt: "2026-11-21T00:00:00.000Z",
        }),
        SYSTEM_PRINCIPAL,
      );
      const latest = await service.latest(SYSTEM_PRINCIPAL);
      expect(latest.map((s) => `${s.repo}:${s.commitSha}`)).toEqual([
        `${REPO}:new`,
        `${OTHER_REPO}:o-new`,
      ]);
    });
  });

  describe("retention", () => {
    it("a re-record keeps the row's id and createdAt, and older snapshots remain", async () => {
      const first = await service.record(
        input({ commitSha: "keep" }),
        SYSTEM_PRINCIPAL,
      );
      await service.record(
        input({ commitSha: "later", measuredAt: "2026-11-28T00:00:00.000Z" }),
        SYSTEM_PRINCIPAL,
      );
      const again = await service.record(
        input({ commitSha: "keep", linesCovered: 95 }),
        SYSTEM_PRINCIPAL,
      );

      expect(again.snapshot.id).toBe(first.snapshot.id);
      expect(again.snapshot.createdAt.getTime()).toBe(
        first.snapshot.createdAt.getTime(),
      );
      const { snapshots, total } = await service.list(
        undefined,
        SYSTEM_PRINCIPAL,
      );
      expect(total).toBe(2);
      expect(snapshots.map((s) => s.commitSha).sort()).toEqual([
        "keep",
        "later",
      ]);
    });
  });

  describe("account isolation", () => {
    beforeEach(async () => {
      await service.record(
        input({ accountId: "acct-a", commitSha: "a-1" }),
        SYSTEM_PRINCIPAL,
      );
      await service.record(
        input({ accountId: "acct-b", commitSha: "b-1" }),
        SYSTEM_PRINCIPAL,
      );
    });

    it("list only returns the scoped account's rows and total", async () => {
      const scoped = await service.list(
        {},
        { agentId: "test-agent", repos: [REPO], accountId: "acct-a" },
      );
      expect(scoped.snapshots.map((s) => s.commitSha)).toEqual(["a-1"]);
      expect(scoped.total).toBe(1);

      const other = await service.list(
        {},
        { agentId: "test-agent", repos: [REPO], accountId: "acct-b" },
      );
      expect(other.snapshots.map((s) => s.commitSha)).toEqual(["b-1"]);
    });

    it("latest only returns the scoped account's rows", async () => {
      const latest = await service.latest({
        agentId: "test-agent",
        repos: [REPO],
        accountId: "acct-b",
      });
      expect(latest.map((s) => s.commitSha)).toEqual(["b-1"]);
    });

    it("an unknown account sees nothing", async () => {
      const scope = { agentId: null, repos: null, accountId: "acct-zzz" };
      expect((await service.list({}, scope)).total).toBe(0);
      expect(await service.latest(scope)).toEqual([]);
    });

    it("an admin (accountId null) sees every account", async () => {
      expect((await service.list(undefined, SYSTEM_PRINCIPAL)).total).toBe(2);
    });

    it("an out-of-scope or empty repo scope returns nothing", async () => {
      const outOfScope = await service.list(
        { repo: REPO },
        { agentId: "test-agent", repos: [OTHER_REPO], accountId: "acct-a" },
      );
      expect(outOfScope).toEqual({ snapshots: [], total: 0 });
      expect(
        (
          await service.list(
            {},
            { agentId: "test-agent", repos: [], accountId: "acct-a" },
          )
        ).total,
      ).toBe(0);
      expect(
        await service.latest({
          agentId: "test-agent",
          repos: [],
          accountId: "acct-a",
        }),
      ).toEqual([]);
    });
  });
});
