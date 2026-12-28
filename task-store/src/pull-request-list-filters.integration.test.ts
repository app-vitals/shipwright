/**
 * PullRequestService.list `verdict`, `session` and `blocked=false` filters
 * against a real Postgres DB. `total` counts the filtered set and cursors stay
 * correct. Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO_A = "org/list-a";
const REPO_B = "org/list-b";

describeOrSkip("PullRequestService.list new filters (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;

  async function pr(
    id: string,
    repo: string,
    prNumber: number,
    extra: Record<string, unknown> = {},
  ) {
    await prisma.pullRequest.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id,
        repo,
        prNumber,
        createdAt: new Date(Date.UTC(2026, 0, prNumber)),
        ...extra,
      },
    });
  }

  async function task(
    id: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id,
        title: id,
        status: "pending",
        ...extra,
      },
    });
  }

  async function clean() {
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.task.deleteMany({ where: { id: { startsWith: "lf-" } } });
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await clean();
    // verdicts
    await pr("lf-1", REPO_A, 1, { verdictOutcome: "perfect" });
    await pr("lf-2", REPO_A, 2, { verdictOutcome: "missed" });
    await pr("lf-3", REPO_A, 3, { verdictOutcome: "perfect" });
    await pr("lf-4", REPO_B, 4, { verdictOutcome: "perfect" });
    await pr("lf-5", REPO_B, 5, { verdictOutcome: "missed" });
    await pr("lf-6", REPO_A, 6, { verdictOutcome: "blank" });
    // session: lf-1 by taskId, lf-2 by repo#pr fallback, lf-4 other session
    await task("lf-t1", { session: "sess-x", repo: REPO_A, pr: 1 });
    await prisma.pullRequest.update({
      where: { id: "lf-1" },
      data: { taskId: "lf-t1" },
    });
    await task("lf-t2", { session: "sess-x", repo: REPO_A, pr: 2 });
    await task("lf-t3", { session: "sess-x" }); // linked by taskId only
    await prisma.pullRequest.update({
      where: { id: "lf-3" },
      data: { taskId: "lf-t3" },
    });
    await task("lf-t4", { session: "sess-y", repo: REPO_B, pr: 4 });
    // blocked: lf-5 row flag, lf-6 via blocked linked task (lf-t6)
    await prisma.pullRequest.update({
      where: { id: "lf-5" },
      data: { blocked: true },
    });
    await task("lf-t6", {
      status: "blocked",
      repo: REPO_A,
      pr: 6,
      session: "sess-y",
    });
    service = new PullRequestService(prisma);
  });

  afterEach(async () => {
    await clean();
    await prisma.$disconnect();
  });

  const ids = (r: { prs: { id: string }[] }) => r.prs.map((p) => p.id);

  describe("verdict", () => {
    it("narrows to perfect and counts the filtered set", async () => {
      const r = await service.list(SYSTEM_PRINCIPAL, { verdict: "perfect" });
      expect(ids(r)).toEqual(["lf-1", "lf-3", "lf-4"]);
      expect(r.total).toBe(3);
    });
    it("narrows to missed", async () => {
      const r = await service.list(SYSTEM_PRINCIPAL, { verdict: "missed" });
      expect(ids(r)).toEqual(["lf-2", "lf-5"]);
      expect(r.total).toBe(2);
    });
    it("composes with repo scope", async () => {
      const r = await service.list(SYSTEM_PRINCIPAL, {
        verdict: "perfect",
        repo: REPO_B,
      });
      expect(ids(r)).toEqual(["lf-4"]);
      expect(r.total).toBe(1);
    });
    it("pages with a keyset cursor and a filtered total", async () => {
      const p1 = await service.list(SYSTEM_PRINCIPAL, {
        verdict: "perfect",
        limit: 2,
      });
      expect(ids(p1)).toEqual(["lf-1", "lf-3"]);
      expect(p1.total).toBe(3);
      expect(p1.nextCursor).not.toBeNull();
      const p2 = await service.list(SYSTEM_PRINCIPAL, {
        verdict: "perfect",
        limit: 2,
        cursor: p1.nextCursor as string,
      });
      expect(ids(p2)).toEqual(["lf-4"]);
      expect(p2.total).toBe(3);
      expect(p2.nextCursor).toBeNull();
    });
  });

  describe("session", () => {
    it("matches by linked taskId and by repo#pr fallback", async () => {
      const r = await service.list(SYSTEM_PRINCIPAL, { session: "sess-x" });
      expect(ids(r)).toEqual(["lf-1", "lf-2", "lf-3"]);
      expect(r.total).toBe(3);
    });
    it("repo#pr fallback keys on repo, not just the PR number", async () => {
      // Same number as lf-2 (REPO_A#2) but in REPO_B, with no sess-x task.
      await pr("lf-7", REPO_B, 2, {
        createdAt: new Date(Date.UTC(2026, 0, 7)),
      });
      const r = await service.list(SYSTEM_PRINCIPAL, { session: "sess-x" });
      expect(ids(r)).toEqual(["lf-1", "lf-2", "lf-3"]);
      expect(r.total).toBe(3);
    });
    it("composes with repo scope", async () => {
      const r = await service.list(SYSTEM_PRINCIPAL, {
        session: "sess-y",
        repo: REPO_B,
      });
      expect(ids(r)).toEqual(["lf-4"]);
      expect(r.total).toBe(1);
    });
    it("composes with verdict", async () => {
      const r = await service.list(SYSTEM_PRINCIPAL, {
        session: "sess-x",
        verdict: "perfect",
      });
      expect(ids(r)).toEqual(["lf-1", "lf-3"]);
    });
    it("returns nothing for an unknown session", async () => {
      const r = await service.list(SYSTEM_PRINCIPAL, { session: "nope" });
      expect(r.prs).toEqual([]);
      expect(r.total).toBe(0);
    });
    it("pages with a filtered total", async () => {
      const p1 = await service.list(SYSTEM_PRINCIPAL, {
        session: "sess-x",
        limit: 2,
      });
      expect(ids(p1)).toEqual(["lf-1", "lf-2"]);
      expect(p1.total).toBe(3);
      const p2 = await service.list(SYSTEM_PRINCIPAL, {
        session: "sess-x",
        limit: 2,
        cursor: p1.nextCursor as string,
      });
      expect(ids(p2)).toEqual(["lf-3"]);
      expect(p2.nextCursor).toBeNull();
    });
  });

  describe("blocked=false", () => {
    it("is the exact complement of blocked=true", async () => {
      const yes = await service.list(SYSTEM_PRINCIPAL, { blocked: true });
      const no = await service.list(SYSTEM_PRINCIPAL, { blocked: false });
      expect(ids(yes)).toEqual(["lf-5", "lf-6"]);
      expect(ids(no)).toEqual(["lf-1", "lf-2", "lf-3", "lf-4"]);
      expect(no.total).toBe(4);
      expect(yes.total + no.total).toBe(6);
    });
    it("composes with repo scope and verdict", async () => {
      const r = await service.list(SYSTEM_PRINCIPAL, {
        blocked: false,
        repo: REPO_A,
        verdict: "perfect",
      });
      expect(ids(r)).toEqual(["lf-1", "lf-3"]);
      expect(r.total).toBe(2);
    });
    it("pages the in-memory set with a correct total", async () => {
      const p1 = await service.list(SYSTEM_PRINCIPAL, {
        blocked: false,
        limit: 3,
      });
      expect(ids(p1)).toEqual(["lf-1", "lf-2", "lf-3"]);
      expect(p1.total).toBe(4);
      const p2 = await service.list(SYSTEM_PRINCIPAL, {
        blocked: false,
        limit: 3,
        cursor: p1.nextCursor as string,
      });
      expect(ids(p2)).toEqual(["lf-4"]);
      expect(p2.nextCursor).toBeNull();
    });
  });

  it("combines blocked=true, session and verdict", async () => {
    const r = await service.list(SYSTEM_PRINCIPAL, {
      blocked: true,
      session: "sess-y",
      verdict: "missed",
    });
    // lf-6 is blank, lf-5 is not in sess-y's tasks
    expect(r.prs).toEqual([]);
    expect(r.total).toBe(0);
  });

  it("without the new params behaves as before", async () => {
    const r = await service.list(SYSTEM_PRINCIPAL, {});
    expect(r.total).toBe(6);
    expect(ids(r)).toEqual(["lf-1", "lf-2", "lf-3", "lf-4", "lf-5", "lf-6"]);
  });

  describe("verdictFrom / verdictTo (quality-PR anchor)", () => {
    const FROM = "2026-03-01T00:00:00.000Z";
    const TO = "2026-03-08T00:00:00.000Z";
    const at = (iso: string) => ({ mergedAt: iso });

    async function seed() {
      await prisma.pullRequest.deleteMany();
      // merged verdicts anchor on mergedAt
      await pr("va-m-before", REPO_A, 11, {
        verdictOutcome: "perfect",
        ...at("2026-02-28T23:59:59.999Z"),
      });
      await pr("va-m-from", REPO_A, 12, {
        verdictOutcome: "perfect",
        ...at(FROM),
      });
      await pr("va-m-mid", REPO_A, 13, {
        verdictOutcome: "missed",
        ...at("2026-03-04T00:00:00.000Z"),
      });
      await pr("va-m-to", REPO_A, 14, {
        verdictOutcome: "blank",
        ...at(TO),
      });
      await pr("va-m-after", REPO_A, 15, {
        verdictOutcome: "perfect",
        ...at("2026-03-08T00:00:00.001Z"),
      });
      // merged verdicts ignore verdictEvaluatedAt, even when it conflicts
      await pr("va-m-eval-in", REPO_A, 17, {
        verdictOutcome: "perfect",
        ...at("2026-02-20T00:00:00.000Z"),
        verdictEvaluatedAt: "2026-03-04T00:00:00.000Z",
      });
      await pr("va-m-eval-out", REPO_A, 18, {
        verdictOutcome: "perfect",
        ...at("2026-03-04T00:00:00.000Z"),
        verdictEvaluatedAt: "2026-04-01T00:00:00.000Z",
      });
      // closed without merge anchors on verdictEvaluatedAt, not mergedAt
      await pr("va-c-before", REPO_A, 21, {
        verdictOutcome: "closed_without_merge",
        verdictEvaluatedAt: "2026-02-28T23:59:59.999Z",
      });
      await pr("va-c-from", REPO_A, 22, {
        verdictOutcome: "closed_without_merge",
        verdictEvaluatedAt: FROM,
      });
      await pr("va-c-to", REPO_A, 23, {
        verdictOutcome: "closed_without_merge",
        verdictEvaluatedAt: TO,
      });
      await pr("va-c-after", REPO_A, 24, {
        verdictOutcome: "closed_without_merge",
        verdictEvaluatedAt: "2026-03-08T00:00:00.001Z",
      });
      await pr("va-c-ignores-merged", REPO_A, 25, {
        verdictOutcome: "closed_without_merge",
        verdictEvaluatedAt: "2026-04-01T00:00:00.000Z",
        ...at("2026-03-04T00:00:00.000Z"),
      });
      // no verdict: no anchor, never in a window even with an in-range time
      await pr("va-n-merged", REPO_A, 31, at("2026-03-04T00:00:00.000Z"));
      await pr("va-n-evaluated", REPO_A, 32, {
        verdictEvaluatedAt: "2026-03-04T00:00:00.000Z",
      });
      // verdict but no usable anchor time
      await pr("va-m-no-time", REPO_A, 33, { verdictOutcome: "perfect" });
      await pr("va-c-no-time", REPO_A, 34, {
        verdictOutcome: "closed_without_merge",
        ...at("2026-03-04T00:00:00.000Z"),
      });
    }

    it("places exactly the PRs qualityPrAnchor would, inclusive at both bounds", async () => {
      await seed();
      const r = await service.list(SYSTEM_PRINCIPAL, {
        verdictFrom: FROM,
        verdictTo: TO,
      });
      expect(ids(r).sort()).toEqual(
        [
          "va-m-from",
          "va-m-mid",
          "va-m-to",
          "va-m-eval-out",
          "va-c-from",
          "va-c-to",
        ].sort(),
      );
      expect(r.total).toBe(6);
    });

    it("accepts a GitHub second-precision mergedAt at the upper bound", async () => {
      await seed();
      await pr("va-m-sec", REPO_A, 16, {
        verdictOutcome: "perfect",
        mergedAt: "2026-03-08T00:00:00Z",
      });
      const r = await service.list(SYSTEM_PRINCIPAL, {
        verdictFrom: FROM,
        verdictTo: TO,
      });
      expect(ids(r)).toContain("va-m-sec");
    });

    it("bounds each side on its own", async () => {
      await seed();
      const from = await service.list(SYSTEM_PRINCIPAL, { verdictFrom: TO });
      expect(ids(from).sort()).toEqual(
        [
          "va-m-to",
          "va-m-after",
          "va-c-to",
          "va-c-after",
          "va-c-ignores-merged",
        ].sort(),
      );
      const to = await service.list(SYSTEM_PRINCIPAL, { verdictTo: FROM });
      expect(ids(to).sort()).toEqual(
        [
          "va-m-before",
          "va-m-from",
          "va-m-eval-in",
          "va-c-before",
          "va-c-from",
        ].sort(),
      );
    });

    it("composes with other filters", async () => {
      await seed();
      const r = await service.list(SYSTEM_PRINCIPAL, {
        verdictFrom: FROM,
        verdictTo: TO,
        verdict: "missed",
      });
      expect(ids(r)).toEqual(["va-m-mid"]);
    });

    it("rejects an unparseable bound", async () => {
      await expect(
        service.list(SYSTEM_PRINCIPAL, { verdictFrom: "nope" }),
      ).rejects.toThrow(/verdictFrom/);
    });

    it("without the params returns every PR as before", async () => {
      await seed();
      const r = await service.list(SYSTEM_PRINCIPAL, {});
      expect(r.total).toBe(16);
    });
  });
});
