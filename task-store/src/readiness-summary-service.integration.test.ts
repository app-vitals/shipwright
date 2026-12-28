import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
/**
 * task-store/src/readiness-summary-service.integration.test.ts
 *
 * Integration tests (real Postgres) for ReadinessSummaryService (RDY-4.1):
 * the 12-week trend aggregation (each week's latest snapshot per repo) and
 * ownerRunning computed from the system-cron table.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  READINESS_CATALOGUE,
  READINESS_CATALOGUE_VERSION,
  READINESS_OWNERS,
} from "../../plugins/shipwright/scripts/readiness-catalogue.ts";
import { FixedClock } from "./clock.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { ReadinessSnapshotService } from "./readiness-snapshot-service.ts";
import { ReadinessSummaryService } from "./readiness-summary-service.ts";
import { SystemCronService } from "./system-cron-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const NOW = new Date("2026-11-28T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const ALL = { agentId: null, repos: null, accountId: null };

describeOrSkip("ReadinessSummaryService (integration)", () => {
  let prisma: PrismaClient;
  let snapshots: ReadinessSnapshotService;
  let crons: SystemCronService;
  let service: ReadinessSummaryService;

  const record = (
    repo: string,
    level: number,
    ageMs: number,
    over: {
      commitSha?: string;
      checks?: unknown;
      accountId?: string;
      catalogueVersion?: string;
    } = {},
  ) =>
    snapshots.record(
      {
        accountId: over.accountId ?? "default",
        repo,
        commitSha: over.commitSha ?? `${repo}-${ageMs}`,
        level,
        passing: 1,
        failing: 0,
        checks: over.checks ?? [],
        catalogueVersion:
          over.catalogueVersion ?? String(READINESS_CATALOGUE_VERSION),
        measuredAt: ago(ageMs),
      },
      SYSTEM_PRINCIPAL,
    );

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    snapshots = new ReadinessSnapshotService(prisma);
    crons = new SystemCronService(prisma);
    service = new ReadinessSummaryService(prisma, crons, FixedClock(NOW));
    await cleanup();
  });

  afterEach(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  async function cleanup() {
    await prisma.readinessSnapshot.deleteMany();
    await prisma.repoCronRun.deleteMany();
    await prisma.task.deleteMany({ where: { id: { startsWith: "rsum-" } } });
    await prisma.systemCronTrigger.deleteMany();
    await prisma.systemCronDefinition.deleteMany();
  }

  const run = (
    repo: string,
    ageMs: number,
    metrics: Record<string, number>,
    over: { accountId?: string; outcome?: string } = {},
  ) =>
    prisma.repoCronRun.create({
      data: {
        accountId: over.accountId ?? "default",
        cronId: "agent-readiness",
        repo,
        startedAt: new Date(NOW.getTime() - ageMs - 1000),
        finishedAt: new Date(NOW.getTime() - ageMs),
        commitSha: "sha",
        outcome: over.outcome ?? "ok",
        metrics,
      },
    });

  let taskSeq = 0;
  const task = (
    repo: string,
    cron: string,
    status: string,
    over: { hitl?: boolean; accountId?: string; originKind?: string } = {},
  ) =>
    prisma.task.create({
      data: {
        id: `rsum-${++taskSeq}`,
        accountId: over.accountId ?? "default",
        title: "t",
        status: status as never,
        repo,
        hitl: over.hitl ?? false,
        originKind: over.originKind ?? "cron",
        originRef: cron,
      },
    });

  // SCPA-1.3: the owning crons are built-ins, so they are enabled and scoped
  // per account rather than created.
  const mkCron = async (
    id: string,
    over: { enabled?: boolean; repos?: string[]; accountId?: string } = {},
  ) => {
    const accountId = over.accountId ?? DEFAULT_ACCOUNT_ID;
    await crons.setEnabled(
      SYSTEM_PRINCIPAL,
      id,
      over.enabled ?? true,
      accountId,
    );
    if (over.repos)
      await crons.update(
        SYSTEM_PRINCIPAL,
        id,
        { repoScope: "selected", repos: over.repos },
        accountId,
      );
  };

  it("trend has 12 weekly points built from each week's latest snapshot per repo", async () => {
    // Final week (0-7d ago): a goes 1 -> 4 (latest 4), b stays 2 => 1 of 2.
    await record("org/a", 1, 6 * DAY);
    await record("org/a", 4, 1 * DAY);
    await record("org/b", 2, 3 * DAY);
    // Week 2 back (7-14d ago): a=3, b=3 => 100%.
    await record("org/a", 3, 10 * DAY);
    await record("org/b", 3, 9 * DAY);
    // Oldest week (77-84d ago): only c at level 5.
    await record("org/c", 5, 80 * DAY);
    // Outside the 12-week window: ignored.
    await record("org/d", 5, 90 * DAY);

    const { trend } = await service.summary(ALL);
    expect(trend).toHaveLength(12);
    // chronological, contiguous, ending at now
    expect(trend[11]?.weekEnd).toBe(NOW.toISOString());
    for (let i = 1; i < 12; i++) {
      expect(trend[i]?.weekStart).toBe(trend[i - 1]?.weekEnd as string);
    }
    expect(trend[11]).toMatchObject({
      percentAtOrAboveFloor: 50,
      repoCount: 2,
    });
    expect(trend[10]).toMatchObject({
      percentAtOrAboveFloor: 100,
      repoCount: 2,
    });
    expect(trend[0]).toMatchObject({
      percentAtOrAboveFloor: 100,
      repoCount: 1,
    });
    expect(trend[5]).toMatchObject({
      percentAtOrAboveFloor: null,
      repoCount: 0,
    });
  });

  it("keeps older-catalogue snapshots in the trend, flagged with their version", async () => {
    const older = String(READINESS_CATALOGUE_VERSION - 1);
    // Two weeks back: a v(N-1) snapshot. This week: re-scored under the current catalogue.
    await record("org/a", 4, 10 * DAY, { catalogueVersion: older });
    await record("org/a", 4, 1 * DAY);
    await record("org/b", 2, 2 * DAY);

    const { trend } = await service.summary(ALL);
    expect(trend[10]).toMatchObject({
      percentAtOrAboveFloor: 100,
      repoCount: 1,
      catalogueVersions: [READINESS_CATALOGUE_VERSION - 1],
      catalogueChange: true,
    });
    expect(trend[11]).toMatchObject({
      repoCount: 2,
      catalogueVersions: [READINESS_CATALOGUE_VERSION],
      catalogueChange: false,
    });
  });

  it("a repo whose latest snapshot is older-catalogue is rescorePending and not counted at a level", async () => {
    const older = String(READINESS_CATALOGUE_VERSION - 1);
    await record("org/old", 5, DAY, { catalogueVersion: older });
    await record("org/new", 3, DAY);

    const s = await service.summary(ALL);
    const old = s.repos.find((r) => r.repo === "org/old");
    const fresh = s.repos.find((r) => r.repo === "org/new");
    expect(old).toMatchObject({
      stale: true,
      rescorePending: true,
      catalogueVersion: READINESS_CATALOGUE_VERSION - 1,
      cronLevels: null,
    });
    expect(fresh).toMatchObject({
      stale: false,
      rescorePending: false,
      catalogueVersion: READINESS_CATALOGUE_VERSION,
    });
    expect(s.rescorePendingCount).toBe(1);
    expect(s.repoCount).toBe(1);
    expect(s.levelDistribution["5"]).toBe(0);
    expect(s.percentAtOrAboveFloor).toBe(100);
  });

  it("ownerRunning is false for a disabled cron or one not scoped to the repo", async () => {
    await mkCron("entropy-patrol");
    await mkCron("docs-freshness", { enabled: false });
    await mkCron("environments", { repos: ["org/other"] });
    await mkCron("security-patrol", { repos: ["org/a"] });
    const fail = (id: string, owner: string) => ({
      id,
      level: 1,
      result: "fail",
      owner,
    });
    await record("org/a", 0, DAY, {
      checks: [
        fail("c1", "entropy-patrol"),
        fail("c2", "docs-freshness"),
        fail("c3", "environments"),
        fail("c4", "security-patrol"),
        fail("c6", "operator"),
      ],
    });

    const { repos } = await service.summary(ALL);
    const byId = Object.fromEntries(
      (repos[0]?.failingChecks ?? []).map((c) => [c.id, c.ownerRunning]),
    );
    expect(byId).toEqual({
      c1: true,
      c2: false,
      c3: false,
      c4: true,
      c6: true,
    });
  });

  it("reports the owning cron running for failing catalogue checks of entropy, security and duplication", async () => {
    for (const id of [
      "entropy-patrol",
      "security-patrol",
      "duplication-patrol",
    ]) {
      await mkCron(id);
    }
    // Owners mirror what the catalogue emits for these checks.
    const failing = [
      { id: "linter-configured", owner: "entropy-patrol" },
      { id: "default-branch-protected", owner: "security-patrol" },
      { id: "no-stale-duplication-pattern", owner: "duplication-patrol" },
    ];
    const ids = failing.map((c) => c.id);
    await record("org/a", 0, DAY, {
      checks: failing.map((c) => ({ ...c, level: 1, result: "fail" })),
    });
    const { repos } = await service.summary(ALL);
    expect(
      (repos[0]?.failingChecks ?? []).map((c) => [c.id, c.ownerRunning]),
    ).toEqual(ids.map((id) => [id, true]));
  });

  it("a cron in another account does not count as running", async () => {
    await mkCron("entropy-patrol", { accountId: "acct-b" });
    await record("org/a", 0, DAY, {
      checks: [{ id: "c1", level: 1, result: "fail", owner: "entropy-patrol" }],
    });
    const { repos } = await service.summary(ALL);
    expect(repos[0]?.failingChecks[0]?.ownerRunning).toBe(false);
  });

  it("ownerRunning is isolated per account in the summary", async () => {
    await mkCron("entropy-patrol", { accountId: "acct-b" });
    await mkCron("entropy-patrol", { enabled: false });
    const checks = [
      { id: "c1", level: 1, result: "fail", owner: "entropy-patrol" },
    ];
    await record("org/a", 0, DAY, { checks });
    await record("org/a", 0, DAY, { checks, accountId: "acct-b" });
    const own = await service.summary({
      agentId: "test-agent",
      repos: ["org/a"],
      accountId: "default",
    });
    // acct-b's enabled cron must not leak into the default account's view.
    expect(own.repos).toHaveLength(1);
    expect(own.repos[0]?.failingChecks[0]?.ownerRunning).toBe(false);
    expect(own.repos[0]?.anyOwnerRunning).toBe(false);
    const other = await service.summary({
      agentId: "test-agent",
      repos: ["org/a"],
      accountId: "acct-b",
    });
    expect(other.repos[0]?.failingChecks[0]?.ownerRunning).toBe(true);
  });

  it("an agent whose repos miss a selected cron's repos sees out_of_scope, not disabled", async () => {
    await mkCron("environments", { repos: ["org/other"] });
    await record("org/a", 0, DAY, {
      checks: [{ id: "c1", level: 1, result: "fail", owner: "environments" }],
    });
    const { repos } = await service.summary({
      agentId: "test-agent",
      repos: ["org/a"],
      accountId: "default",
    });
    const env = repos[0]?.crons.find((c) => c.cron === "environments");
    expect(env?.cronOff).toBe("out_of_scope");
    expect(repos[0]?.failingChecks[0]?.ownerRunning).toBe(false);
  });

  it("a missing cron definition reads disabled unscoped and out_of_scope repo-scoped", async () => {
    await record("org/a", 0, DAY, {
      checks: [{ id: "c1", level: 1, result: "fail", owner: "environments" }],
    });
    const pick = (r: Awaited<ReturnType<typeof service.summary>>) =>
      r.repos[0]?.crons.find((c) => c.cron === "environments")?.cronOff;
    // No stored row: an unscoped caller has no definition for the cron.
    expect(pick(await service.summary(ALL))).toBe("disabled");
    // Selected scope on other repos: narrowed away for a repo-scoped caller.
    await mkCron("environments", { repos: ["org/other"] });
    const scoped = await service.summary({
      agentId: "test-agent",
      repos: ["org/a"],
      accountId: "default",
    });
    expect(pick(scoped)).toBe("out_of_scope");
  });

  describe("level change", () => {
    it("compares with the newest run finished at or before each window start", async () => {
      await record("org/a", 4, DAY);
      // Newest at-or-before each start wins; runs inside the window are ignored.
      await run("org/a", 100 * DAY, { level: 0 });
      await run("org/a", 40 * DAY, { level: 1 });
      await run("org/a", 10 * DAY, { level: 2 });
      await run("org/a", 3 * DAY, { level: 3 });
      await run("org/a", 12 * 60 * 60 * 1000, { level: 4 });
      const change = async (days?: number) =>
        (await service.summary(ALL, { changeWindowDays: days })).repos[0]
          ?.levelChange;
      expect(await change(1)).toBe(1); // run 3d ago (level 3)
      expect(await change(7)).toBe(2); // run 10d ago (level 2)
      expect(await change(30)).toBe(3); // run 40d ago (level 1)
      expect(await change()).toBe(3); // default is 30
      expect(await change(90)).toBe(4); // run 100d ago (level 0)
      const s = await service.summary(ALL, { changeWindowDays: 7 });
      expect(s.changeWindowDays).toBe(7);
      expect((await service.summary(ALL)).changeWindowDays).toBe(30);
    });

    it("a run finished exactly at the window start counts", async () => {
      await record("org/a", 3, DAY);
      await run("org/a", 7 * DAY, { level: 1 });
      const { repos } = await service.summary(ALL, { changeWindowDays: 7 });
      expect(repos[0]?.levelChange).toBe(2);
    });

    it("is null with no earlier run, a failed-only run, or a stale repo", async () => {
      await record("org/none", 3, DAY);
      await record("org/failed", 3, DAY);
      await run("org/failed", 10 * DAY, {}, { outcome: "failed" });
      await record("org/stale", 3, 8 * DAY);
      await run("org/stale", 40 * DAY, { level: 1 });
      await run("org/none", DAY / 2, { level: 1 });
      const { repos } = await service.summary(ALL);
      expect(
        Object.fromEntries(repos.map((r) => [r.repo, r.levelChange])),
      ).toEqual({
        "org/none": null,
        "org/failed": null,
        "org/stale": null,
      });
    });

    it("ignores another account's runs", async () => {
      await record("org/a", 3, DAY);
      await run("org/a", 10 * DAY, { level: 0 }, { accountId: "acct-b" });
      const { repos } = await service.summary(ALL);
      expect(repos[0]?.levelChange).toBeNull();
    });
  });

  describe("per-cron status inputs", () => {
    const passAll = (failing: Record<string, string> = {}) =>
      READINESS_CATALOGUE.map((c) => ({
        id: c.id,
        level: c.level,
        owner: c.owner,
        result: failing[c.id] ? "fail" : "pass",
        ...(failing[c.id] ? { reason: failing[c.id] } : {}),
      }));

    it("emits one entry per owning cron with level, cronOff, next-level failure, task counts and session", async () => {
      await mkCron("entropy-patrol");
      await mkCron("docs-freshness", { enabled: false });
      await mkCron("environments", { repos: ["org/other"] });
      await mkCron("security-patrol", { repos: ["org/a"] });
      await record("org/a", 1, DAY, {
        checks: passAll({ "linter-configured": "no linter config" }),
      });
      await run("org/a", 10 * DAY, {
        level: 0,
        level_entropy_patrol: 0,
        level_docs_freshness: 5,
      });
      await task("org/a", "entropy-patrol", "pending");
      await task("org/a", "entropy-patrol", "blocked");
      await task("org/a", "entropy-patrol", "in_progress", { hitl: true });
      await task("org/a", "entropy-patrol", "done"); // closed: not counted
      await task("org/b", "entropy-patrol", "pending"); // other repo
      await task("org/a", "security-patrol", "pr_open");
      await task("org/a", "entropy-patrol", "pending", { originKind: "human" });

      const { repos } = await service.summary(ALL, { changeWindowDays: 7 });
      const a = repos[0];
      expect(a?.crons.map((c) => c.cron)).toEqual([...READINESS_OWNERS]);
      const by = Object.fromEntries((a?.crons ?? []).map((c) => [c.cron, c]));
      expect(by["entropy-patrol"]).toEqual({
        cron: "entropy-patrol",
        level: 0,
        levelChange: 0,
        cronOff: null,
        failingAtNextLevel: true,
        openTasks: 3,
        waitingTasks: 2,
        session: "entropy-patrol-a",
      });
      expect(by["docs-freshness"]).toMatchObject({
        level: 5,
        levelChange: 0,
        cronOff: "disabled",
        failingAtNextLevel: false,
        openTasks: 0,
      });
      expect(by.environments?.cronOff).toBe("out_of_scope");
      expect(by["security-patrol"]).toMatchObject({
        cronOff: null,
        openTasks: 1,
        waitingTasks: 0,
      });
      // A built-in the account never stored a row for resolves disabled.
      expect(by["error-patrol"]?.cronOff).toBe("disabled");
      expect(a?.anyOwnerRunning).toBe(true);
      expect(a?.failingChecks[0]).toMatchObject({
        id: "linter-configured",
        title: "Linter configured",
        reason: "no linter config",
      });
    });

    it("anyOwnerRunning is false when no owning cron is enabled and in scope", async () => {
      await mkCron("entropy-patrol", { enabled: false });
      await mkCron("docs-freshness", { repos: ["org/other"] });
      await record("org/a", 1, DAY, { checks: passAll() });
      const { repos } = await service.summary(ALL);
      expect(repos[0]?.anyOwnerRunning).toBe(false);
    });

    it("a stale repo has no cron entries", async () => {
      await record("org/a", 1, 8 * DAY, { checks: passAll() });
      const { repos } = await service.summary(ALL);
      expect(repos[0]?.crons).toEqual([]);
    });

    it("task counts follow the caller's repo and account scope", async () => {
      await mkCron("entropy-patrol");
      await record("org/a", 1, DAY, { checks: passAll() });
      await record("org/b", 1, DAY, { checks: passAll() });
      await task("org/a", "entropy-patrol", "pending");
      await task("org/b", "entropy-patrol", "pending");
      await task("org/a", "entropy-patrol", "pending", { accountId: "acct-b" });
      const scoped = await service.summary({
        agentId: "test-agent",
        repos: ["org/a"],
        accountId: "default",
      });
      expect(scoped.repos.map((r) => r.repo)).toEqual(["org/a"]);
      const open = (r?: { crons: { cron: string; openTasks: number }[] }) =>
        r?.crons.find((c) => c.cron === "entropy-patrol")?.openTasks;
      expect(open(scoped.repos[0])).toBe(1);
      const all = await service.summary(ALL);
      expect(open(all.repos.find((r) => r.repo === "org/b"))).toBe(1);
    });
  });
});
