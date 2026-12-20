/**
 * task-store/src/repo-cron-run-service.integration.test.ts
 *
 * Integration tests (real Postgres) for RepoCronRunService (PCR-1.1): the
 * log is append-only (two records for one cron+repo are two rows), /latest
 * returns the newer ok/no_op run with machineState, and failed runs and other
 * accounts are skipped.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import {
  type RecordRepoCronRunInput,
  RepoCronRunService,
} from "./repo-cron-run-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "app-vitals/shipwright";

function input(
  overrides: Partial<RecordRepoCronRunInput> = {},
): RecordRepoCronRunInput {
  return {
    accountId: "acct-a",
    cronId: "error-patrol",
    repo: REPO,
    startedAt: "2026-11-27T06:00:00.000Z",
    finishedAt: "2026-11-27T06:01:00.000Z",
    commitSha: "abc",
    outcome: "ok",
    metrics: { scanned: 3, auto: 1, review: 0, plan: 0 },
    machineState: { page: 2 },
    ...overrides,
  };
}

describeOrSkip("RepoCronRunService (integration)", () => {
  let prisma: PrismaClient;
  let service: RepoCronRunService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new RepoCronRunService(prisma);
    await prisma.repoCronRun.deleteMany();
  });

  afterEach(async () => {
    await prisma.repoCronRun.deleteMany();
    await prisma.$disconnect();
  });

  it("two records for the same (cronId, repo) create two rows; latest returns the newer ok one", async () => {
    await service.record(input({ commitSha: "older" }), SYSTEM_PRINCIPAL);
    await service.record(
      input({ commitSha: "newer", finishedAt: "2026-11-27T07:00:00.000Z" }),
      SYSTEM_PRINCIPAL,
    );
    expect(await prisma.repoCronRun.count()).toBe(2);

    const latest = await service.latest("error-patrol", REPO, SYSTEM_PRINCIPAL);
    expect(latest?.commitSha).toBe("newer");
    expect(latest?.machineState).toEqual({ page: 2 });
  });

  it("latest skips failed runs and returns null when none is ok/no_op", async () => {
    await service.record(input({ outcome: "failed" }), SYSTEM_PRINCIPAL);
    expect(
      await service.latest("error-patrol", REPO, SYSTEM_PRINCIPAL),
    ).toBeNull();
    await service.record(
      input({ outcome: "no_op", finishedAt: "2026-11-26T00:00:00.000Z" }),
      SYSTEM_PRINCIPAL,
    );
    await service.record(
      input({ outcome: "failed", finishedAt: "2026-11-28T00:00:00.000Z" }),
      SYSTEM_PRINCIPAL,
    );
    expect(
      (await service.latest("error-patrol", REPO, SYSTEM_PRINCIPAL))?.outcome,
    ).toBe("no_op");
  });

  it("scopes by account and repo", async () => {
    await service.record(input({ accountId: "acct-b" }), SYSTEM_PRINCIPAL);
    expect(
      await service.latest("error-patrol", REPO, {
        agentId: "test-agent",
        repos: [REPO],
        accountId: "acct-a",
      }),
    ).toBeNull();
    expect(
      await service.latest("error-patrol", REPO, {
        agentId: "test-agent",
        repos: ["other/repo"],
        accountId: "acct-b",
      }),
    ).toBeNull();
  });

  it("list omits machineState unless includeDetail", async () => {
    await service.record(input(), SYSTEM_PRINCIPAL);
    const plain = await service.list(undefined, SYSTEM_PRINCIPAL);
    expect("machineState" in (plain.runs[0] as object)).toBe(false);
    const detail = await service.list(
      { includeDetail: true },
      SYSTEM_PRINCIPAL,
    );
    expect(detail.runs[0]?.machineState).toEqual({ page: 2 });
  });

  it("latestByRepo returns the newest run per repo, any outcome, without machineState", async () => {
    const OTHER = "app-vitals/other";
    await service.record(input({ commitSha: "a-old" }), SYSTEM_PRINCIPAL);
    await service.record(
      input({
        commitSha: "a-new",
        outcome: "failed",
        finishedAt: "2026-11-28T00:00:00.000Z",
      }),
      SYSTEM_PRINCIPAL,
    );
    await service.record(
      input({ repo: OTHER, commitSha: "b-only" }),
      SYSTEM_PRINCIPAL,
    );
    await service.record(
      input({ cronId: "other-cron", commitSha: "x" }),
      SYSTEM_PRINCIPAL,
    );

    const runs = await service.latestByRepo(
      "error-patrol",
      undefined,
      SYSTEM_PRINCIPAL,
    );
    expect(runs.map((r) => [r.repo, r.commitSha])).toEqual([
      [OTHER, "b-only"],
      [REPO, "a-new"],
    ]);
    expect("machineState" in (runs[0] as object)).toBe(false);
  });

  it("latestByRepo breaks finishedAt ties deterministically by id", async () => {
    const a = await service.record(
      input({ commitSha: "tie-1" }),
      SYSTEM_PRINCIPAL,
    );
    const b = await service.record(
      input({ commitSha: "tie-2" }),
      SYSTEM_PRINCIPAL,
    );
    const [run] = await service.latestByRepo(
      "error-patrol",
      undefined,
      SYSTEM_PRINCIPAL,
    );
    expect(run?.id).toBe(a.id > b.id ? a.id : b.id);
  });

  it("latestByRepo is empty for a cron with no runs", async () => {
    await service.record(input(), SYSTEM_PRINCIPAL);
    expect(
      await service.latestByRepo("never-ran", undefined, SYSTEM_PRINCIPAL),
    ).toEqual([]);
  });

  it("latestByRepo honours the repos filter, account and repo scope", async () => {
    const OTHER = "app-vitals/other";
    await service.record(input(), SYSTEM_PRINCIPAL);
    await service.record(input({ repo: OTHER }), SYSTEM_PRINCIPAL);
    await service.record(
      input({ accountId: "acct-b", commitSha: "b-acct" }),
      SYSTEM_PRINCIPAL,
    );

    const filtered = await service.latestByRepo(
      "error-patrol",
      [OTHER],
      SYSTEM_PRINCIPAL,
    );
    expect(filtered.map((r) => r.repo)).toEqual([OTHER]);

    const scoped = await service.latestByRepo("error-patrol", undefined, {
      agentId: "test-agent",
      repos: [REPO],
      accountId: "acct-a",
    });
    expect(scoped.map((r) => [r.repo, r.accountId])).toEqual([
      [REPO, "acct-a"],
    ]);

    expect(
      await service.latestByRepo("error-patrol", [OTHER], {
        agentId: "test-agent",
        repos: [REPO],
        accountId: "acct-a",
      }),
    ).toEqual([]);
  });

  it("latestByRepo rejects more repos than the cap", async () => {
    const many = Array.from({ length: 501 }, (_, i) => `org/r${i}`);
    await expect(
      service.latestByRepo("error-patrol", many, SYSTEM_PRINCIPAL),
    ).rejects.toThrow(/at most/);
  });
});
