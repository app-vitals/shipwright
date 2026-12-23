/**
 * task-store/src/advisory-sibling-finding-read-service.integration.test.ts
 *
 * The advisory sibling finding list against a real Postgres DB: advisory-only,
 * account and repo scope, the repo/since/siblingRepo/verification filters,
 * cursor paging (including rows sharing a createdAt), the pass fields joined
 * from ReviewerOutcome, and that originalText is never returned.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AdvisorySiblingFindingReadService } from "./advisory-sibling-finding-read-service.ts";
import { BadRequestError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ACCT_A = "acct-as-a";
const ACCT_B = "acct-as-b";
const REPO_1 = "org/as-one";
const REPO_2 = "org/as-two";
const OF_A = { agentId: null, accountId: ACCT_A, repos: null } as const;
const OF_B = { agentId: null, accountId: ACCT_B, repos: null } as const;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

describeOrSkip("AdvisorySiblingFindingReadService (integration)", () => {
  let prisma: PrismaClient;
  let service: AdvisorySiblingFindingReadService;
  let prs: Record<string, string>;
  let position = 0;

  async function resetTables() {
    await prisma.reviewFinding.deleteMany();
    await prisma.reviewerOutcome.deleteMany();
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

  async function finding(
    accountId: string,
    repo: string,
    createdAt: Date,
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
        title: "finding",
        advisory: true,
        siblingsRelied: ["org/sib"],
        createdAt,
        ...over,
      },
    });
  }

  async function walk(
    scope: Parameters<AdvisorySiblingFindingReadService["list"]>[0],
    filter: { limit: number; repo?: string },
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
    service = new AdvisorySiblingFindingReadService(prisma);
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

  it("returns only advisory findings and never originalText", async () => {
    await finding(ACCT_A, REPO_1, at(0), { originalText: "private code" });
    await finding(ACCT_A, REPO_1, at(1), {
      advisory: false,
      siblingsRelied: [],
    });
    const res = await service.list(OF_A, {});
    expect(res.total).toBe(1);
    expect(res.findings).toHaveLength(1);
    expect("originalText" in (res.findings[0] as object)).toBe(false);
    expect(JSON.stringify(res)).not.toContain("private code");
  });

  it("joins the pass fields from the reviewer outcomes of the same pass", async () => {
    const f = await finding(ACCT_A, REPO_1, at(0));
    const other = await finding(ACCT_A, REPO_1, at(1), {
      passKey: "commit:def",
    });
    await prisma.reviewerOutcome.create({
      data: {
        accountId: ACCT_A,
        repo: REPO_1,
        prRecordId: f.prRecordId,
        passKey: "commit:abc",
        reviewerType: "code",
        returnedCount: 1,
        survivedCount: 1,
        postedCount: 1,
        verdict: "COMMENT",
        totalFindings: 1,
        siblingMode: "available",
        siblingsOffered: ["org/sib"],
        privateScanStatus: "clean",
        privateScanReason: "none found",
        privateScanMs: 1200,
      },
    });
    const res = await service.list(OF_A, {});
    const byId = new Map(res.findings.map((x) => [x.id, x]));
    expect(byId.get(f.id)).toMatchObject({
      siblingsRelied: ["org/sib"],
      siblingMode: "available",
      siblingsOffered: ["org/sib"],
      privateScanStatus: "clean",
      privateScanReason: "none found",
      privateScanMs: 1200,
    });
    expect(byId.get(other.id)).toMatchObject({
      siblingMode: null,
      siblingsOffered: [],
      privateScanStatus: null,
      privateScanMs: null,
    });
  });

  it("scopes to the account", async () => {
    const a = await finding(ACCT_A, REPO_1, at(0));
    const b = await finding(ACCT_B, REPO_1, at(0));
    expect((await service.list(OF_A, {})).findings.map((x) => x.id)).toEqual([
      a.id,
    ]);
    expect((await service.list(OF_B, {})).findings.map((x) => x.id)).toEqual([
      b.id,
    ]);
    expect(
      (await service.list({ agentId: null, accountId: "", repos: null }, {}))
        .total,
    ).toBe(0);
  });

  it("scopes to the token's repos", async () => {
    const f1 = await finding(ACCT_A, REPO_1, at(0));
    await finding(ACCT_A, REPO_2, at(1));
    const scoped = {
      agentId: "test-agent",
      accountId: ACCT_A,
      repos: [REPO_1],
    };
    expect((await service.list(scoped, {})).findings.map((x) => x.id)).toEqual([
      f1.id,
    ]);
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

  it("filters by repo, since, siblingRepo and verification", async () => {
    const f1 = await finding(ACCT_A, REPO_1, at(0));
    const f2 = await finding(ACCT_A, REPO_2, at(5), {
      siblingsRelied: ["org/other", "org/sib"],
    });
    const f3 = await finding(ACCT_A, REPO_1, at(10), {
      verification: "dropped",
      siblingsRelied: ["org/other"],
    });
    const ids = async (f: Parameters<typeof service.list>[1]) =>
      (await service.list(OF_A, f)).findings.map((x) => x.id);
    expect(await ids({ repo: REPO_2 })).toEqual([f2.id]);
    expect(await ids({ since: at(5).toISOString() })).toEqual([f2.id, f3.id]);
    expect(await ids({ until: at(10).toISOString() })).toEqual([f1.id, f2.id]);
    expect(
      await ids({ since: at(5).toISOString(), until: at(10).toISOString() }),
    ).toEqual([f2.id]);
    expect(await ids({ siblingRepo: "org/other" })).toEqual([f2.id, f3.id]);
    expect(await ids({ siblingRepo: "org/sib" })).toEqual([f1.id, f2.id]);
    expect(await ids({ verification: "dropped" })).toEqual([f3.id]);
    expect(
      await ids({ siblingRepo: "org/other", verification: "verified" }),
    ).toEqual([f2.id]);
  });

  it("returns every finding exactly once across pages, including shared createdAt", async () => {
    const made = [];
    for (let i = 0; i < 6; i++) made.push(await finding(ACCT_A, REPO_1, at(5)));
    made.push(await finding(ACCT_A, REPO_1, at(1)));
    const pages = await walk(OF_A, { limit: 3 });
    expect(pages.map((p) => p.length)).toEqual([3, 3, 1]);
    const all = pages.flat();
    expect(new Set(all)).toEqual(new Set(made.map((m) => m.id)));
    expect(all[0]).toBe(made[6]?.id as string);
    const first = await service.list(OF_A, { limit: 3 });
    expect(first.total).toBe(7);
  });

  it("rejects a bad cursor", async () => {
    await expect(
      (async () => service.list(OF_A, { cursor: "!" }))(),
    ).rejects.toBeInstanceOf(BadRequestError);
  });
});
