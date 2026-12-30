/**
 * task-store/src/patrol-finding-service.integration.test.ts
 *
 * Integration tests (real Postgres) for PatrolFindingService (PCR-1.2):
 * upsert creates new findings, continued ones bump occurrenceCount/lastSeen
 * and append (never rewrite) history, a repeated identical upsert is
 * idempotent, and reads filter/page by cursor and respect account + repo scope.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import {
  PatrolFindingService,
  type UpsertPatrolFindingsInput,
} from "./patrol-finding-service.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "app-vitals/shipwright";

function input(
  overrides: Partial<UpsertPatrolFindingsInput> = {},
): UpsertPatrolFindingsInput {
  return {
    accountId: "acct-a",
    cronId: "duplication-patrol",
    repo: REPO,
    observedAt: "2026-11-27T06:00:00.000Z",
    findings: [{ fingerprint: "fp-1", status: "tracking", detail: { n: 1 } }],
    ...overrides,
  };
}

describeOrSkip("PatrolFindingService (integration)", () => {
  let prisma: PrismaClient;
  let service: PatrolFindingService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new PatrolFindingService(prisma);
    await prisma.patrolFinding.deleteMany();
  });

  afterEach(async () => {
    await prisma.patrolFinding.deleteMany();
    await prisma.$disconnect();
  });

  it("creates a new finding with count 1 and a single history entry", async () => {
    const [f] = await service.upsertBatch(input(), SYSTEM_PRINCIPAL);
    expect(f?.occurrenceCount).toBe(1);
    expect(f?.firstSeen).toEqual(f?.lastSeen as Date);
    expect(f?.taskId).toBeNull();
    expect(f?.history).toEqual([
      {
        at: "2026-11-27T06:00:00.000Z",
        status: "tracking",
        occurrenceCount: 1,
      },
    ]);
  });

  it("a continued finding bumps count/lastSeen, updates status and appends history", async () => {
    await service.upsertBatch(input(), SYSTEM_PRINCIPAL);
    const [f] = await service.upsertBatch(
      input({
        observedAt: "2026-11-28T06:00:00.000Z",
        findings: [
          {
            fingerprint: "fp-1",
            status: "ready_to_propose",
            taskId: "T-1",
          },
        ],
      }),
      SYSTEM_PRINCIPAL,
    );
    expect(f?.occurrenceCount).toBe(2);
    expect(f?.status).toBe("ready_to_propose");
    expect(f?.firstSeen.toISOString()).toBe("2026-11-27T06:00:00.000Z");
    expect(f?.lastSeen.toISOString()).toBe("2026-11-28T06:00:00.000Z");
    expect(f?.taskId).toBe("T-1");
    // detail omitted on the second upsert keeps the existing value
    expect(f?.detail).toEqual({ n: 1 });
    expect(f?.history).toEqual([
      {
        at: "2026-11-27T06:00:00.000Z",
        status: "tracking",
        occurrenceCount: 1,
      },
      {
        at: "2026-11-28T06:00:00.000Z",
        status: "ready_to_propose",
        occurrenceCount: 2,
      },
    ]);
    expect(await prisma.patrolFinding.count()).toBe(1);
  });

  it("taskId: omitted keeps the link, null clears it", async () => {
    const at = (day: string, taskId?: string | null) =>
      service.upsertBatch(
        input({
          observedAt: `2026-11-${day}T06:00:00.000Z`,
          findings: [{ fingerprint: "fp-1", status: "open", taskId }],
        }),
        SYSTEM_PRINCIPAL,
      );
    expect((await at("27", "T-1"))[0]?.taskId).toBe("T-1");
    expect((await at("28"))[0]?.taskId).toBe("T-1");
    expect((await at("29", null))[0]?.taskId).toBeNull();
  });

  it("repeating an identical upsert does not corrupt history or inflate the count", async () => {
    const second = input({
      observedAt: "2026-11-28T06:00:00.000Z",
      findings: [{ fingerprint: "fp-1", status: "open" }],
    });
    await service.upsertBatch(input(), SYSTEM_PRINCIPAL);
    const first = await service.upsertBatch(second, SYSTEM_PRINCIPAL);
    const again = await service.upsertBatch(second, SYSTEM_PRINCIPAL);
    expect(again[0]?.occurrenceCount).toBe(2);
    expect(again[0]?.history).toEqual(first[0]?.history);
    // an older observation arriving late is also a no-op
    const late = await service.upsertBatch(input(), SYSTEM_PRINCIPAL);
    expect(late[0]?.occurrenceCount).toBe(2);
    expect(late[0]?.history).toHaveLength(2);
  });

  it("handles a mixed batch of new and continued findings", async () => {
    await service.upsertBatch(input(), SYSTEM_PRINCIPAL);
    const out = await service.upsertBatch(
      input({
        observedAt: "2026-11-28T06:00:00.000Z",
        findings: [
          { fingerprint: "fp-1", status: "tracking" },
          { fingerprint: "fp-2", status: "tracking" },
        ],
      }),
      SYSTEM_PRINCIPAL,
    );
    expect(out.map((f) => [f.fingerprint, f.occurrenceCount])).toEqual([
      ["fp-1", 2],
      ["fp-2", 1],
    ]);
  });

  it("keys by account, cron and repo", async () => {
    await service.upsertBatch(input(), SYSTEM_PRINCIPAL);
    await service.upsertBatch(input({ accountId: "acct-b" }), SYSTEM_PRINCIPAL);
    await service.upsertBatch(
      input({ cronId: "other-patrol" }),
      SYSTEM_PRINCIPAL,
    );
    await service.upsertBatch(
      input({ repo: "app-vitals/other" }),
      SYSTEM_PRINCIPAL,
    );
    expect(await prisma.patrolFinding.count()).toBe(4);
  });

  it("list filters by cron/repo/status and pages by cursor", async () => {
    const findings = Array.from({ length: 5 }, (_, i) => ({
      fingerprint: `fp-${i}`,
      status: i % 2 === 0 ? "tracking" : "open",
    }));
    for (let i = 0; i < 5; i++) {
      await service.upsertBatch(
        input({
          observedAt: `2026-11-2${i}T00:00:00.000Z`,
          findings: [findings[i] as { fingerprint: string; status: string }],
        }),
        SYSTEM_PRINCIPAL,
      );
    }
    await service.upsertBatch(
      input({ cronId: "other-patrol" }),
      SYSTEM_PRINCIPAL,
    );

    const filtered = await service.list(
      {
        cronId: "duplication-patrol",
        repo: REPO,
        status: "tracking",
      },
      SYSTEM_PRINCIPAL,
    );
    expect(filtered.total).toBe(3);

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.list(
        {
          cronId: "duplication-patrol",
          limit: 2,
          cursor,
        },
        SYSTEM_PRINCIPAL,
      );
      seen.push(...page.findings.map((f) => f.fingerprint));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(["fp-4", "fp-3", "fp-2", "fp-1", "fp-0"]);
  });

  it("list filters by severity and olderThan and composes them", async () => {
    await service.upsertBatch(
      input({
        observedAt: "2026-11-01T00:00:00.000Z",
        findings: [
          {
            fingerprint: "old-high",
            status: "open",
            detail: { severity: "high" },
          },
          {
            fingerprint: "old-low",
            status: "open",
            detail: { severity: "low" },
          },
          { fingerprint: "no-detail", status: "open" },
        ],
      }),
      SYSTEM_PRINCIPAL,
    );
    await service.upsertBatch(
      input({
        observedAt: "2026-11-20T00:00:00.000Z",
        findings: [
          {
            fingerprint: "new-high",
            status: "open",
            detail: { severity: "high" },
          },
        ],
      }),
      SYSTEM_PRINCIPAL,
    );
    const fps = async (o: Parameters<typeof service.list>[0]) =>
      (await service.list(o, SYSTEM_PRINCIPAL)).findings
        .map((f) => f.fingerprint)
        .sort();
    expect(await fps({ severity: "high" })).toEqual(["new-high", "old-high"]);
    expect(await fps({ olderThan: "2026-11-10T00:00:00.000Z" })).toEqual([
      "no-detail",
      "old-high",
      "old-low",
    ]);
    expect(
      await fps({
        severity: "high",
        status: "open",
        olderThan: "2026-11-10T00:00:00.000Z",
      }),
    ).toEqual(["old-high"]);
    expect(await fps({})).toHaveLength(4);
    await expect(
      service.list({ olderThan: "nope" }, SYSTEM_PRINCIPAL),
    ).rejects.toThrow("olderThan");
  });

  it("scopes reads by account and repo; a different agent in scope reads the rows", async () => {
    await service.upsertBatch(input(), {
      agentId: "test-agent",
      repos: [REPO],
      accountId: "acct-a",
    });
    expect(
      (
        await service.list(
          {},
          { agentId: "test-agent", repos: [REPO], accountId: "acct-a" },
        )
      ).total,
    ).toBe(1);
    expect(
      (
        await service.list(
          {},
          { agentId: "test-agent", repos: [REPO], accountId: "acct-b" },
        )
      ).total,
    ).toBe(0);
    await expect(
      service.list(
        { repo: REPO },
        { agentId: "test-agent", repos: ["other/repo"], accountId: "acct-a" },
      ),
    ).rejects.toThrow();
    await expect(
      service.upsertBatch(input(), {
        agentId: "test-agent",
        repos: ["other/repo"],
        accountId: "acct-a",
      }),
    ).rejects.toThrow();
  });
});
