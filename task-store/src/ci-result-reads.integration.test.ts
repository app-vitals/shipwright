/**
 * task-store/src/ci-result-reads.integration.test.ts
 *
 * The CI result list and summary reads against a real Postgres DB: account
 * scoping, each list filter, and the summary arithmetic (flake rate over
 * flakes plus real, the denominator and the unknown share).
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { CiResultReadService } from "./ci-result-read-service.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ACCT = "acct-reads-a";
const OTHER = "acct-reads-b";
const ALL = { agentId: null, accountId: null, repos: null } as const;
const OF_A = { agentId: "agent-test", accountId: ACCT, repos: null } as const;

type Verdict = "flake" | "real" | "unknown" | null;

describeOrSkip("CI result reads (integration)", () => {
  let prisma: PrismaClient;
  let service: CiResultReadService;
  let n = 0;

  async function seed(
    over: {
      accountId?: string;
      repo?: string;
      workflowName?: string;
      phase?: "pre_merge" | "post_merge";
      verdict?: Verdict;
      createdAt?: Date;
    } = {},
  ) {
    n += 1;
    const verdict = over.verdict === undefined ? null : over.verdict;
    return prisma.ciCheckResult.create({
      data: {
        accountId: over.accountId ?? ACCT,
        repo: over.repo ?? "org/one",
        commitSha: `sha${n}`,
        workflowName: over.workflowName ?? "CI",
        phase: over.phase ?? "pre_merge",
        firstConclusion: verdict ? "failure" : "success",
        finalConclusion: verdict === "real" ? "failure" : "success",
        attemptCount: verdict ? 2 : 1,
        verdict,
        createdAt: over.createdAt,
      },
    });
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new CiResultReadService(prisma);
    await prisma.ciCheckResult.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  describe("list", () => {
    it("returns only the caller's account", async () => {
      await seed();
      await seed({ accountId: OTHER });
      const mine = await service.list(OF_A, {});
      expect(mine.results).toHaveLength(1);
      expect(mine.results[0]?.accountId).toBe(ACCT);
      expect(mine.total).toBe(1);
      expect((await service.list(ALL, {})).results).toHaveLength(2);
      const none = await service.list(
        { agentId: "agent-test", accountId: "", repos: null },
        {},
      );
      expect(none.results).toHaveLength(0);
    });

    it("limits an agent to its repos", async () => {
      await seed({ repo: "org/one" });
      await seed({ repo: "org/two" });
      const r = await service.list(
        { agentId: "agent-test", accountId: ACCT, repos: ["org/two"] },
        {},
      );
      expect(r.results.map((x) => x.repo)).toEqual(["org/two"]);
      expect(
        (
          await service.list(
            { agentId: "agent-test", accountId: ACCT, repos: [] },
            {},
          )
        ).results,
      ).toHaveLength(0);
      const outside = await service.list(
        { agentId: "agent-test", accountId: ACCT, repos: ["org/two"] },
        { repo: "org/one" },
      );
      expect(outside.results).toHaveLength(0);
    });

    it("filters by repo, workflow name, phase and verdict", async () => {
      await seed({ repo: "org/one", workflowName: "CI", verdict: "flake" });
      await seed({ repo: "org/two", workflowName: "Lint", verdict: "real" });
      await seed({ workflowName: "CI", phase: "post_merge", verdict: "flake" });
      expect(
        (await service.list(OF_A, { repo: "org/two" })).results,
      ).toHaveLength(1);
      expect(
        (await service.list(OF_A, { workflowName: "Lint" })).results,
      ).toHaveLength(1);
      expect(
        (await service.list(OF_A, { phase: "post_merge" })).results,
      ).toHaveLength(1);
      expect(
        (await service.list(OF_A, { verdict: "flake" })).results,
      ).toHaveLength(2);
      const both = await service.list(OF_A, {
        verdict: "flake",
        phase: "pre_merge",
      });
      expect(both.results).toHaveLength(1);
      expect(both.results[0]?.workflowName).toBe("CI");
    });

    it("filters by a time window on createdAt (since inclusive, until exclusive)", async () => {
      await seed({ createdAt: new Date("2026-12-01T00:00:00Z") });
      await seed({ createdAt: new Date("2026-12-05T00:00:00Z") });
      await seed({ createdAt: new Date("2026-12-09T00:00:00Z") });
      const win = await service.list(OF_A, {
        since: "2026-12-05T00:00:00Z",
        until: "2026-12-09T00:00:00Z",
      });
      expect(win.results.map((r) => r.createdAt.toISOString())).toEqual([
        "2026-12-05T00:00:00.000Z",
      ]);
      expect(
        (await service.list(OF_A, { since: "2026-12-05T00:00:00Z" })).results,
      ).toHaveLength(2);
    });

    it("pages newest first with a cursor", async () => {
      for (const d of ["01", "02", "03"]) {
        await seed({ createdAt: new Date(`2026-12-${d}T00:00:00Z`) });
      }
      const p1 = await service.list(OF_A, { limit: 2 });
      expect(p1.results).toHaveLength(2);
      expect(p1.nextCursor).toBeTruthy();
      const p2 = await service.list(OF_A, {
        limit: 2,
        cursor: p1.nextCursor as string,
      });
      expect(p2.results).toHaveLength(1);
      expect(p2.results[0]?.createdAt.toISOString()).toBe(
        "2026-12-01T00:00:00.000Z",
      );
      expect(p2.nextCursor).toBeNull();
    });
  });

  describe("summary", () => {
    it("computes flake rate over flakes plus real, with denominator and unknown share", async () => {
      for (const v of ["flake", "flake", "flake", "real", "unknown"] as const) {
        await seed({ verdict: v });
      }
      await seed({ verdict: null }); // green first attempt: not counted
      const { groups } = await service.summary(OF_A, {});
      expect(groups).toEqual([
        {
          workflowName: "CI",
          phase: "pre_merge",
          failedFirstAttempt: 5,
          flake: 3,
          real: 1,
          unknown: 1,
          flakeRate: 0.75,
          denominator: 4,
          unknownShare: 0.2,
        },
      ]);
    });

    it("has a null flake rate when there are no flakes and no real failures", async () => {
      await seed({ verdict: "unknown" });
      await seed({ verdict: "unknown" });
      await seed({ workflowName: "Lint", verdict: null });
      const { groups } = await service.summary(OF_A, {});
      const ci = groups.find((g) => g.workflowName === "CI");
      expect(ci).toMatchObject({
        failedFirstAttempt: 2,
        denominator: 0,
        flakeRate: null,
        unknownShare: 1,
      });
      const lint = groups.find((g) => g.workflowName === "Lint");
      expect(lint).toMatchObject({
        failedFirstAttempt: 0,
        denominator: 0,
        flakeRate: null,
        unknownShare: null,
      });
    });

    it("groups by workflow name and phase", async () => {
      await seed({ verdict: "flake" });
      await seed({ phase: "post_merge", verdict: "real" });
      await seed({ workflowName: "Lint", verdict: "flake" });
      const { groups } = await service.summary(OF_A, {});
      expect(groups.map((g) => [g.workflowName, g.phase, g.flakeRate])).toEqual(
        [
          ["CI", "post_merge", 0],
          ["CI", "pre_merge", 1],
          ["Lint", "pre_merge", 1],
        ],
      );
    });

    it("is scoped to the account and honours repo, workflow, phase and window filters", async () => {
      await seed({ verdict: "flake" });
      await seed({ accountId: OTHER, verdict: "real" });
      await seed({ repo: "org/two", verdict: "real" });
      await seed({
        workflowName: "Lint",
        verdict: "real",
        createdAt: new Date("2026-11-01T00:00:00Z"),
      });
      await seed({ phase: "post_merge", verdict: "real" });

      const all = await service.summary(OF_A, {});
      expect(all.groups.reduce((s, g) => s + g.failedFirstAttempt, 0)).toBe(4);

      const repo = await service.summary(OF_A, { repo: "org/two" });
      expect(repo.groups).toHaveLength(1);
      expect(repo.groups[0]?.real).toBe(1);

      const wf = await service.summary(OF_A, { workflowName: "Lint" });
      expect(wf.groups.map((g) => g.workflowName)).toEqual(["Lint"]);

      const ph = await service.summary(OF_A, { phase: "post_merge" });
      expect(ph.groups.map((g) => g.phase)).toEqual(["post_merge"]);

      const win = await service.summary(OF_A, {
        since: "2026-12-01T00:00:00Z",
      });
      expect(win.groups.map((g) => g.workflowName)).not.toContain("Lint");

      const empty = await service.summary(
        { agentId: "agent-test", accountId: ACCT, repos: [] },
        {},
      );
      expect(empty.groups).toEqual([]);
    });
  });
});
