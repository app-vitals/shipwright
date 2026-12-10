import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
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
import type { TaskStatus } from "./index.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { MAX_FIRE_REPOS, SystemCronService } from "./system-cron-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

const CRON_ID = "scr-it-audit";
const SCHEDULED_FOR = "2026-11-14T09:00:00Z";
const SLOT = "20261114T090000Z";
const REPOS = ["acme/widgets", "acme/gadgets", "other-org/thing"];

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
    service = new SystemCronService(prisma);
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
    const result = await service.fire(CRON_ID, {
      scheduledFor: SCHEDULED_FOR,
      repos: REPOS,
    });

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
    await service.fire(CRON_ID, { scheduledFor: SCHEDULED_FOR, repos: REPOS });
    const again = await service.fire(CRON_ID, {
      scheduledFor: SCHEDULED_FOR,
      repos: [...REPOS, "acme/new-repo"],
    });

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
          new SystemCronService(client).fire(CRON_ID, {
            scheduledFor: SCHEDULED_FOR,
            repos: REPOS,
          }),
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
    const flaky = new SystemCronService(failingPrisma(prisma, 1));

    await expect(
      flaky.fire(CRON_ID, { scheduledFor: SCHEDULED_FOR, repos: REPOS }),
    ).rejects.toThrow("injected failure after task insert");

    // Rolled back as a unit: no trigger row, no tasks.
    expect(await prisma.systemCronTrigger.count()).toBe(0);
    expect(
      await prisma.task.count({ where: { id: { startsWith: "SC-" } } }),
    ).toBe(0);

    // Retry (same wrapper, failure budget now spent) claims cleanly.
    const retry = await flaky.fire(CRON_ID, {
      scheduledFor: SCHEDULED_FOR,
      repos: REPOS,
    });
    expect(retry.claimed).toBe(true);
    expect(retry.taskIds).toHaveLength(REPOS.length);

    // A further retry after success is a no-op — still exactly one set.
    const again = await flaky.fire(CRON_ID, {
      scheduledFor: SCHEDULED_FOR,
      repos: REPOS,
    });
    expect(again.claimed).toBe(false);
    expect(await prisma.systemCronTrigger.count()).toBe(1);
    expect(
      await prisma.task.count({ where: { id: { startsWith: "SC-" } } }),
    ).toBe(REPOS.length);
  });

  it("distinct slots for the same cron each get their own tasks", async () => {
    const a = await service.fire(CRON_ID, {
      scheduledFor: "2026-11-14T09:00:00Z",
      repos: ["acme/widgets"],
    });
    await closeScanTasks(prisma);
    const b = await service.fire(CRON_ID, {
      scheduledFor: "2026-11-15T09:00:00Z",
      repos: ["acme/widgets"],
    });
    expect(a.claimed).toBe(true);
    expect(b.claimed).toBe(true);
    expect(a.taskIds).toEqual([`SC-${CRON_ID}-20261114T090000Z-acme-widgets`]);
    expect(b.taskIds).toEqual([`SC-${CRON_ID}-20261115T090000Z-acme-widgets`]);
  });

  it("sub-second variants of one instant map to the same slot", async () => {
    const a = await service.fire(CRON_ID, {
      scheduledFor: "2026-11-14T09:00:00.000Z",
      repos: REPOS,
    });
    const b = await service.fire(CRON_ID, {
      scheduledFor: "2026-11-14T09:00:00.500Z",
      repos: REPOS,
    });
    expect(a.claimed).toBe(true);
    expect(b.claimed).toBe(false);
  });

  it("rejects repos that collide on one task id (hyphen / case) with 400 and claims nothing", async () => {
    for (const repos of [
      ["app-vitals/x", "app/vitals-x"],
      ["Acme/Widgets", "acme/widgets"],
    ]) {
      await expect(
        service.fire(CRON_ID, { scheduledFor: SCHEDULED_FOR, repos }),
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
      service.fire(CRON_ID, { scheduledFor: SCHEDULED_FOR, repos: REPOS }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.systemCronTrigger.count()).toBe(0);
  });

  it("rejects a disabled definition with 409 and creates nothing", async () => {
    await prisma.systemCronDefinition.update({
      where: { accountId_id: { accountId: "acct-scr", id: CRON_ID } },
      data: { enabled: false },
    });
    await expect(
      service.fire(CRON_ID, { scheduledFor: SCHEDULED_FOR, repos: REPOS }),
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
          accountId: DEFAULT_ACCOUNT_ID,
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

    for (const status of ["pending", "in_progress", "blocked"] as const) {
      it(`skips a repo with an open system-cron task (${status})`, async () => {
        await seedTask(status, "acme/widgets", status, "system-cron");
        const result = await service.fire(CRON_ID, {
          scheduledFor: SCHEDULED_FOR,
          repos: REPOS,
        });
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
        const result = await service.fire(CRON_ID, {
          scheduledFor: SCHEDULED_FOR,
          repos: REPOS,
        });
        expect(result.taskIds).toHaveLength(3);
      });
    }

    it("does not skip a repo whose open task has a different source", async () => {
      await seedTask("fix", "acme/widgets", "pending", "security-fix");
      const result = await service.fire(CRON_ID, {
        scheduledFor: SCHEDULED_FOR,
        repos: REPOS,
      });
      expect(result.taskIds).toHaveLength(3);
    });

    it("claims an all-skipped slot with taskCount 0 and no webhook", async () => {
      for (const [i, repo] of REPOS.entries()) {
        await seedTask(`all${i}`, repo, "pending", "system-cron");
      }
      const events: unknown[] = [];
      const svc = new SystemCronService(prisma, undefined, async (...args) => {
        events.push(args);
      });
      const result = await svc.fire(CRON_ID, {
        scheduledFor: SCHEDULED_FOR,
        repos: REPOS,
      });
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
      await service.fire(CRON_ID, {
        scheduledFor: SCHEDULED_FOR,
        repos: REPOS,
      });
      const next = await service.fire(CRON_ID, {
        scheduledFor: SECOND_SLOT,
        repos: REPOS,
      });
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
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CRON_ID}::text))`;
          locked();
          await held;
        },
        { timeout: 30_000 },
      );
      await lockTaken;
      try {
        const result = await service.fire(CRON_ID, {
          scheduledFor: SCHEDULED_FOR,
          repos: REPOS,
        });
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
      const retry = await service.fire(CRON_ID, {
        scheduledFor: SCHEDULED_FOR,
        repos: REPOS,
      });
      expect(retry.claimed).toBe(true);
    });
  });

  it("404s an unknown cron and a cron outside the caller's account", async () => {
    await expect(
      service.fire("nope", { scheduledFor: SCHEDULED_FOR, repos: REPOS }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      service.fire(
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
    service = new SystemCronService(prisma);
    await cleanup(prisma);
  });

  afterEach(async () => {
    await cleanup(prisma);
    await prisma.$disconnect();
  });

  it("lastTrigger is null when never fired, else the max claimed slot", async () => {
    await service.create(
      {
        id: CRON_ID,
        name: "Audit",
        schedule: "0 9 * * *",
        titleTemplate: "Audit {repo}",
        descriptionTemplate: "Audit {repo}",
      },
      "acct-scr",
    );
    expect(await service.lastTrigger(CRON_ID, null)).toEqual({
      scheduledFor: null,
    });

    await service.fire(CRON_ID, {
      scheduledFor: "2026-11-14T09:00:00Z",
      repos: ["org/repo-a"],
    });
    expect(await service.lastTrigger(CRON_ID, null)).toEqual({
      scheduledFor: "2026-11-14T09:00:00.000Z",
    });

    // Fire out of order: the max wins, not the latest insert.
    await service.fire(CRON_ID, {
      scheduledFor: "2026-11-16T09:00:00Z",
      repos: ["org/repo-a"],
    });
    await service.fire(CRON_ID, {
      scheduledFor: "2026-11-15T09:00:00Z",
      repos: ["org/repo-a"],
    });
    expect(await service.lastTrigger(CRON_ID, "acct-scr")).toEqual({
      scheduledFor: "2026-11-16T09:00:00.000Z",
    });

    await expect(service.lastTrigger(CRON_ID, "other")).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(service.lastTrigger("nope", null)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("recentTriggers returns claimed slots newest first, capped by limit, account-scoped", async () => {
    await service.create(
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
    expect(await service.recentTriggers(CRON_ID, 5, null)).toEqual({
      triggers: [],
      nextCursor: null,
    });

    // Fewer than limit; fired out of order, ordered by scheduledFor desc.
    await service.fire(CRON_ID, {
      scheduledFor: "2026-11-14T09:00:00Z",
      repos: ["org/repo-a"],
    });
    await closeScanTasks(prisma);
    await service.fire(CRON_ID, {
      scheduledFor: "2026-11-16T09:00:00Z",
      repos: ["org/repo-a", "org/repo-b"],
    });
    await closeScanTasks(prisma);
    await service.fire(CRON_ID, {
      scheduledFor: "2026-11-15T09:00:00Z",
      repos: ["org/repo-a"],
    });
    const few = await service.recentTriggers(CRON_ID, 5, "acct-scr");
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
      await service.fire(CRON_ID, {
        scheduledFor: `2026-11-${day}T09:00:00Z`,
        repos: ["org/repo-a"],
      });
    }
    const capped = await service.recentTriggers(CRON_ID, 2, null);
    expect(capped.triggers.map((t) => t.scheduledFor)).toEqual([
      "2026-11-19T09:00:00.000Z",
      "2026-11-18T09:00:00.000Z",
    ]);

    // Another account's definition is invisible; unknown id too.
    await expect(
      service.recentTriggers(CRON_ID, 5, "other"),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.recentTriggers("nope", 5, null)).rejects.toMatchObject(
      { statusCode: 404 },
    );
  });

  it("creates, lists, patches and enables/disables definitions", async () => {
    const created = await service.create(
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

    // an id that exists in another account is also rejected until ids are
    // per-account throughout the service
    await expect(
      service.create(
        {
          id: CRON_ID,
          name: "other account dup",
          schedule: "0 9 * * *",
          titleTemplate: "t",
          descriptionTemplate: "d",
        },
        "acct-other",
      ),
    ).rejects.toMatchObject({ statusCode: 409 });

    const patched = await service.update(
      CRON_ID,
      { schedule: "0 10 * * 1", timezone: "UTC" },
      "acct-scr",
    );
    expect(patched.schedule).toBe("0 10 * * 1");
    expect(patched.timezone).toBe("UTC");
    expect(patched.name).toBe("Audit");

    // Timezone is UTC-only on create and update.
    await expect(
      service.update(CRON_ID, { timezone: "America/New_York" }, "acct-scr"),
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      service.create(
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

    const disabled = await service.setEnabled(CRON_ID, false, null);
    expect(disabled.enabled).toBe(false);

    expect(await service.list({ accountId: "acct-scr" })).toHaveLength(1);
    expect(await service.list({ accountId: "acct-other" })).toHaveLength(0);
    expect(await service.list({ accountId: null, enabled: true })).toHaveLength(
      0,
    );

    await expect(
      service.update(CRON_ID, { name: "x" }, "acct-other"),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("stamps enabledAt on create and on a disabled→enabled flip only; disable clears it", async () => {
    let now = new Date("2026-11-14T08:00:00.000Z");
    const clocked = new SystemCronService(prisma, { now: () => now });
    const base = {
      name: "Audit",
      schedule: "0 9 * * *",
      titleTemplate: "Audit {repo}",
      descriptionTemplate: "Audit {repo}",
    };

    const on = await clocked.create({ id: CRON_ID, ...base }, "acct-scr");
    expect(on.enabledAt?.toISOString()).toBe("2026-11-14T08:00:00.000Z");
    const off = await clocked.create(
      { id: `${CRON_ID}-off`, ...base, enabled: false },
      "acct-scr",
    );
    expect(off.enabledAt).toBeNull();

    // Re-enabling an already-enabled definition keeps the original stamp.
    now = new Date("2026-11-14T09:30:00.000Z");
    const again = await clocked.setEnabled(CRON_ID, true, null);
    expect(again.enabledAt?.toISOString()).toBe("2026-11-14T08:00:00.000Z");

    // Template edits don't move it either.
    const patched = await clocked.update(CRON_ID, { name: "Renamed" }, null);
    expect(patched.enabledAt?.toISOString()).toBe("2026-11-14T08:00:00.000Z");

    const disabled = await clocked.setEnabled(CRON_ID, false, null);
    expect(disabled.enabledAt).toBeNull();

    now = new Date("2026-11-20T12:00:00.000Z");
    const reenabled = await clocked.setEnabled(CRON_ID, true, null);
    expect(reenabled.enabledAt?.toISOString()).toBe("2026-11-20T12:00:00.000Z");
  });
});

describeOrSkip("SystemCronService.reconcileDefaults (integration)", () => {
  // account-consistency-7.1: the seed takes an explicit account.
  const SEED_ACCOUNT = "acct-seed";
  let prisma: PrismaClient;
  let service: SystemCronService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new SystemCronService(prisma);
    await cleanup(prisma);
  });

  afterEach(async () => {
    await cleanup(prisma);
    await prisma.$disconnect();
  });

  it("seeds all eight definitions disabled in the given account", async () => {
    await service.reconcileDefaults(SEED_ACCOUNT);
    const defs = await service.list({ accountId: null });
    expect(defs.map((d) => d.id).sort()).toEqual([
      "agent-readiness",
      "docs-freshness",
      "duplication-patrol",
      "entropy-patrol",
      "environments",
      "error-patrol",
      "security-patrol",
      "test-readiness",
    ]);
    for (const d of defs) {
      expect(d.enabled).toBe(false);
      expect(d.enabledAt).toBeNull();
      expect(d.accountId).toBe(SEED_ACCOUNT);
      expect(d.timezone).toBe("UTC");
    }
    const byId = Object.fromEntries(defs.map((d) => [d.id, d]));
    expect(byId["docs-freshness"].descriptionTemplate).toBe(
      "/shipwright:research-docs --auto --repo {repo}",
    );
    expect(byId["test-readiness"].descriptionTemplate).toBe(
      "/shipwright:test-readiness --repo {repo} --full --publish",
    );
    const schedules = Object.fromEntries(defs.map((d) => [d.id, d.schedule]));
    expect(schedules["entropy-patrol"]).toBe("0 4 * * 1");
    expect(schedules["error-patrol"]).toBe("0 4 * * *");
    expect(schedules["security-patrol"]).toBe("0 6 * * *");
    expect(schedules["duplication-patrol"]).toBe("0 5 * * 1");
    for (const d of defs) expect(d.repoScope).toBe("all");
    expect(schedules.environments).toBe("0 3 * * 1");
    expect(schedules["agent-readiness"]).toBe("0 8 * * *");
    expect(byId["agent-readiness"].enabled).toBe(false);
    expect(byId["agent-readiness"].repoScope).toBe("all");
    expect(byId["agent-readiness"].descriptionTemplate).toBe(
      "/shipwright:agent-readiness --repo {repo}",
    );
    expect(byId.environments.enabled).toBe(false);
    expect(byId.environments.descriptionTemplate).toBe(
      "/shipwright:environments-scan --repo {repo}\n/shipwright:environments-fix --repo {repo}",
    );
  });

  it("firing security-patrol for 2 repos puts --repo on every command", async () => {
    await service.reconcileDefaults(SEED_ACCOUNT);
    await service.setEnabled("security-patrol", true, null);
    const result = await service.fire("security-patrol", {
      scheduledFor: "2026-11-23T06:00:00Z",
      repos: ["acme/widgets", "acme/gadgets"],
    });
    expect(result.taskIds).toHaveLength(2);
    for (const id of result.taskIds) expect(id).toMatch(/^SC-security-patrol-/);
    for (const repo of ["acme/widgets", "acme/gadgets"]) {
      const task = await prisma.task.findFirst({
        where: { repo, id: { startsWith: "SC-security-patrol-" } },
      });
      const commands = (task?.description ?? "").split("\n");
      expect(commands).toEqual([
        `/shipwright:security-scan --repo ${repo}`,
        `/shipwright:security-fix --repo ${repo}`,
      ]);
    }
  });

  it("error-patrol chains scan, fix and resolve in one session", async () => {
    await service.reconcileDefaults(SEED_ACCOUNT);
    const def = (await service.list({ accountId: null })).find(
      (d) => d.id === "error-patrol",
    );
    const t = def?.descriptionTemplate ?? "";
    for (const c of ["error-scan", "error-fix", "error-resolve"]) {
      expect(t).toContain(`/shipwright:${c} --repo {repo}`);
    }
    expect(t).toContain("invoke each one immediately");
    expect(t).toContain("Continue automatically");
  });

  it("rejects system-owned fields on a default definition and allows repoScope/repos", async () => {
    await service.reconcileDefaults(SEED_ACCOUNT);
    for (const patch of [
      { name: "Custom" },
      { schedule: "0 9 * * 2" },
      { timezone: "UTC" },
      { titleTemplate: "x {repo}" },
      { descriptionTemplate: "x {repo}" },
    ]) {
      const field = Object.keys(patch)[0];
      await expect(
        service.update("docs-freshness", patch, null),
      ).rejects.toMatchObject({
        statusCode: 422,
        message: expect.stringContaining(field),
      });
    }
    const ok = await service.update(
      "docs-freshness",
      { repoScope: "selected", repos: ["acme/widgets"] },
      null,
    );
    expect(ok.repoScope).toBe("selected");
    expect(ok.repos).toEqual(["acme/widgets"]);
  });

  // The update API can no longer edit a default's system-owned fields, so drift
  // is simulated directly in the DB (e.g. a row left over from an older
  // release) to verify reconcile still re-applies them from code at boot.
  it("re-applies drifted system-owned fields from the defaults", async () => {
    await service.reconcileDefaults(SEED_ACCOUNT);
    await prisma.systemCronDefinition.update({
      where: {
        accountId_id: { accountId: SEED_ACCOUNT, id: "docs-freshness" },
      },
      data: {
        name: "Custom",
        schedule: "0 9 * * 2",
        timezone: "America/New_York",
        titleTemplate: "custom title {repo}",
        descriptionTemplate: "custom {repo}",
      },
    });
    await service.reconcileDefaults(SEED_ACCOUNT);
    const def = (await service.list({ accountId: null })).find(
      (d) => d.id === "docs-freshness",
    );
    expect(def?.name).toBe("Docs freshness");
    expect(def?.schedule).toBe("0 7 * * *");
    expect(def?.timezone).toBe("UTC");
    expect(def?.titleTemplate).toBe("Docs freshness: {repo}");
    expect(def?.descriptionTemplate).toBe(
      "/shipwright:research-docs --auto --repo {repo}",
    );
    expect(await service.list({ accountId: null })).toHaveLength(8);
  });

  it("never changes operator-owned fields (enabled, enabledAt, scope, repos)", async () => {
    await service.reconcileDefaults(SEED_ACCOUNT);
    await service.setEnabled("entropy-patrol", true, null);
    // schedule drift is written directly: the API rejects schedule edits on a
    // platform default.
    await prisma.systemCronDefinition.update({
      where: {
        accountId_id: { accountId: SEED_ACCOUNT, id: "entropy-patrol" },
      },
      data: { schedule: "0 9 * * 2" },
    });
    await service.update(
      "entropy-patrol",
      { repoScope: "selected", repos: ["acme/widgets"] },
      null,
    );
    const before = await prisma.systemCronDefinition.findUniqueOrThrow({
      where: {
        accountId_id: { accountId: SEED_ACCOUNT, id: "entropy-patrol" },
      },
    });
    await service.reconcileDefaults(SEED_ACCOUNT);
    const after = await prisma.systemCronDefinition.findUniqueOrThrow({
      where: {
        accountId_id: { accountId: SEED_ACCOUNT, id: "entropy-patrol" },
      },
    });
    expect(after.schedule).toBe("0 4 * * 1");
    expect(after.enabled).toBe(true);
    expect(after.enabledAt?.toISOString()).toBe(
      before.enabledAt?.toISOString(),
    );
    expect(after.repoScope).toBe("selected");
    expect(after.repos).toEqual(["acme/widgets"]);
    expect(after.accountId).toBe(before.accountId);
  });

  it("does not change the account of a default id living elsewhere", async () => {
    await service.reconcileDefaults(SEED_ACCOUNT);
    await prisma.systemCronDefinition.update({
      where: {
        accountId_id: { accountId: SEED_ACCOUNT, id: "docs-freshness" },
      },
      data: { accountId: "other-acct", name: "Drifted" },
    });
    await service.reconcileDefaults(SEED_ACCOUNT);
    const row = await prisma.systemCronDefinition.findUniqueOrThrow({
      where: {
        accountId_id: { accountId: "other-acct", id: "docs-freshness" },
      },
    });
    expect(row.accountId).toBe("other-acct");
    expect(row.name).toBe("Docs freshness");
  });

  it("inserts a missing default id disabled with scope all", async () => {
    await service.reconcileDefaults(SEED_ACCOUNT);
    await prisma.systemCronDefinition.delete({
      where: { accountId_id: { accountId: SEED_ACCOUNT, id: "environments" } },
    });
    await service.reconcileDefaults(SEED_ACCOUNT);
    const row = await prisma.systemCronDefinition.findUniqueOrThrow({
      where: { accountId_id: { accountId: SEED_ACCOUNT, id: "environments" } },
    });
    expect(row.enabled).toBe(false);
    expect(row.enabledAt).toBeNull();
    expect(row.repoScope).toBe("all");
    expect(row.accountId).toBe(SEED_ACCOUNT);
  });

  it("leaves a custom (non-default) definition untouched", async () => {
    await service.create(
      {
        id: "my-custom",
        name: "Mine",
        schedule: "5 5 * * *",
        titleTemplate: "t {repo}",
        descriptionTemplate: "d {repo}",
      },
      "default",
    );
    const before = await prisma.systemCronDefinition.findUniqueOrThrow({
      where: { accountId_id: { accountId: "default", id: "my-custom" } },
    });
    await service.reconcileDefaults(SEED_ACCOUNT);
    const after = await prisma.systemCronDefinition.findUniqueOrThrow({
      where: { accountId_id: { accountId: "default", id: "my-custom" } },
    });
    expect(after).toEqual(before);
  });

  it("is idempotent: a second run writes nothing (updatedAt, enabledAt kept)", async () => {
    await service.reconcileDefaults(SEED_ACCOUNT);
    await service.setEnabled("docs-freshness", true, null);
    // Direct write: the API rejects name edits on a platform default.
    await prisma.systemCronDefinition.update({
      where: {
        accountId_id: { accountId: SEED_ACCOUNT, id: "docs-freshness" },
      },
      data: { name: "Drifted" },
    });
    await service.reconcileDefaults(SEED_ACCOUNT);
    const first = await prisma.systemCronDefinition.findMany({
      orderBy: { id: "asc" },
    });
    await new Promise((r) => setTimeout(r, 20));
    await service.reconcileDefaults(SEED_ACCOUNT);
    const second = await prisma.systemCronDefinition.findMany({
      orderBy: { id: "asc" },
    });
    expect(second).toEqual(first);
    expect(second).toHaveLength(8);
  });
});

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
      service = new SystemCronService(prisma);
      await cleanup(prisma);
    });

    afterEach(async () => {
      await cleanup(prisma);
      await prisma.$disconnect();
    });

    it("defaults to 'all' with no repos (also for rows inserted without the columns)", async () => {
      const created = await service.create(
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
      const [listed] = await service.list({ accountId: null });
      expect(listed.repos).toEqual(["acme/a", "acme/b"]);
    });

    it("'all' ignores repos on create", async () => {
      const def = await service.create(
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
          { id: "crs-bad", ...base, ...extra } as never,
          DEFAULT_ACCOUNT_ID,
        );
      await expect(bad({ repoScope: "some" })).rejects.toThrow(/repoScope/);
      await expect(bad({ repoScope: "selected" })).rejects.toThrow(/non-empty/);
      await expect(bad({ repoScope: "selected", repos: [] })).rejects.toThrow(
        /non-empty/,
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
      await service.create({ id: "crs-upd", ...base }, DEFAULT_ACCOUNT_ID);
      // 'selected' without repos fails against an 'all' definition.
      await expect(
        service.update("crs-upd", { repoScope: "selected" }, null),
      ).rejects.toThrow(/non-empty/);

      const sel = await service.update(
        "crs-upd",
        { repoScope: "selected", repos: ["acme/a"] },
        null,
      );
      expect(sel.repos).toEqual(["acme/a"]);

      // repos-only patch on a 'selected' definition replaces the list.
      const next = await service.update(
        "crs-upd",
        { repos: ["acme/b", "acme/b"] },
        null,
      );
      expect(next.repoScope).toBe("selected");
      expect(next.repos).toEqual(["acme/b"]);

      // unrelated patch leaves scope untouched.
      const same = await service.update("crs-upd", { name: "renamed" }, null);
      expect(same.repos).toEqual(["acme/b"]);

      await expect(
        service.update("crs-upd", { repos: [] }, null),
      ).rejects.toThrow(/non-empty/);
      await expect(
        service.update("crs-upd", { repos: ["bad repo"] }, null),
      ).rejects.toThrow(/org\/repo/);

      const all = await service.update("crs-upd", { repoScope: "all" }, null);
      expect(all.repoScope).toBe("all");
      expect(all.repos).toEqual([]);
    });
  },
);

describeOrSkip("SystemCronService agent repo scope (integration)", () => {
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
    service = new SystemCronService(prisma);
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

  it("list narrows to the agent's repos and omits empty intersections", async () => {
    const defs = await service.list({
      accountId: "acct-scr",
      agentRepos: ["acme/in"],
    });
    expect(defs.map((d) => [d.id, d.repos])).toEqual([
      ["scope-all", []],
      ["scope-mixed", ["acme/in"]],
    ]);
  });

  it("list is unrestricted when agentRepos is null or omitted", async () => {
    const withNull = await service.list({
      accountId: "acct-scr",
      agentRepos: null,
    });
    const omitted = await service.list({ accountId: "acct-scr" });
    expect(withNull).toHaveLength(3);
    expect(omitted).toHaveLength(3);
    expect(omitted.find((d) => d.id === "scope-mixed")?.repos).toEqual([
      "acme/in",
      "acme/out",
    ]);
  });

  it("an empty agent scope sees only repoScope=all definitions", async () => {
    const defs = await service.list({ accountId: "acct-scr", agentRepos: [] });
    expect(defs.map((d) => d.id)).toEqual(["scope-all"]);
  });

  it("lastTrigger and recentTriggers 404 a definition with no in-scope repo", async () => {
    await expect(
      service.lastTrigger("scope-out", "acct-scr", ["acme/in"]),
    ).rejects.toThrow(/not found/);
    await expect(
      service.recentTriggers("scope-out", 5, "acct-scr", undefined, [
        "acme/in",
      ]),
    ).rejects.toThrow(/not found/);
    const ok = await service.lastTrigger("scope-mixed", "acct-scr", [
      "acme/in",
    ]);
    expect(ok.scheduledFor).toBeNull();
    // Unrestricted caller still reads it.
    const last = await service.lastTrigger("scope-out", "acct-scr");
    expect(last.scheduledFor).toBe("2026-11-14T09:00:00.000Z");
  });
});
