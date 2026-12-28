/**
 * task-store/src/review-finding-read-service.integration.test.ts
 *
 * The paged review-finding list (metrics quality tab 6.3) against a real
 * Postgres DB: every finding exactly once across pages (including rows that
 * share a createdAt), account scoping with two accounts, the createdAt window,
 * the repo filter and repo scope, and a bad cursor.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BadRequestError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { ReviewFindingReadService } from "./review-finding-read-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ACCT_A = "acct-rf-a";
const ACCT_B = "acct-rf-b";
const REPO_1 = "org/rf-one";
const REPO_2 = "org/rf-two";
const OF_A = { agentId: null, accountId: ACCT_A, repos: null } as const;
const OF_B = { agentId: null, accountId: ACCT_B, repos: null } as const;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

describeOrSkip("ReviewFindingReadService (integration)", () => {
  let prisma: PrismaClient;
  let service: ReviewFindingReadService;
  let prs: Record<string, string>;

  async function resetTables() {
    await prisma.reviewFinding.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
  }

  async function pr(accountId: string, repo: string, prNumber: number) {
    const row = await prisma.pullRequest.create({
      data: { accountId, repo, prNumber },
    });
    prs[`${accountId}|${repo}`] = row.id;
  }

  let position = 0;
  async function finding(
    accountId: string,
    repo: string,
    createdAt: Date,
    title = "finding",
    over: Record<string, unknown> = {},
  ) {
    position += 1;
    return prisma.reviewFinding.create({
      data: {
        accountId,
        repo,
        prRecordId: prs[`${accountId}|${repo}`] as string,
        passKey: "commit:abc",
        position,
        reviewers: ["code"],
        verification: "verified",
        posted: true,
        title,
        createdAt,
        ...over,
      },
    });
  }

  /** Follow nextCursor to the end; returns every page's ids. */
  async function walk(
    scope: Parameters<ReviewFindingReadService["list"]>[0],
    filter: { limit: number; repo?: string; from?: string; to?: string },
  ): Promise<string[][]> {
    const pages: string[][] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const res = await service.list(scope, { ...filter, cursor });
      pages.push(res.findings.map((f) => f.id));
      if (res.nextCursor === null) return pages;
      cursor = res.nextCursor;
    }
    throw new Error("cursor walk did not terminate");
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new ReviewFindingReadService(prisma);
    prs = {};
    position = 0;
    await resetTables();
    await pr(ACCT_A, REPO_1, 1);
    await pr(ACCT_A, REPO_2, 2);
    await pr(ACCT_B, REPO_1, 3);
  });

  afterEach(async () => {
    await resetTables();
    await prisma.$disconnect();
  });

  it("never returns originalText, even when the row stores it", async () => {
    const made = await finding(ACCT_A, REPO_1, at(0));
    await prisma.reviewFinding.update({
      where: { id: made.id },
      data: { originalText: "private code" },
    });
    const res = await service.list(OF_A, {});
    expect(res.findings).toHaveLength(1);
    expect("originalText" in (res.findings[0] as object)).toBe(false);
  });

  it("returns every finding exactly once across pages, oldest first", async () => {
    const made = [];
    for (let i = 0; i < 7; i++) made.push(await finding(ACCT_A, REPO_1, at(i)));
    const pages = await walk(OF_A, { limit: 3 });
    expect(pages.map((p) => p.length)).toEqual([3, 3, 1]);
    expect(pages.flat()).toEqual(made.map((m) => m.id));
  });

  it("does not skip or repeat rows that share a createdAt", async () => {
    const made = [];
    for (let i = 0; i < 6; i++) made.push(await finding(ACCT_A, REPO_1, at(5)));
    made.push(await finding(ACCT_A, REPO_1, at(1)));
    const ids = (await walk(OF_A, { limit: 2 })).flat();
    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7);
    expect(new Set(ids)).toEqual(new Set(made.map((m) => m.id)));
    expect(ids[0]).toBe(made[6]?.id as string);
  });

  it("reports total across pages and a null cursor on the last page", async () => {
    for (let i = 0; i < 4; i++) await finding(ACCT_A, REPO_1, at(i));
    const first = await service.list(OF_A, { limit: 2 });
    expect([first.findings.length, first.total]).toEqual([2, 4]);
    expect(first.nextCursor).not.toBeNull();
    const exact = await service.list(OF_A, { limit: 4 });
    expect(exact.nextCursor).toBeNull();
  });

  it("keeps two accounts apart, pages included", async () => {
    const a = [];
    const b = [];
    for (let i = 0; i < 5; i++) {
      a.push(await finding(ACCT_A, REPO_1, at(i * 2)));
      b.push(await finding(ACCT_B, REPO_1, at(i * 2 + 1)));
    }
    expect((await walk(OF_A, { limit: 2 })).flat()).toEqual(a.map((r) => r.id));
    expect((await walk(OF_B, { limit: 2 })).flat()).toEqual(b.map((r) => r.id));
    const all = await service.list(
      { agentId: null, accountId: null, repos: null },
      { limit: 100 },
    );
    expect(all.total).toBe(10);
    const none = await service.list(
      { agentId: null, accountId: "", repos: null },
      {},
    );
    expect(none.findings).toEqual([]);
  });

  it("filters by createdAt window: from inclusive, to exclusive", async () => {
    for (let i = 0; i < 5; i++) await finding(ACCT_A, REPO_1, at(i));
    const res = await service.list(OF_A, {
      from: at(1).toISOString(),
      to: at(3).toISOString(),
    });
    expect(res.findings.map((f) => f.createdAt.getTime())).toEqual([
      at(1).getTime(),
      at(2).getTime(),
    ]);
    expect(res.total).toBe(2);
  });

  it("filters by repo and respects an agent's repo scope", async () => {
    await finding(ACCT_A, REPO_1, at(0));
    await finding(ACCT_A, REPO_2, at(1));
    const one = await service.list(OF_A, { repo: REPO_2 });
    expect(one.findings.map((f) => f.repo)).toEqual([REPO_2]);
    const scoped = {
      agentId: "test-agent",
      accountId: ACCT_A,
      repos: [REPO_1],
    };
    expect(
      (await service.list(scoped, {})).findings.map((f) => f.repo),
    ).toEqual([REPO_1]);
    expect((await service.list(scoped, { repo: REPO_2 })).total).toBe(0);
    expect(
      (
        await service.list(
          { agentId: "test-agent", accountId: ACCT_A, repos: [] },
          {},
        )
      ).total,
    ).toBe(0);
  });

  describe("group filters", () => {
    async function ids(
      filter: Parameters<ReviewFindingReadService["list"]>[1],
    ) {
      const res = await service.list(OF_A, filter);
      return { ids: res.findings.map((f) => f.title), total: res.total };
    }

    beforeEach(async () => {
      await finding(ACCT_A, REPO_1, at(0), "a", {
        severity: "critical",
        category: "security",
        reviewers: ["code", "security"],
      });
      await finding(ACCT_A, REPO_1, at(1), "b", {
        severity: "suggestion",
        posted: false,
        verification: "dropped",
        reviewers: [],
      });
      await finding(ACCT_A, REPO_1, at(2), "c", {
        severity: null,
        posted: false,
        verification: "verified",
      });
      await finding(ACCT_A, REPO_1, at(3), "d", {
        posted: false,
        verification: "unverified",
      });
    });

    it("filters by severity, with not recorded matching null", async () => {
      expect(await ids({ severity: "critical" })).toEqual({
        ids: ["a"],
        total: 1,
      });
      expect((await ids({ severity: "not recorded" })).ids).toEqual(["c", "d"]);
    });

    it("filters by category, with not recorded matching null", async () => {
      expect(await ids({ category: "security" })).toEqual({
        ids: ["a"],
        total: 1,
      });
      expect((await ids({ category: "not recorded" })).total).toBe(3);
    });

    it("filters by reviewer, counting a multi-reviewer finding under each", async () => {
      expect((await ids({ reviewer: "security" })).ids).toEqual(["a"]);
      expect((await ids({ reviewer: "code" })).ids).toEqual(["a", "c", "d"]);
      expect((await ids({ reviewer: "not recorded" })).ids).toEqual(["b"]);
    });

    it("filters by verification group and rejects an unknown one", async () => {
      expect((await ids({ verification: "posted" })).ids).toEqual(["a"]);
      expect((await ids({ verification: "dropped" })).ids).toEqual(["b"]);
      expect((await ids({ verification: "verified, not posted" })).ids).toEqual(
        ["c"],
      );
      expect((await ids({ verification: "unverified" })).ids).toEqual(["d"]);
      await expect(
        (async () => service.list(OF_A, { verification: "nope" }))(),
      ).rejects.toThrow(BadRequestError);
    });

    it("ANDs filters and keeps total on the filtered set", async () => {
      const res = await ids({ reviewer: "code", verification: "unverified" });
      expect(res).toEqual({ ids: ["d"], total: 1 });
    });
  });

  it("rejects a malformed cursor and bad timestamps", async () => {
    await expect(service.list(OF_A, { cursor: "nope" })).rejects.toThrow(
      BadRequestError,
    );
    await expect(service.list(OF_A, { from: "garbage" })).rejects.toThrow(
      BadRequestError,
    );
    await expect(service.list(OF_A, { to: "garbage" })).rejects.toThrow(
      BadRequestError,
    );
  });

  describe("derived outcome", () => {
    async function threaded(threadId: string | null, posted = true) {
      const made = await finding(ACCT_A, REPO_1, at(0));
      await prisma.reviewFinding.update({
        where: { id: made.id },
        data: { threadId, posted },
      });
      return made.id;
    }
    async function ledger(
      ref: string,
      disposition: "resolved" | "rejected" | "superseded",
      source: "review" | "patch" = "patch",
      atIso = "2026-12-01T00:00:00.000Z",
    ) {
      await prisma.prFinding.create({
        data: {
          prRecordId: prs[`${ACCT_A}|${REPO_1}`] as string,
          ref,
          disposition,
          source,
          evidence: "e",
          at: atIso,
        },
      });
    }
    async function outcome() {
      return (await service.list(OF_A, {})).findings[0]?.outcome;
    }
    async function setState(state: "open" | "merged" | "closed") {
      await prisma.pullRequest.update({
        where: { id: prs[`${ACCT_A}|${REPO_1}`] as string },
        data: { state },
      });
    }

    it("reads fixed for a patch resolved entry on the thread", async () => {
      await threaded("T1");
      await ledger("thread:T1@3", "resolved");
      expect(await outcome()).toBe("fixed");
    });

    it("reads rejected for a patch rejected entry", async () => {
      await threaded("T1");
      await ledger("thread:T1@3", "rejected");
      expect(await outcome()).toBe("rejected");
    });

    it("the latest entry wins and other threads and review-source rows are ignored", async () => {
      await threaded("T1");
      await ledger(
        "thread:T1@1",
        "rejected",
        "patch",
        "2026-12-01T00:00:00.000Z",
      );
      await ledger(
        "thread:T1@2",
        "resolved",
        "patch",
        "2026-12-02T00:00:00.000Z",
      );
      await ledger(
        "thread:T10@1",
        "rejected",
        "patch",
        "2026-12-03T00:00:00.000Z",
      );
      await ledger(
        "thread:T1@3",
        "rejected",
        "review",
        "2026-12-04T00:00:00.000Z",
      );
      expect(await outcome()).toBe("fixed");
    });

    it("reads open at merge for a merged PR with no entry", async () => {
      await threaded("T1");
      await setState("merged");
      expect(await outcome()).toBe("open at merge");
    });

    it("reads not posted and unknown", async () => {
      await threaded("T1", false);
      expect(await outcome()).toBe("not posted");
      await prisma.reviewFinding.deleteMany();
      await threaded(null);
      expect(await outcome()).toBe("unknown");
      await prisma.reviewFinding.deleteMany();
      await threaded("T1");
      expect(await outcome()).toBe("unknown");
    });
  });
});
