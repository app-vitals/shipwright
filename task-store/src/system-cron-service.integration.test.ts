// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these tests assert that literal ${x} sequences in templates are NOT evaluated
/**
 * task-store/src/system-cron-service.integration.test.ts
 *
 * Integration tests (real Postgres) for SystemCronService.fire() (SCR-1.1):
 *   - one fire claims a (cronId, scheduledFor) slot and creates one task per
 *     repo with deterministic ids and a rendered description
 *   - N concurrent fires for the same slot produce exactly one claim and one
 *     set of tasks — the losers get claimed:false and create nothing
 *   - a fire that fails mid-transaction leaves nothing behind (no trigger row,
 *     no tasks), so a retry claims the slot cleanly with no duplicate tasks
 *
 * Fault injection uses a per-test wrapper around the real PrismaClient handed
 * to the service's constructor — no mock.module(), no global overrides.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import type { TaskStatus } from "./index.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import {
  DEFAULT_SYSTEM_CRONS,
  MAX_FIRE_REPOS,
  SystemCronService,
} from "./system-cron-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

const CRON_ID = "scr-it-audit";
const SCHEDULED_FOR = "2026-11-14T09:00:00Z";
const SLOT = "20261114T090000Z";
const REPOS = ["acme/widgets", "acme/gadgets", "other-org/thing"];
const ACCOUNT = "acct-scr";

async function cleanup(prisma: PrismaClient): Promise<void> {
  await prisma.systemCronTrigger.deleteMany();
  await prisma.systemCronDefinition.deleteMany();
  await prisma.task.deleteMany({ where: { id: { startsWith: "SC-" } } });
}

/** Closes every open scan task so the next slot is not skipped as in-flight. */
async function closeScanTasks(prisma: PrismaClient): Promise<void> {
  await prisma.task.updateMany({
    where: { id: { startsWith: "SC-" } },
    data: { status: "done" },
  });
}

/**
 * Wraps `prisma` so the first `failures` interactive transactions throw from
 * inside the callback right after the task bulk-insert — i.e. after both the
 * trigger row and the tasks were written, so a correct implementation must
 * roll both back.
 */
function failingPrisma(prisma: PrismaClient, failures: number): PrismaClient {
  let remaining = failures;
  return new Proxy(prisma, {
    get(target, prop, receiver) {
      if (prop !== "$transaction") return Reflect.get(target, prop, receiver);
      return (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
        // biome-ignore lint/suspicious/noExplicitAny: forwarding the interactive-transaction overload
        (target.$transaction as any)(async (tx: any) => {
          const result = await fn(tx);
          if (remaining > 0) {
            remaining--;
            throw new Error("injected failure after task insert");
          }
          return result;
        }, opts);
    },
  });
}

describeOrSkip("SystemCronService.fire (integration)", () => {
  let prisma: PrismaClient;
  let service: SystemCronService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new SystemCronService(prisma, undefined, undefined, ACCOUNT);
    await cleanup(prisma);
    await prisma.systemCronDefinition.create({
      data: {
        id: CRON_ID,
        accountId: "acct-scr",
        name: "Dependency audit",
        schedule: "0 9 * * *",
        timezone: "UTC",
        enabled: true,
        titleTemplate: "Dependency audit: {repo}",
        descriptionTemplate:
          "Audit {repo} dependencies. Leave ${x} {{x}} {other} alone.",
      },
    });
  });

  afterEach(async () => {
    await cleanup(prisma);
    await prisma.$disconnect();
  });

  it("claims the slot and creates one task per repo with deterministic ids", async () => {
    const result = await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: SCHEDULED_FOR,
        repos: REPOS,
      },
      ACCOUNT,
    );

    expect(result.claimed).toBe(true);
    expect(result.slot).toBe(SLOT);
    expect(result.scheduledFor).toBe("2026-11-14T09:00:00.000Z");
    expect([...result.taskIds].sort()).toEqual(
      [
        `SC-${CRON_ID}-${SLOT}-acme-widgets`,
        `SC-${CRON_ID}-${SLOT}-acme-gadgets`,
        `SC-${CRON_ID}-${SLOT}-other-org-thing`,
      ].sort(),
    );

    const task = await prisma.task.findUniqueOrThrow({
      where: { id: `SC-${CRON_ID}-${SLOT}-acme-widgets` },
    });
    // PLU-2.5: system-cron tasks carry typed origin provenance.
    expect(task.originKind).toBe("cron");
    expect(task.originRef).toBe(CRON_ID);
    expect(task).not.toHaveProperty("owner");
    expect(task.title).toBe("Dependency audit: acme/widgets");
    expect(task.description).toBe(
      "Audit acme/widgets dependencies. Leave ${x} {{x}} {other} alone.",
    );
    expect(task.repo).toBe("acme/widgets");
    expect(task.kind).toBe("command");
    expect(task.hitl).toBe(false);
    expect(task.assignee).toBeNull();
    expect(task.status).toBe("pending");
    expect(task.accountId).toBe("acct-scr");
    expect(task.branch).toBe(
      `feat/sc-${CRON_ID}-${SLOT}-acme-widgets`.toLowerCase(),
    );

    const triggers = await prisma.systemCronTrigger.findMany({
      where: { cronId: CRON_ID },
    });
    expect(triggers).toHaveLength(1);
    expect(triggers[0].scheduledFor.toISOString()).toBe(
      "2026-11-14T09:00:00.000Z",
    );
  });

  it("a second fire for the same slot returns claimed:false and creates nothing", async () => {
    await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      { scheduledFor: SCHEDULED_FOR, repos: REPOS },
      ACCOUNT,
    );
    const again = await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: SCHEDULED_FOR,
        repos: [...REPOS, "acme/new-repo"],
      },
      ACCOUNT,
    );

    expect(again.claimed).toBe(false);
    expect(again.taskIds).toEqual([]);
    expect(
      await prisma.task.count({ where: { id: { startsWith: "SC-" } } }),
    ).toBe(REPOS.length);
  });

  it("N concurrent fires for one slot produce one claim and one set of tasks", async () => {
    const N = 8;
    // Each caller gets its own client (own pool) so the inserts genuinely race
    // across separate connections rather than queueing on one.
    const clients = Array.from({ length: N }, () =>
      createPrismaClient(TEST_DB as string),
    );
    try {
      const results = await Promise.all(
        clients.map((client) =>
          new SystemCronService(client, undefined, undefined, ACCOUNT).fire(
            SYSTEM_PRINCIPAL,
            CRON_ID,
            {
              scheduledFor: SCHEDULED_FOR,
              repos: REPOS,
            },
            ACCOUNT,
          ),
        ),
      );

      const winners = results.filter((r) => r.claimed);
      const losers = results.filter((r) => !r.claimed);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(N - 1);
      expect(winners[0].taskIds).toHaveLength(REPOS.length);
      for (const loser of losers) expect(loser.taskIds).toEqual([]);

      expect(
        await prisma.systemCronTrigger.count({ where: { cronId: CRON_ID } }),
      ).toBe(1);
      expect(
        await prisma.task.count({ where: { id: { startsWith: "SC-" } } }),
      ).toBe(REPOS.length);
    } finally {
      await Promise.all(clients.map((c) => c.$disconnect()));
    }
  });

  it("a fire that fails mid-transaction leaves nothing behind, and a retry is safe", async () => {
    const flaky = new SystemCronService(
      failingPrisma(prisma, 1),
      undefined,
      undefined,
      ACCOUNT,
    );

    await expect(
      flaky.fire(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        { scheduledFor: SCHEDULED_FOR, repos: REPOS },
        ACCOUNT,
      ),
    ).rejects.toThrow("injected failure after task insert");

    // Rolled back as a unit: no trigger row, no tasks.
    expect(await prisma.systemCronTrigger.count()).toBe(0);
    expect(
      await prisma.task.count({ where: { id: { startsWith: "SC-" } } }),
    ).toBe(0);

    // Retry (same wrapper, failure budget now spent) claims cleanly.
    const retry = await flaky.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: SCHEDULED_FOR,
        repos: REPOS,
      },
      ACCOUNT,
    );
    expect(retry.claimed).toBe(true);
    expect(retry.taskIds).toHaveLength(REPOS.length);

    // A further retry after success is a no-op — still exactly one set.
    const again = await flaky.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: SCHEDULED_FOR,
        repos: REPOS,
      },
      ACCOUNT,
    );
    expect(again.claimed).toBe(false);
    expect(await prisma.systemCronTrigger.count()).toBe(1);
    expect(
      await prisma.task.count({ where: { id: { startsWith: "SC-" } } }),
    ).toBe(REPOS.length);
  });

  it("distinct slots for the same cron each get their own tasks", async () => {
    const a = await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: "2026-11-14T09:00:00Z",
        repos: ["acme/widgets"],
      },
      ACCOUNT,
    );
    await closeScanTasks(prisma);
    const b = await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: "2026-11-15T09:00:00Z",
        repos: ["acme/widgets"],
      },
      ACCOUNT,
    );
    expect(a.claimed).toBe(true);
    expect(b.claimed).toBe(true);
    expect(a.taskIds).toEqual([`SC-${CRON_ID}-20261114T090000Z-acme-widgets`]);
    expect(b.taskIds).toEqual([`SC-${CRON_ID}-20261115T090000Z-acme-widgets`]);
  });

  it("two accounts firing the same cron, slot and repo get distinct ids and branches", async () => {
    const OTHER = "acct-scr-other";
    await prisma.systemCronDefinition.create({
      data: {
        id: CRON_ID,
        accountId: OTHER,
        name: "Dependency audit",
        schedule: "0 9 * * *",
        timezone: "UTC",
        enabled: true,
        titleTemplate: "Dependency audit: {repo}",
        descriptionTemplate: "Audit {repo}.",
      },
    });
    const input = { scheduledFor: SCHEDULED_FOR, repos: ["acme/widgets"] };
    const a = await service.fire(SYSTEM_PRINCIPAL, CRON_ID, input, ACCOUNT);
    const b = await service.fire(SYSTEM_PRINCIPAL, CRON_ID, input, OTHER);

    expect(a.claimed).toBe(true);
    expect(b.claimed).toBe(true);
    // ACCOUNT is the bootstrap account here: the original id format.
    expect(a.taskIds).toEqual([`SC-${CRON_ID}-${SLOT}-acme-widgets`]);
    expect(b.taskIds).toEqual([`SC-${CRON_ID}-${SLOT}-${OTHER}-acme-widgets`]);

    const tasks = await prisma.task.findMany({
      where: { id: { startsWith: "SC-" } },
      orderBy: { accountId: "asc" },
    });
    expect(tasks.map((t) => [t.accountId, t.originRef])).toEqual([
      [ACCOUNT, CRON_ID],
      [OTHER, CRON_ID],
    ]);
    expect(tasks.map((t) => t.branch)).toEqual([
      `feat/sc-${CRON_ID}-${SLOT.toLowerCase()}-acme-widgets`,
      `feat/sc-${CRON_ID}-${SLOT.toLowerCase()}-${OTHER}-acme-widgets`,
    ]);
  });

  it("the default account keeps the original id format when it is the bootstrap account", async () => {
    await prisma.systemCronDefinition.create({
      data: {
        id: CRON_ID,
        accountId: DEFAULT_ACCOUNT_ID,
        name: "Dependency audit",
        schedule: "0 9 * * *",
        timezone: "UTC",
        enabled: true,
        titleTemplate: "t {repo}",
        descriptionTemplate: "d {repo}",
      },
    });
    const r = await new SystemCronService(prisma).fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      { scheduledFor: SCHEDULED_FOR, repos: ["acme/widgets"] },
      DEFAULT_ACCOUNT_ID,
    );
    expect(r.taskIds).toEqual([`SC-${CRON_ID}-${SLOT}-acme-widgets`]);
  });

  it("sub-second variants of one instant map to the same slot", async () => {
    const a = await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: "2026-11-14T09:00:00.000Z",
        repos: REPOS,
      },
      ACCOUNT,
    );
    const b = await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: "2026-11-14T09:00:00.500Z",
        repos: REPOS,
      },
      ACCOUNT,
    );
    expect(a.claimed).toBe(true);
    expect(b.claimed).toBe(false);
  });

  it("rejects repos that collide on one task id (hyphen / case) with 400 and claims nothing", async () => {
    for (const repos of [
      ["app-vitals/x", "app/vitals-x"],
      ["Acme/Widgets", "acme/widgets"],
    ]) {
      await expect(
        service.fire(
          SYSTEM_PRINCIPAL,
          CRON_ID,
          { scheduledFor: SCHEDULED_FOR, repos },
          ACCOUNT,
        ),
      ).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(await prisma.systemCronTrigger.count()).toBe(0);
  });

  it("an out-of-band task with a colliding id rolls the claim back with 409", async () => {
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: `SC-${CRON_ID}-${SLOT}-acme-widgets`,
        title: "preexisting",
        status: "pending",
        kind: "dev",
        repo: "acme/widgets",
      },
    });
    await expect(
      service.fire(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        { scheduledFor: SCHEDULED_FOR, repos: REPOS },
        ACCOUNT,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.systemCronTrigger.count()).toBe(0);
  });

  it("rejects a disabled definition with 409 and creates nothing", async () => {
    await prisma.systemCronDefinition.update({
      where: { accountId_id: { accountId: "acct-scr", id: CRON_ID } },
      data: { enabled: false },
    });
    await expect(
      service.fire(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        { scheduledFor: SCHEDULED_FOR, repos: REPOS },
        ACCOUNT,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.systemCronTrigger.count()).toBe(0);
  });

  describe("one open scan task per (cron, repo)", () => {
    const SECOND_SLOT = "2026-11-15T09:00:00Z";

    async function seedTask(
      suffix: string,
      repo: string,
      status: TaskStatus,
      source: string,
    ): Promise<void> {
      await prisma.task.create({
        data: {
          accountId: ACCOUNT,
          id: `SC-seed-${suffix}`,
          title: "seed",
          status,
          kind: "dev",
          repo,
          source,
          originKind: "cron",
          originRef: CRON_ID,
        },
      });
    }

    it("a blocked scan task does not stop the next firing", async () => {
      await seedTask("blocked", "acme/widgets", "blocked", "system-cron");
      const result = await service.fire(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        {
          scheduledFor: SCHEDULED_FOR,
          repos: REPOS,
        },
        ACCOUNT,
      );
      expect(result.taskIds).toHaveLength(3);
      // Firing leaves the notice: only a finished later scan replaces it.
      const notice = await prisma.task.findUniqueOrThrow({
        where: { id: "SC-seed-blocked" },
      });
      expect(notice.status).toBe("blocked");
    });

    for (const status of ["pending", "in_progress"] as const) {
      it(`skips a repo with an open system-cron task (${status})`, async () => {
        await seedTask(status, "acme/widgets", status, "system-cron");
        const result = await service.fire(
          SYSTEM_PRINCIPAL,
          CRON_ID,
          {
            scheduledFor: SCHEDULED_FOR,
            repos: REPOS,
          },
          ACCOUNT,
        );
        expect(result.claimed).toBe(true);
        expect([...result.taskIds].sort()).toEqual(
          [
            `SC-${CRON_ID}-${SLOT}-acme-gadgets`,
            `SC-${CRON_ID}-${SLOT}-other-org-thing`,
          ].sort(),
        );
        const trigger = await prisma.systemCronTrigger.findFirstOrThrow({
          where: { cronId: CRON_ID },
        });
        expect(trigger.taskCount).toBe(2);
      });
    }

    for (const status of ["done", "deployed", "merged", "cancelled"] as const) {
      it(`does not skip a repo whose system-cron task is terminal (${status})`, async () => {
        await seedTask(status, "acme/widgets", status, "system-cron");
        const result = await service.fire(
          SYSTEM_PRINCIPAL,
          CRON_ID,
          {
            scheduledFor: SCHEDULED_FOR,
            repos: REPOS,
          },
          ACCOUNT,
        );
        expect(result.taskIds).toHaveLength(3);
      });
    }

    it("does not skip a repo whose open task has a different source", async () => {
      await seedTask("fix", "acme/widgets", "pending", "security-fix");
      const result = await service.fire(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        {
          scheduledFor: SCHEDULED_FOR,
          repos: REPOS,
        },
        ACCOUNT,
      );
      expect(result.taskIds).toHaveLength(3);
    });

    it("claims an all-skipped slot with taskCount 0 and no webhook", async () => {
      for (const [i, repo] of REPOS.entries()) {
        await seedTask(`all${i}`, repo, "pending", "system-cron");
      }
      const events: unknown[] = [];
      const svc = new SystemCronService(
        prisma,
        undefined,
        async (...args) => {
          events.push(args);
        },
        ACCOUNT,
      );
      const result = await svc.fire(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        {
          scheduledFor: SCHEDULED_FOR,
          repos: REPOS,
        },
        ACCOUNT,
      );
      expect(result.claimed).toBe(true);
      expect(result.taskIds).toEqual([]);
      expect(events).toHaveLength(0);
      const trigger = await prisma.systemCronTrigger.findFirstOrThrow({
        where: { cronId: CRON_ID },
      });
      expect(trigger.taskCount).toBe(0);
      expect(
        await prisma.task.count({ where: { id: { startsWith: "SC-scr" } } }),
      ).toBe(0);
    });

    it("skips repos opened by an earlier slot's scan", async () => {
      await service.fire(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        {
          scheduledFor: SCHEDULED_FOR,
          repos: REPOS,
        },
        ACCOUNT,
      );
      const next = await service.fire(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        {
          scheduledFor: SECOND_SLOT,
          repos: REPOS,
        },
        ACCOUNT,
      );
      expect(next.claimed).toBe(true);
      expect(next.taskIds).toEqual([]);
    });

    it("returns claimed:false and writes nothing while the cron's advisory lock is held", async () => {
      let release!: () => void;
      const held = new Promise<void>((r) => {
        release = r;
      });
      let locked!: () => void;
      const lockTaken = new Promise<void>((r) => {
        locked = r;
      });
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${ACCOUNT}:${CRON_ID}`}::text))`;
          locked();
          await held;
        },
        { timeout: 30_000 },
      );
      await lockTaken;
      try {
        const result = await service.fire(
          SYSTEM_PRINCIPAL,
          CRON_ID,
          {
            scheduledFor: SCHEDULED_FOR,
            repos: REPOS,
          },
          ACCOUNT,
        );
        expect(result.claimed).toBe(false);
        expect(result.taskIds).toEqual([]);
        expect(await prisma.systemCronTrigger.count()).toBe(0);
        expect(
          await prisma.task.count({ where: { id: { startsWith: "SC-scr" } } }),
        ).toBe(0);
      } finally {
        release();
        await holder;
      }
      const retry = await service.fire(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        {
          scheduledFor: SCHEDULED_FOR,
          repos: REPOS,
        },
        ACCOUNT,
      );
      expect(retry.claimed).toBe(true);
    });
  });

  it("404s an unknown cron and a cron outside the caller's account", async () => {
    await expect(
      service.fire(
        SYSTEM_PRINCIPAL,
        "nope",
        { scheduledFor: SCHEDULED_FOR, repos: REPOS },
        ACCOUNT,
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      service.fire(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        { scheduledFor: SCHEDULED_FOR, repos: REPOS },
        "acct-other",
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});

describeOrSkip("SystemCronService definitions (integration)", () => {
  let prisma: PrismaClient;
  let service: SystemCronService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new SystemCronService(prisma, undefined, undefined, ACCOUNT);
    await cleanup(prisma);
  });

  afterEach(async () => {
    await cleanup(prisma);
    await prisma.$disconnect();
  });

  it("lastTrigger is null when never fired, else the max claimed slot", async () => {
    await service.create(
      SYSTEM_PRINCIPAL,
      {
        id: CRON_ID,
        name: "Audit",
        schedule: "0 9 * * *",
        titleTemplate: "Audit {repo}",
        descriptionTemplate: "Audit {repo}",
      },
      "acct-scr",
    );
    expect(
      await service.lastTrigger(SYSTEM_PRINCIPAL, CRON_ID, ACCOUNT),
    ).toEqual({
      scheduledFor: null,
    });

    await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: "2026-11-14T09:00:00Z",
        repos: ["org/repo-a"],
      },
      ACCOUNT,
    );
    expect(
      await service.lastTrigger(SYSTEM_PRINCIPAL, CRON_ID, ACCOUNT),
    ).toEqual({
      scheduledFor: "2026-11-14T09:00:00.000Z",
    });

    // Fire out of order: the max wins, not the latest insert.
    await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: "2026-11-16T09:00:00Z",
        repos: ["org/repo-a"],
      },
      ACCOUNT,
    );
    await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: "2026-11-15T09:00:00Z",
        repos: ["org/repo-a"],
      },
      ACCOUNT,
    );
    expect(
      await service.lastTrigger(SYSTEM_PRINCIPAL, CRON_ID, "acct-scr"),
    ).toEqual({
      scheduledFor: "2026-11-16T09:00:00.000Z",
    });

    await expect(
      service.lastTrigger(SYSTEM_PRINCIPAL, CRON_ID, "other"),
    ).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(
      service.lastTrigger(SYSTEM_PRINCIPAL, "nope", ACCOUNT),
    ).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("recentTriggers returns claimed slots newest first, capped by limit, account-scoped", async () => {
    await service.create(
      SYSTEM_PRINCIPAL,
      {
        id: CRON_ID,
        name: "Audit",
        schedule: "0 9 * * *",
        titleTemplate: "Audit {repo}",
        descriptionTemplate: "Audit {repo}",
      },
      "acct-scr",
    );
    // No triggers yet.
    expect(
      await service.recentTriggers(SYSTEM_PRINCIPAL, CRON_ID, 5, ACCOUNT),
    ).toEqual({
      triggers: [],
      nextCursor: null,
    });

    // Fewer than limit; fired out of order, ordered by scheduledFor desc.
    await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: "2026-11-14T09:00:00Z",
        repos: ["org/repo-a"],
      },
      ACCOUNT,
    );
    await closeScanTasks(prisma);
    await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: "2026-11-16T09:00:00Z",
        repos: ["org/repo-a", "org/repo-b"],
      },
      ACCOUNT,
    );
    await closeScanTasks(prisma);
    await service.fire(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      {
        scheduledFor: "2026-11-15T09:00:00Z",
        repos: ["org/repo-a"],
      },
      ACCOUNT,
    );
    const few = await service.recentTriggers(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      5,
      "acct-scr",
    );
    expect(few.triggers.map((t) => t.scheduledFor)).toEqual([
      "2026-11-16T09:00:00.000Z",
      "2026-11-15T09:00:00.000Z",
      "2026-11-14T09:00:00.000Z",
    ]);
    expect(few.triggers.map((t) => t.taskCount)).toEqual([2, 1, 1]);
    for (const t of few.triggers) {
      expect(new Date(t.claimedAt).toISOString()).toBe(t.claimedAt);
    }

    // More than limit: capped, still newest first.
    for (const day of ["17", "18", "19"]) {
      await closeScanTasks(prisma);
      await service.fire(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        {
          scheduledFor: `2026-11-${day}T09:00:00Z`,
          repos: ["org/repo-a"],
        },
        ACCOUNT,
      );
    }
    const capped = await service.recentTriggers(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      2,
      ACCOUNT,
    );
    expect(capped.triggers.map((t) => t.scheduledFor)).toEqual([
      "2026-11-19T09:00:00.000Z",
      "2026-11-18T09:00:00.000Z",
    ]);

    // Another account's definition is invisible; unknown id too.
    await expect(
      service.recentTriggers(SYSTEM_PRINCIPAL, CRON_ID, 5, "other"),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      service.recentTriggers(SYSTEM_PRINCIPAL, "nope", 5, ACCOUNT),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("creates, lists, patches and enables/disables definitions", async () => {
    const created = await service.create(
      SYSTEM_PRINCIPAL,
      {
        id: CRON_ID,
        name: "Audit",
        schedule: "0 9 * * *",
        titleTemplate: "Audit {repo}",
        descriptionTemplate: "Audit {repo}",
      },
      "acct-scr",
    );
    expect(created.enabled).toBe(true);
    expect(created.timezone).toBe("UTC");
    expect(created.accountId).toBe("acct-scr");

    await expect(
      service.create(
        SYSTEM_PRINCIPAL,
        {
          id: CRON_ID,
          name: "dup",
          schedule: "0 9 * * *",
          titleTemplate: "t",
          descriptionTemplate: "d",
        },
        "acct-scr",
      ),
    ).rejects.toMatchObject({ statusCode: 409 });

    // SCPA-1.3: ids are per account, so another account may reuse it.
    const otherAccount = await service.create(
      SYSTEM_PRINCIPAL,
      {
        id: CRON_ID,
        name: "other account dup",
        schedule: "0 9 * * *",
        titleTemplate: "t",
        descriptionTemplate: "d",
      },
      "acct-other",
    );
    expect(otherAccount.accountId).toBe("acct-other");

    const patched = await service.update(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      { schedule: "0 10 * * 1", timezone: "UTC" },
      "acct-scr",
    );
    expect(patched.schedule).toBe("0 10 * * 1");
    expect(patched.timezone).toBe("UTC");
    expect(patched.name).toBe("Audit");

    // Timezone is UTC-only on create and update.
    await expect(
      service.update(
        SYSTEM_PRINCIPAL,
        CRON_ID,
        { timezone: "America/New_York" },
        "acct-scr",
      ),
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      service.create(
        SYSTEM_PRINCIPAL,
        {
          id: `${CRON_ID}-tz`,
          name: "tz",
          schedule: "0 9 * * *",
          timezone: "America/New_York",
          titleTemplate: "t",
          descriptionTemplate: "d",
        },
        "acct-scr",
      ),
    ).rejects.toMatchObject({ statusCode: 422 });

    const disabled = await service.setEnabled(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      false,
      ACCOUNT,
    );
    expect(disabled.enabled).toBe(false);

    const custom = (accountId: string) =>
      service
        .list(SYSTEM_PRINCIPAL, { accountId })
        .then((defs) => defs.filter((d) => !d.builtIn));
    expect((await custom("acct-scr")).map((d) => d.enabled)).toEqual([false]);
    expect((await custom("acct-other")).map((d) => d.enabled)).toEqual([true]);
    expect((await custom("acct-none")).length).toBe(0);
    expect(
      (
        await service.list(SYSTEM_PRINCIPAL, { accountId: null, enabled: true })
      ).map((d) => [d.accountId, d.id]),
    ).toEqual([["acct-other", CRON_ID]]);

    // Each account's copy is its own: patching one leaves the other.
    await service.update(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      { name: "other renamed" },
      "acct-other",
    );
    expect((await custom("acct-scr"))[0]?.name).toBe("Audit");
    await expect(
      service.update(SYSTEM_PRINCIPAL, CRON_ID, { name: "x" }, "acct-none"),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("stamps enabledAt on create and on a disabled→enabled flip only; disable clears it", async () => {
    let now = new Date("2026-11-14T08:00:00.000Z");
    const clocked = new SystemCronService(
      prisma,
      { now: () => now },
      undefined,
      ACCOUNT,
    );
    const base = {
      name: "Audit",
      schedule: "0 9 * * *",
      titleTemplate: "Audit {repo}",
      descriptionTemplate: "Audit {repo}",
    };

    const on = await clocked.create(
      SYSTEM_PRINCIPAL,
      { id: CRON_ID, ...base },
      "acct-scr",
    );
    expect(on.enabledAt?.toISOString()).toBe("2026-11-14T08:00:00.000Z");
    const off = await clocked.create(
      SYSTEM_PRINCIPAL,
      { id: `${CRON_ID}-off`, ...base, enabled: false },
      "acct-scr",
    );
    expect(off.enabledAt).toBeNull();

    // Re-enabling an already-enabled definition keeps the original stamp.
    now = new Date("2026-11-14T09:30:00.000Z");
    const again = await clocked.setEnabled(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      true,
      ACCOUNT,
    );
    expect(again.enabledAt?.toISOString()).toBe("2026-11-14T08:00:00.000Z");

    // Template edits don't move it either.
    const patched = await clocked.update(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      { name: "Renamed" },
      ACCOUNT,
    );
    expect(patched.enabledAt?.toISOString()).toBe("2026-11-14T08:00:00.000Z");

    const disabled = await clocked.setEnabled(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      false,
      ACCOUNT,
    );
    expect(disabled.enabledAt).toBeNull();

    now = new Date("2026-11-20T12:00:00.000Z");
    const reenabled = await clocked.setEnabled(
      SYSTEM_PRINCIPAL,
      CRON_ID,
      true,
      ACCOUNT,
    );
    expect(reenabled.enabledAt?.toISOString()).toBe("2026-11-20T12:00:00.000Z");
  });
});

describeOrSkip(
  "SystemCronService built-in crons per account (integration)",
  () => {
    // SCPA-1.3: built-ins are resolved from code per account; nothing is
    // seeded and an account stores only enabled/enabledAt/repoScope/repos.
    const A = "acct-a";
    const B = "acct-b";
    const BUILT_IN_IDS = [
      "agent-readiness",
      "docs-freshness",
      "duplication-patrol",
      "entropy-patrol",
      "environments",
      "error-patrol",
      "security-patrol",
      "test-readiness",
    ];
    let prisma: PrismaClient;
    let service: SystemCronService;
    let now: Date;

    beforeEach(async () => {
      prisma = createPrismaClient(TEST_DB as string);
      now = new Date("2026-11-14T08:00:00.000Z");
      service = new SystemCronService(
        prisma,
        { now: () => now },
        undefined,
        ACCOUNT,
      );
      await cleanup(prisma);
    });

    afterEach(async () => {
      await cleanup(prisma);
      await prisma.$disconnect();
    });

    const resolved = async (accountId: string, id: string) =>
      (await service.list(SYSTEM_PRINCIPAL, { accountId })).find(
        (d) => d.id === id,
      );

    it("listing built-ins writes no rows (nothing is seeded at boot or on read)", async () => {
      await service.list(SYSTEM_PRINCIPAL, { accountId: A });
      await service.list(SYSTEM_PRINCIPAL, { accountId: null });
      expect(await prisma.systemCronDefinition.count()).toBe(0);
    });

    it("an account with no stored rows sees every built-in disabled, scope all, from code", async () => {
      const defs = await service.list(SYSTEM_PRINCIPAL, { accountId: A });
      expect(defs.map((d) => d.id)).toEqual(BUILT_IN_IDS);
      for (const d of defs) {
        expect(d.builtIn).toBe(true);
        expect(d.enabled).toBe(false);
        expect(d.enabledAt).toBeNull();
        expect(d.accountId).toBe(A);
        expect(d.timezone).toBe("UTC");
        expect(d.repoScope).toBe("all");
        expect(d.repos).toEqual([]);
        expect(d.createdAt).toBeNull();
      }
      const byId = Object.fromEntries(defs.map((d) => [d.id, d]));
      expect(byId["docs-freshness"]?.descriptionTemplate).toBe(
        "/shipwright:research-docs --auto --repo {repo}",
      );
      expect(byId["test-readiness"]?.descriptionTemplate).toBe(
        "/shipwright:test-readiness --repo {repo} --full --publish",
      );
      expect(byId["agent-readiness"]?.descriptionTemplate).toBe(
        "/shipwright:agent-readiness --repo {repo}",
      );
      expect(byId.environments?.descriptionTemplate).toBe(
        "/shipwright:environments-scan --repo {repo}\n/shipwright:environments-fix --repo {repo}",
      );
      const schedules = Object.fromEntries(defs.map((d) => [d.id, d.schedule]));
      expect(schedules).toEqual({
        "agent-readiness": "0 8 * * *",
        "docs-freshness": "0 7 * * *",
        "duplication-patrol": "0 5 * * 1",
        "entropy-patrol": "0 4 * * 1",
        environments: "0 3 * * 1",
        "error-patrol": "0 4 * * *",
        "security-patrol": "0 6 * * *",
        "test-readiness": "0 6 * * *",
      });
      // Reading writes nothing, and with no stored row anywhere an admin
      // listing of every account is empty.
      expect(await prisma.systemCronDefinition.count()).toBe(0);
      expect(await service.list(SYSTEM_PRINCIPAL, { accountId: null })).toEqual(
        [],
      );
    });

    it("enabling a built-in in one account creates its row and leaves other accounts disabled", async () => {
      const on = await service.setEnabled(
        SYSTEM_PRINCIPAL,
        "docs-freshness",
        true,
        A,
      );
      expect(on.enabled).toBe(true);
      expect(on.builtIn).toBe(true);
      expect(on.accountId).toBe(A);
      expect(on.enabledAt?.toISOString()).toBe("2026-11-14T08:00:00.000Z");

      expect((await resolved(A, "docs-freshness"))?.enabled).toBe(true);
      expect((await resolved(B, "docs-freshness"))?.enabled).toBe(false);
      const rows = await prisma.systemCronDefinition.findMany();
      expect(rows.map((r) => [r.accountId, r.id, r.enabled])).toEqual([
        [A, "docs-freshness", true],
      ]);

      // Admin listing without an account: every account with a stored row.
      const all = await service.list(SYSTEM_PRINCIPAL, { accountId: null });
      expect(new Set(all.map((d) => d.accountId))).toEqual(new Set([A]));
      expect(all).toHaveLength(BUILT_IN_IDS.length);
      const enabled = await service.list(SYSTEM_PRINCIPAL, {
        accountId: null,
        enabled: true,
      });
      expect(enabled.map((d) => [d.accountId, d.id])).toEqual([
        [A, "docs-freshness"],
      ]);

      // Re-enabling keeps the stamp.
      now = new Date("2026-11-15T08:00:00.000Z");
      const again = await service.setEnabled(
        SYSTEM_PRINCIPAL,
        "docs-freshness",
        true,
        A,
      );
      expect(again.enabledAt?.toISOString()).toBe("2026-11-14T08:00:00.000Z");
    });

    it("disabling or scoping a built-in with no stored row creates the row", async () => {
      const off = await service.setEnabled(
        SYSTEM_PRINCIPAL,
        "entropy-patrol",
        false,
        A,
      );
      expect(off.enabled).toBe(false);
      const scoped = await service.update(
        SYSTEM_PRINCIPAL,
        "security-patrol",
        { repoScope: "selected", repos: ["acme/widgets"] },
        B,
      );
      expect(scoped.repoScope).toBe("selected");
      expect(scoped.repos).toEqual(["acme/widgets"]);
      expect(scoped.enabled).toBe(false);
      const rows = await prisma.systemCronDefinition.findMany({
        orderBy: { accountId: "asc" },
      });
      expect(
        rows.map((r) => [r.accountId, r.id, r.enabled, r.repoScope]),
      ).toEqual([
        [A, "entropy-patrol", false, "all"],
        [B, "security-patrol", false, "selected"],
      ]);
      expect((await resolved(A, "security-patrol"))?.repoScope).toBe("all");
    });

    it("rejects code-owned fields on a built-in with 422 and writes nothing", async () => {
      for (const patch of [
        { name: "Custom" },
        { schedule: "0 9 * * 2" },
        { timezone: "UTC" },
        { titleTemplate: "x {repo}" },
        { descriptionTemplate: "x {repo}" },
      ]) {
        const field = Object.keys(patch)[0];
        await expect(
          service.update(SYSTEM_PRINCIPAL, "docs-freshness", patch, A),
        ).rejects.toMatchObject({
          statusCode: 422,
          message: expect.stringContaining(field),
        });
      }
      expect(await prisma.systemCronDefinition.count()).toBe(0);
    });

    it("never reads a stored row's code-owned columns; existing rows keep enabled and enabledAt", async () => {
      // A row from before SCPA-1.3 (or drifted out of band): enabled, with
      // stale code-owned columns.
      await prisma.systemCronDefinition.create({
        data: {
          accountId: A,
          id: "docs-freshness",
          name: "Stale",
          schedule: "0 9 * * 2",
          timezone: "UTC",
          titleTemplate: "stale title {repo}",
          descriptionTemplate: "stale {repo}",
          enabled: true,
          enabledAt: new Date("2026-11-01T00:00:00.000Z"),
          repoScope: "selected",
          repos: ["acme/widgets"],
        },
      });
      const def = await resolved(A, "docs-freshness");
      expect(def?.name).toBe("Docs freshness");
      expect(def?.schedule).toBe("0 7 * * *");
      expect(def?.titleTemplate).toBe("Docs freshness: {repo}");
      expect(def?.enabled).toBe(true);
      expect(def?.enabledAt?.toISOString()).toBe("2026-11-01T00:00:00.000Z");
      expect(def?.repos).toEqual(["acme/widgets"]);

      const result = await service.fire(
        SYSTEM_PRINCIPAL,
        "docs-freshness",
        { scheduledFor: "2026-11-14T07:00:00Z", repos: ["acme/widgets"] },
        A,
      );
      const task = await prisma.task.findUniqueOrThrow({
        where: { id: result.taskIds[0] },
      });
      expect(task.title).toBe("Docs freshness: acme/widgets");
      expect(task.description).toBe(
        "/shipwright:research-docs --auto --repo acme/widgets",
      );
      expect(task.accountId).toBe(A);
    });

    it("firing security-patrol for 2 repos puts --repo on every command", async () => {
      await service.setEnabled(SYSTEM_PRINCIPAL, "security-patrol", true, A);
      const result = await service.fire(
        SYSTEM_PRINCIPAL,
        "security-patrol",
        {
          scheduledFor: "2026-11-23T06:00:00Z",
          repos: ["acme/widgets", "acme/gadgets"],
        },
        A,
      );
      expect(result.taskIds).toHaveLength(2);
      for (const id of result.taskIds)
        expect(id).toMatch(/^SC-security-patrol-/);
      for (const repo of ["acme/widgets", "acme/gadgets"]) {
        const task = await prisma.task.findFirst({
          where: { repo, id: { startsWith: "SC-security-patrol-" } },
        });
        expect((task?.description ?? "").split("\n")).toEqual([
          `/shipwright:security-scan --repo ${repo}`,
          `/shipwright:security-fix --repo ${repo}`,
        ]);
      }
    });

    it("error-patrol chains scan, fix and resolve in one session", async () => {
      const t = (await resolved(A, "error-patrol"))?.descriptionTemplate ?? "";
      for (const c of ["error-scan", "error-fix", "error-resolve"]) {
        expect(t).toContain(`/shipwright:${c} --repo {repo}`);
      }
      expect(t).toContain("invoke each one immediately");
      expect(t).toContain("Continue automatically");
    });

    it("a disabled built-in (no stored row) is a 409 on fire and claims nothing", async () => {
      await expect(
        service.fire(
          SYSTEM_PRINCIPAL,
          "docs-freshness",
          { scheduledFor: "2026-11-14T07:00:00Z", repos: ["acme/widgets"] },
          A,
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(await prisma.systemCronTrigger.count()).toBe(0);
    });

    it("create rejects a built-in id and allows the same custom id in two accounts", async () => {
      const custom = {
        id: "dep-audit",
        name: "Audit",
        schedule: "0 9 * * *",
        titleTemplate: "Audit {repo}",
        descriptionTemplate: "Audit {repo}",
      };
      await expect(
        service.create(
          SYSTEM_PRINCIPAL,
          { ...custom, id: "docs-freshness" },
          A,
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
      const inA = await service.create(SYSTEM_PRINCIPAL, custom, A);
      const inB = await service.create(
        SYSTEM_PRINCIPAL,
        { ...custom, name: "B audit" },
        B,
      );
      expect([inA.accountId, inB.accountId]).toEqual([A, B]);
      expect(inA.builtIn).toBe(false);
      await expect(
        service.create(SYSTEM_PRINCIPAL, custom, A),
      ).rejects.toMatchObject({
        statusCode: 409,
      });
      expect((await resolved(B, "dep-audit"))?.name).toBe("B audit");
      // Each account's copy is addressed only through its own account.
      await service.setEnabled(SYSTEM_PRINCIPAL, "dep-audit", false, B);
      expect((await resolved(A, "dep-audit"))?.enabled).toBe(true);
      await expect(
        service.update(
          SYSTEM_PRINCIPAL,
          "dep-audit",
          { name: "x" },
          "acct-none",
        ),
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it("an open scan task for a repo in account A does not stop the same cron filing for it in account B", async () => {
      await service.setEnabled(SYSTEM_PRINCIPAL, "entropy-patrol", true, A);
      await service.setEnabled(SYSTEM_PRINCIPAL, "entropy-patrol", true, B);
      const fire = (accountId: string, scheduledFor: string) =>
        service.fire(
          SYSTEM_PRINCIPAL,
          "entropy-patrol",
          { scheduledFor, repos: ["acme/widgets"] },
          accountId,
        );

      const a1 = await fire(A, "2026-11-16T04:00:00Z");
      expect(a1.taskIds).toHaveLength(1);
      // A's task is still open: B's next slot still files one for the repo...
      const b2 = await fire(B, "2026-11-23T04:00:00Z");
      expect(b2.claimed).toBe(true);
      expect(b2.taskIds).toHaveLength(1);
      const bTask = await prisma.task.findUniqueOrThrow({
        where: { id: b2.taskIds[0] },
      });
      expect(bTask.accountId).toBe(B);
      // ...while A's own next slot skips it (one open scan task per account).
      const a2 = await fire(A, "2026-11-23T04:00:00Z");
      expect(a2.claimed).toBe(true);
      expect(a2.taskIds).toEqual([]);

      // Triggers are per account.
      expect(
        await service.lastTrigger(SYSTEM_PRINCIPAL, "entropy-patrol", A),
      ).toEqual({
        scheduledFor: "2026-11-23T04:00:00.000Z",
      });
      const bTriggers = await service.recentTriggers(
        SYSTEM_PRINCIPAL,
        "entropy-patrol",
        5,
        B,
      );
      expect(bTriggers.triggers.map((t) => t.scheduledFor)).toEqual([
        "2026-11-23T04:00:00.000Z",
      ]);
      expect(
        await service.lastTrigger(SYSTEM_PRINCIPAL, "entropy-patrol", "acct-c"),
      ).toEqual({
        scheduledFor: null,
      });
    });

    it("the same slot is claimed once per account", async () => {
      await service.setEnabled(SYSTEM_PRINCIPAL, "entropy-patrol", true, A);
      await service.setEnabled(SYSTEM_PRINCIPAL, "entropy-patrol", true, B);
      const slot = "2026-11-16T04:00:00Z";
      const a = await service.fire(
        SYSTEM_PRINCIPAL,
        "entropy-patrol",
        { scheduledFor: slot, repos: ["acme/widgets"] },
        A,
      );
      const b = await service.fire(
        SYSTEM_PRINCIPAL,
        "entropy-patrol",
        { scheduledFor: slot, repos: ["other/gizmo"] },
        B,
      );
      expect([a.claimed, b.claimed]).toEqual([true, true]);
      expect(await prisma.systemCronTrigger.count()).toBe(2);
    });

    it("the advisory lock is per (account, cron)", async () => {
      await service.setEnabled(SYSTEM_PRINCIPAL, "entropy-patrol", true, A);
      await service.setEnabled(SYSTEM_PRINCIPAL, "entropy-patrol", true, B);
      let release!: () => void;
      const held = new Promise<void>((r) => {
        release = r;
      });
      let locked!: () => void;
      const lockTaken = new Promise<void>((r) => {
        locked = r;
      });
      const key = `${A}:entropy-patrol`;
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}::text))`;
          locked();
          await held;
        },
        { timeout: 30_000 },
      );
      await lockTaken;
      try {
        const input = {
          scheduledFor: "2026-11-16T04:00:00Z",
          repos: ["acme/widgets"],
        };
        expect(
          (await service.fire(SYSTEM_PRINCIPAL, "entropy-patrol", input, A))
            .claimed,
        ).toBe(false);
        const inB = await service.fire(
          SYSTEM_PRINCIPAL,
          "entropy-patrol",
          { ...input, repos: ["other/gizmo"] },
          B,
        );
        expect(inB.claimed).toBe(true);
      } finally {
        release();
        await holder;
      }
    });
  },
);

describeOrSkip(
  "SystemCronService repoScope / repos (CRS-1.1, integration)",
  () => {
    let prisma: PrismaClient;
    let service: SystemCronService;
    const base = {
      name: "Scoped",
      schedule: "0 9 * * *",
      titleTemplate: "T {repo}",
      descriptionTemplate: "D {repo}",
    };

    beforeEach(async () => {
      prisma = createPrismaClient(TEST_DB as string);
      service = new SystemCronService(prisma, undefined, undefined, ACCOUNT);
      await cleanup(prisma);
    });

    afterEach(async () => {
      await cleanup(prisma);
      await prisma.$disconnect();
    });

    it("defaults to 'all' with no repos (also for rows inserted without the columns)", async () => {
      const created = await service.create(
        SYSTEM_PRINCIPAL,
        { id: "crs-default", ...base },
        DEFAULT_ACCOUNT_ID,
      );
      expect(created.repoScope).toBe("all");
      expect(created.repos).toEqual([]);

      const raw = await prisma.systemCronDefinition.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          id: "crs-raw",
          name: "r",
          schedule: "* * * * *",
          titleTemplate: "t",
          descriptionTemplate: "d",
        },
      });
      expect(raw.repoScope).toBe("all");
      expect(raw.repos).toEqual([]);
    });

    it("creates a 'selected' definition with de-duplicated repos", async () => {
      const def = await service.create(
        SYSTEM_PRINCIPAL,
        {
          id: "crs-sel",
          ...base,
          repoScope: "selected",
          repos: ["acme/a", "acme/b", "acme/a"],
        },
        DEFAULT_ACCOUNT_ID,
      );
      expect(def.repoScope).toBe("selected");
      expect(def.repos).toEqual(["acme/a", "acme/b"]);
      const listed = (
        await service.list(SYSTEM_PRINCIPAL, { accountId: null })
      ).find((d) => d.id === "crs-sel");
      expect(listed?.repos).toEqual(["acme/a", "acme/b"]);
    });

    it("'all' ignores repos on create", async () => {
      const def = await service.create(
        SYSTEM_PRINCIPAL,
        {
          id: "crs-all",
          ...base,
          repoScope: "all",
          repos: ["acme/a"],
        },
        DEFAULT_ACCOUNT_ID,
      );
      expect(def.repos).toEqual([]);
    });

    it("rejects invalid scope, bad repos, empty selection and too many", async () => {
      const bad = (extra: Record<string, unknown>) =>
        service.create(
          SYSTEM_PRINCIPAL,
          { id: "crs-bad", ...base, ...extra } as never,
          DEFAULT_ACCOUNT_ID,
        );
      await expect(bad({ repoScope: "some" })).rejects.toThrow(
        /Repository scope/,
      );
      await expect(bad({ repoScope: "selected" })).rejects.toThrow(
        /at least one repository/,
      );
      await expect(bad({ repoScope: "selected", repos: [] })).rejects.toThrow(
        /at least one repository/,
      );
      await expect(
        bad({ repoScope: "selected", repos: ["nope"] }),
      ).rejects.toThrow(/org\/repo/);
      const many = Array.from(
        { length: MAX_FIRE_REPOS + 1 },
        (_, i) => `acme/r${i}`,
      );
      await expect(bad({ repoScope: "selected", repos: many })).rejects.toThrow(
        /at most/,
      );
      expect(await prisma.systemCronDefinition.count()).toBe(0);
    });

    it("update switches scope, keeps/clears repos, and validates", async () => {
      await service.create(
        SYSTEM_PRINCIPAL,
        { id: "crs-upd", ...base },
        DEFAULT_ACCOUNT_ID,
      );
      // 'selected' without repos fails against an 'all' definition.
      await expect(
        service.update(
          SYSTEM_PRINCIPAL,
          "crs-upd",
          { repoScope: "selected" },
          DEFAULT_ACCOUNT_ID,
        ),
      ).rejects.toThrow(/at least one repository/);

      const sel = await service.update(
        SYSTEM_PRINCIPAL,
        "crs-upd",
        { repoScope: "selected", repos: ["acme/a"] },
        DEFAULT_ACCOUNT_ID,
      );
      expect(sel.repos).toEqual(["acme/a"]);

      // repos-only patch on a 'selected' definition replaces the list.
      const next = await service.update(
        SYSTEM_PRINCIPAL,
        "crs-upd",
        { repos: ["acme/b", "acme/b"] },
        DEFAULT_ACCOUNT_ID,
      );
      expect(next.repoScope).toBe("selected");
      expect(next.repos).toEqual(["acme/b"]);

      // unrelated patch leaves scope untouched.
      const same = await service.update(
        SYSTEM_PRINCIPAL,
        "crs-upd",
        { name: "renamed" },
        DEFAULT_ACCOUNT_ID,
      );
      expect(same.repos).toEqual(["acme/b"]);

      await expect(
        service.update(
          SYSTEM_PRINCIPAL,
          "crs-upd",
          { repos: [] },
          DEFAULT_ACCOUNT_ID,
        ),
      ).rejects.toThrow(/at least one repository/);
      await expect(
        service.update(
          SYSTEM_PRINCIPAL,
          "crs-upd",
          { repos: ["bad repo"] },
          DEFAULT_ACCOUNT_ID,
        ),
      ).rejects.toThrow(/org\/repo/);

      const all = await service.update(
        SYSTEM_PRINCIPAL,
        "crs-upd",
        { repoScope: "all" },
        DEFAULT_ACCOUNT_ID,
      );
      expect(all.repoScope).toBe("all");
      expect(all.repos).toEqual([]);
    });
  },
);

describeOrSkip("SystemCronService agent repo scope (integration)", () => {
  const custom = <T extends { builtIn: boolean }>(defs: T[]): T[] =>
    defs.filter((d) => !d.builtIn);
  let prisma: PrismaClient;
  let service: SystemCronService;
  const base = {
    accountId: "acct-scr",
    name: "n",
    schedule: "0 9 * * *",
    timezone: "UTC",
    enabled: true,
    titleTemplate: "t {repo}",
    descriptionTemplate: "d {repo}",
  };

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new SystemCronService(prisma, undefined, undefined, ACCOUNT);
    await cleanup(prisma);
    await prisma.systemCronDefinition.createMany({
      data: [
        {
          ...base,
          id: "scope-mixed",
          repoScope: "selected",
          repos: ["acme/in", "acme/out"],
        },
        {
          ...base,
          id: "scope-out",
          repoScope: "selected",
          repos: ["acme/out"],
        },
        { ...base, id: "scope-all", repoScope: "all", repos: [] },
      ],
    });
    await prisma.systemCronTrigger.create({
      data: {
        accountId: base.accountId,
        cronId: "scope-out",
        slot: SLOT,
        scheduledFor: new Date("2026-11-14T09:00:00Z"),
        taskCount: 1,
      },
    });
  });

  afterEach(async () => {
    await cleanup(prisma);
    await prisma.$disconnect();
  });

  const agent = (repos: string[]): Principal => ({
    agentId: "agent-x",
    repos,
    accountId: "acct-scr",
  });

  it("list narrows to the agent's repos and omits empty intersections", async () => {
    const defs = custom(
      await service.list(agent(["acme/in"]), { accountId: "acct-scr" }),
    );
    expect(defs.map((d) => [d.id, d.repos])).toEqual([
      ["scope-all", []],
      ["scope-mixed", ["acme/in"]],
    ]);
  });

  it("list is unrestricted when agentRepos is null or omitted", async () => {
    const withNull = custom(
      await service.list(SYSTEM_PRINCIPAL, { accountId: "acct-scr" }),
    );
    const omitted = custom(
      await service.list(SYSTEM_PRINCIPAL, { accountId: "acct-scr" }),
    );
    expect(withNull).toHaveLength(3);
    expect(omitted).toHaveLength(3);
    expect(omitted.find((d) => d.id === "scope-mixed")?.repos).toEqual([
      "acme/in",
      "acme/out",
    ]);
  });

  it("an empty agent scope sees only repoScope=all definitions", async () => {
    const defs = await service.list(agent([]), { accountId: "acct-scr" });
    expect(custom(defs).map((d) => d.id)).toEqual(["scope-all"]);
    // Built-ins with no stored row are scope all, so they stay visible.
    expect(defs.filter((d) => d.builtIn)).toHaveLength(
      DEFAULT_SYSTEM_CRONS.length,
    );
  });

  it("lastTrigger and recentTriggers 404 a definition with no in-scope repo", async () => {
    await expect(
      service.lastTrigger(agent(["acme/in"]), "scope-out", "acct-scr"),
    ).rejects.toThrow(/not found/);
    await expect(
      service.recentTriggers(agent(["acme/in"]), "scope-out", 5, "acct-scr"),
    ).rejects.toThrow(/not found/);
    const ok = await service.lastTrigger(
      agent(["acme/in"]),
      "scope-mixed",
      "acct-scr",
    );
    expect(ok.scheduledFor).toBeNull();
    // Unrestricted caller still reads it.
    const last = await service.lastTrigger(
      SYSTEM_PRINCIPAL,
      "scope-out",
      "acct-scr",
    );
    expect(last.scheduledFor).toBe("2026-11-14T09:00:00.000Z");
  });
});

describeOrSkip("SystemCronService.delete (integration)", () => {
  let prisma: PrismaClient;
  let service: SystemCronService;
  const A = "acct-del-a";
  const B = "acct-del-b";
  const ID = "del-audit";
  const input = {
    id: ID,
    name: "Delete audit",
    schedule: "0 9 * * *",
    titleTemplate: "Audit {repo}",
    descriptionTemplate: "Audit {repo}",
  };

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new SystemCronService(prisma);
    await cleanup(prisma);
  });

  afterEach(async () => {
    await cleanup(prisma);
    await prisma.$disconnect();
  });

  it("removes the cron and its triggers, keeps filed tasks and the other account's copy", async () => {
    await service.create(SYSTEM_PRINCIPAL, input, A);
    await service.create(SYSTEM_PRINCIPAL, input, B);
    await service.setEnabled(SYSTEM_PRINCIPAL, ID, true, A);
    await service.setEnabled(SYSTEM_PRINCIPAL, ID, true, B);
    const fired = await service.fire(
      SYSTEM_PRINCIPAL,
      ID,
      { scheduledFor: "2026-11-14T09:00:00Z", repos: ["acme/widgets"] },
      A,
    );
    await service.fire(
      SYSTEM_PRINCIPAL,
      ID,
      { scheduledFor: "2026-11-14T09:00:00Z", repos: ["acme/gadgets"] },
      B,
    );
    expect(fired.taskIds).toHaveLength(1);

    await service.delete(SYSTEM_PRINCIPAL, ID, A);

    expect(
      await prisma.systemCronDefinition.count({
        where: { accountId: A, id: ID },
      }),
    ).toBe(0);
    expect(
      await prisma.systemCronTrigger.count({
        where: { accountId: A, cronId: ID },
      }),
    ).toBe(0);
    // Tasks it filed survive.
    expect(
      await prisma.task.findUnique({ where: { id: fired.taskIds[0] } }),
    ).not.toBeNull();
    // The other account's copy and trigger are intact.
    expect(
      await prisma.systemCronDefinition.count({
        where: { accountId: B, id: ID },
      }),
    ).toBe(1);
    expect(
      await prisma.systemCronTrigger.count({
        where: { accountId: B, cronId: ID },
      }),
    ).toBe(1);
    await expect(service.delete(SYSTEM_PRINCIPAL, ID, A)).rejects.toMatchObject(
      {
        statusCode: 404,
      },
    );
  });

  it("409s a built-in id and changes nothing; create of a built-in id is 409", async () => {
    await service.setEnabled(SYSTEM_PRINCIPAL, "docs-freshness", true, A);
    await expect(
      service.delete(SYSTEM_PRINCIPAL, "docs-freshness", A),
    ).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(
      await prisma.systemCronDefinition.count({
        where: { accountId: A, id: "docs-freshness" },
      }),
    ).toBe(1);
    await expect(
      service.create(SYSTEM_PRINCIPAL, { ...input, id: "docs-freshness" }, A),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});
