/**
 * task-store/src/system-cron-scheduler.integration.test.ts
 *
 * SCR-1.3 — two admin replicas' system-cron schedulers
 * (admin/src/coding/system-cron-scheduler.ts) ticking concurrently against
 * ONE real task-store app and a real Postgres DB: every due slot is claimed
 * exactly once and produces exactly one task set (one task per unarchived
 * repo), including a multi-slot catch-up that fires only the latest slot. Each scheduler's HTTP store routes
 * into `app.request()` in-process (no socket, no global override); the
 * lookup-App lister and the clock are injected doubles.
 *
 * Lives here rather than under admin/ for the same reason as
 * admin-fetchers-account-scope.integration.test.ts: this package owns the
 * task-store app, its Prisma client and the test DB wiring. Type-checked by
 * tsconfig.cross-package.json.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; the suite skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  createHttpSystemCronStore,
  type LookupRepositoryLister,
  SystemCronScheduler,
  type SystemCronStore,
} from "@shipwright/admin/coding/system-cron-scheduler";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { SessionService } from "./session-service.ts";
import { SystemCronService } from "./system-cron-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const CRON_ID = "scr-sched-it";
const CRON_ID_2 = "scr-sched-it-acct2";
const ACCOUNT_2 = "scr-sched-it-account-2";
// A built-in id (SCPA-1.3): resolved from code per account.
const BUILT_IN_ID = "test-readiness";

const lookup: LookupRepositoryLister = {
  listRepositories: async () => ({
    configured: true,
    repos: [
      { fullName: "acme/widgets", archived: false },
      { fullName: "acme/gadgets", archived: false },
      { fullName: "acme/retired", archived: true },
    ],
  }),
};

/** Every repo any listing below returns counts as covered. */
const COVER_ALL = async () => [
  "acme/widgets",
  "acme/gadgets",
  "acme/retired",
  "two/only",
];

async function cleanup(prisma: PrismaClient): Promise<void> {
  const ids = [CRON_ID, CRON_ID_2, BUILT_IN_ID];
  await prisma.systemCronTrigger.deleteMany({ where: { cronId: { in: ids } } });
  await prisma.task.deleteMany({
    where: { OR: ids.map((id) => ({ id: { startsWith: `SC-${id}-` } })) },
  });
  await prisma.systemCronDefinition.deleteMany({ where: { id: { in: ids } } });
}

describeOrSkip("system-cron scheduler × task-store (integration)", () => {
  let prisma: PrismaClient;
  let now: Date;
  let schedulers: SystemCronScheduler[];
  let store: SystemCronStore;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await cleanup(prisma);
    await prisma.taskToken.deleteMany({ where: { label: "scr-sched-it" } });

    const tokenService = new TaskTokenService(prisma);
    const adminToken = (
      await tokenService.create(SYSTEM_PRINCIPAL, "scr-sched-it")
    ).rawToken;
    const app = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService,
      sessionService: new SessionService(prisma),
      pullRequestService: new PullRequestService(prisma),
      systemCronService: new SystemCronService(prisma),
    });

    // Enabled 2026-11-11 08:00 and never fired: by "now" (2026-11-14
    // 07:00:30) three daily 07:00 slots are due — 12th, 13th, 14th.
    await prisma.systemCronDefinition.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: CRON_ID,
        name: "Scheduler IT",
        schedule: "0 7 * * *",
        timezone: "UTC",
        enabled: true,
        enabledAt: new Date("2026-11-11T08:00:00Z"),
        titleTemplate: "Scheduler IT: {repo}",
        descriptionTemplate: "/shipwright:research-docs --auto --repo {repo}",
      },
    });
    now = new Date("2026-11-14T07:00:30Z");

    store = createHttpSystemCronStore({
      url: "http://task-store.test",
      adminToken,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        return app.request(`${url.pathname}${url.search}`, init);
      },
    });
    const replica = () =>
      new SystemCronScheduler({
        store,
        lookup,
        coveredRepos: COVER_ALL,
        clock: { now: () => now },
        log: () => {},
        error: () => {},
      });
    schedulers = [replica(), replica()];
  });

  afterEach(async () => {
    await cleanup(prisma);
    await prisma.taskToken.deleteMany({ where: { label: "scr-sched-it" } });
    await prisma.$disconnect();
  });

  it("two schedulers ticking at once claim the latest due slot once and keep one open scan task per repo", async () => {
    const results = await Promise.all(schedulers.map((s) => s.tick()));
    for (const r of results) expect(r.errors).toEqual([]);
    // A fire that loses the per-cron advisory lock leaves its slot unclaimed
    // (claimed:false); later ticks retry it until the due slot is claimed.
    for (let i = 0; i < 5; i++) {
      const count = await prisma.systemCronTrigger.count({
        where: { cronId: CRON_ID },
      });
      if (count === 1) break;
      const r = await schedulers[0].tick();
      expect(r.errors).toEqual([]);
      results.push(r);
    }

    const triggers = await prisma.systemCronTrigger.findMany({
      where: { cronId: CRON_ID },
      orderBy: { scheduledFor: "asc" },
    });
    expect(triggers.map((t) => t.scheduledFor.toISOString())).toEqual([
      "2026-11-14T07:00:00.000Z",
    ]);
    expect(triggers.map((t) => t.taskCount)).toEqual([2]);

    const tasks = await prisma.task.findMany({
      where: { id: { startsWith: `SC-${CRON_ID}-` } },
      orderBy: { id: "asc" },
    });
    expect(tasks.map((t) => t.id)).toEqual([
      `SC-${CRON_ID}-20261114T070000Z-acme-gadgets`,
      `SC-${CRON_ID}-20261114T070000Z-acme-widgets`,
    ]);
    expect(tasks[0].description).toBe(
      "/shipwright:research-docs --auto --repo acme/gadgets",
    );

    // The slot was claimed by exactly one replica.
    const claims = results
      .flatMap((r) => r.fired)
      .filter((f) => f.claimed)
      .map((f) => f.scheduledFor)
      .sort();
    expect(claims).toEqual(["2026-11-14T07:00:00.000Z"]);

    const tickUntilTriggers = async (n: number) => {
      for (let i = 0; i < 3; i++) {
        await Promise.all(schedulers.map((s) => s.tick()));
        if (
          (await prisma.systemCronTrigger.count({
            where: { cronId: CRON_ID },
          })) === n
        )
          break;
      }
    };

    // A later tick in the same minute is idle. The next day's slot is
    // claimed with no tasks while the previous scan tasks are still open.
    expect((await schedulers[0].tick()).status).toBe("idle");
    now = new Date("2026-11-15T07:01:00Z");
    await tickUntilTriggers(2);
    const open = await prisma.systemCronTrigger.findMany({
      where: { cronId: CRON_ID },
      orderBy: { scheduledFor: "asc" },
    });
    expect(open.map((t) => t.taskCount)).toEqual([2, 0]);

    // Once the open tasks are done the next slot fires a fresh task per repo.
    await prisma.task.updateMany({
      where: { id: { startsWith: `SC-${CRON_ID}-` } },
      data: { status: "done" },
    });
    now = new Date("2026-11-16T07:01:00Z");
    await tickUntilTriggers(3);
    expect(
      await prisma.systemCronTrigger.count({ where: { cronId: CRON_ID } }),
    ).toBe(3);
    expect(
      await prisma.task.count({
        where: { id: { startsWith: `SC-${CRON_ID}-` } },
      }),
    ).toBe(4);
  });

  it("fires on the agents' covered repos while the lookup App is unconfigured", async () => {
    const unconfigured = new SystemCronScheduler({
      store,
      lookup: {
        listRepositories: async () => ({ configured: false, repos: [] }),
      },
      coveredRepos: async () => ["acme/widgets"],
      clock: { now: () => now },
      log: () => {},
    });
    expect((await unconfigured.tick()).status).toBe("fired");
    expect(
      await prisma.systemCronTrigger.count({ where: { cronId: CRON_ID } }),
    ).toBe(1);
  });

  it("a 'selected' definition fires only for its selected, visible, unarchived repos", async () => {
    await prisma.systemCronDefinition.update({
      where: { accountId_id: { accountId: DEFAULT_ACCOUNT_ID, id: CRON_ID } },
      data: {
        repoScope: "selected",
        repos: ["acme/widgets", "acme/retired", "acme/gone"],
      },
    });
    const r = await schedulers[0].tick();
    expect(r.errors).toEqual([]);
    const tasks = await prisma.task.findMany({
      where: { id: { startsWith: `SC-${CRON_ID}-` } },
    });
    expect(tasks.length).toBe(1);
    expect(tasks.every((t) => t.id.endsWith("-acme-widgets"))).toBe(true);
  });

  it("a 'selected' definition with an empty intersection claims the slot with no tasks", async () => {
    await prisma.systemCronDefinition.update({
      where: { accountId_id: { accountId: DEFAULT_ACCOUNT_ID, id: CRON_ID } },
      data: { repoScope: "selected", repos: ["acme/retired"] },
    });
    await schedulers[0].tick();
    const triggers = await prisma.systemCronTrigger.findMany({
      where: { cronId: CRON_ID },
    });
    expect(triggers.map((t) => t.taskCount)).toEqual([0]);
    expect(
      await prisma.task.count({
        where: { id: { startsWith: `SC-${CRON_ID}-` } },
      }),
    ).toBe(0);
  });

  it("a multi-account tick lists once per account and fires each definition against its own listing", async () => {
    await prisma.systemCronDefinition.create({
      data: {
        id: CRON_ID_2,
        accountId: ACCOUNT_2,
        name: "Scheduler IT 2",
        schedule: "0 7 * * *",
        timezone: "UTC",
        enabled: true,
        enabledAt: new Date("2026-11-13T08:00:00Z"),
        titleTemplate: "IT2: {repo}",
        descriptionTemplate: "/x --repo {repo}",
      },
    });
    const asked: (string | null | undefined)[] = [];
    const multi = new SystemCronScheduler({
      store,
      lookup: {
        listRepositories: async (accountId) => {
          asked.push(accountId);
          return accountId === ACCOUNT_2
            ? {
                configured: true,
                repos: [{ fullName: "two/only", archived: false }],
              }
            : {
                configured: true,
                repos: [{ fullName: "acme/widgets", archived: false }],
              };
        },
      },
      coveredRepos: COVER_ALL,
      clock: { now: () => now },
      log: () => {},
      error: () => {},
    });
    const r = await multi.tick();
    expect(r.errors).toEqual([]);
    expect(asked.sort()).toEqual(["default", ACCOUNT_2].sort());
    const t2 = await prisma.task.findMany({
      where: { id: { startsWith: `SC-${CRON_ID_2}-` } },
    });
    expect(t2.map((t) => t.id)).toEqual([
      `SC-${CRON_ID_2}-20261114T070000Z-${ACCOUNT_2}-two-only`,
    ]);
    expect(t2[0].accountId).toBe(ACCOUNT_2);
    // CRON_ID_2 extends CRON_ID, so its tasks share the prefix; exclude them.
    const t1 = await prisma.task.findMany({
      where: {
        id: {
          startsWith: `SC-${CRON_ID}-`,
          not: { startsWith: `SC-${CRON_ID_2}-` },
        },
      },
    });
    expect(t1.length).toBe(1);
    expect(t1.every((t) => t.id.endsWith("-acme-widgets"))).toBe(true);
  });

  it("an account without the lookup App fires from its agents' repos", async () => {
    await prisma.systemCronDefinition.create({
      data: {
        id: CRON_ID_2,
        accountId: ACCOUNT_2,
        name: "Scheduler IT 2",
        schedule: "0 7 * * *",
        timezone: "UTC",
        enabled: true,
        enabledAt: new Date("2026-11-13T08:00:00Z"),
        titleTemplate: "IT2: {repo}",
        descriptionTemplate: "/x --repo {repo}",
      },
    });
    const partial = new SystemCronScheduler({
      store,
      lookup: {
        listRepositories: async (accountId) =>
          accountId === ACCOUNT_2
            ? { configured: false, repos: [] }
            : {
                configured: true,
                repos: [{ fullName: "acme/widgets", archived: false }],
              },
      },
      coveredRepos: COVER_ALL,
      clock: { now: () => now },
      log: () => {},
      error: () => {},
    });
    expect((await partial.tick()).status).toBe("fired");
    expect(
      await prisma.systemCronTrigger.count({ where: { cronId: CRON_ID_2 } }),
    ).toBe(1);
    expect(
      await prisma.systemCronTrigger.count({ where: { cronId: CRON_ID } }),
    ).toBe(1);
  });

  it("fires a built-in enabled in two accounts from each account's stored row, with the templates from code", async () => {
    // Rows as an account holds them for a built-in: only enabled, enabledAt
    // and scope are read; the stale code-owned columns are ignored.
    for (const accountId of [DEFAULT_ACCOUNT_ID, ACCOUNT_2]) {
      await prisma.systemCronDefinition.create({
        data: {
          id: BUILT_IN_ID,
          accountId,
          name: "stale",
          schedule: "0 1 * * 2",
          timezone: "UTC",
          enabled: true,
          enabledAt: new Date("2026-11-13T08:00:00Z"),
          titleTemplate: "stale {repo}",
          descriptionTemplate: "stale {repo}",
        },
      });
    }
    const multi = new SystemCronScheduler({
      store,
      lookup: {
        listRepositories: async (accountId) => ({
          configured: true,
          repos: [
            {
              fullName: accountId === ACCOUNT_2 ? "two/only" : "acme/widgets",
              archived: false,
            },
          ],
        }),
      },
      coveredRepos: COVER_ALL,
      clock: { now: () => now },
      log: () => {},
      error: () => {},
    });
    const r = await multi.tick();
    expect(r.errors).toEqual([]);
    // Code schedule "0 6 * * *": the 06:00 slot on the 14th is the latest due.
    const triggers = await prisma.systemCronTrigger.findMany({
      where: { cronId: BUILT_IN_ID },
      orderBy: { accountId: "asc" },
    });
    expect(
      triggers.map((t) => [t.accountId, t.scheduledFor.toISOString()]),
    ).toEqual(
      [
        [DEFAULT_ACCOUNT_ID, "2026-11-14T06:00:00.000Z"],
        [ACCOUNT_2, "2026-11-14T06:00:00.000Z"],
      ].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    );
    const tasks = await prisma.task.findMany({
      where: { id: { startsWith: `SC-${BUILT_IN_ID}-` } },
      orderBy: { accountId: "asc" },
    });
    expect(
      tasks.map((t) => [t.accountId, t.repo, t.description]).sort(),
    ).toEqual(
      [
        [
          DEFAULT_ACCOUNT_ID,
          "acme/widgets",
          "/shipwright:test-readiness --repo acme/widgets --full --publish",
        ],
        [
          ACCOUNT_2,
          "two/only",
          "/shipwright:test-readiness --repo two/only --full --publish",
        ],
      ].sort(),
    );
  });

  it("narrows each account to its loop-enabled agents' repos; an uncovered account claims its slot with no tasks", async () => {
    await prisma.systemCronDefinition.create({
      data: {
        id: CRON_ID_2,
        accountId: ACCOUNT_2,
        name: "Scheduler IT 2",
        schedule: "0 7 * * *",
        timezone: "UTC",
        enabled: true,
        enabledAt: new Date("2026-11-13T08:00:00Z"),
        titleTemplate: "IT2: {repo}",
        descriptionTemplate: "/x --repo {repo}",
      },
    });
    const coverage: Record<string, string[]> = {
      [DEFAULT_ACCOUNT_ID]: ["acme/widgets"], // gadgets: loop-disabled agent only
      [ACCOUNT_2]: [],
    };
    const narrowed = new SystemCronScheduler({
      store,
      lookup: {
        listRepositories: async () => ({
          configured: true,
          repos: [
            { fullName: "acme/widgets", archived: false },
            { fullName: "acme/gadgets", archived: false },
          ],
        }),
      },
      coveredRepos: async (accountId) => coverage[accountId] ?? [],
      clock: { now: () => now },
      log: () => {},
      error: () => {},
    });
    expect((await narrowed.tick()).errors).toEqual([]);
    const t1 = await prisma.task.findMany({
      where: {
        id: {
          startsWith: `SC-${CRON_ID}-`,
          not: { startsWith: `SC-${CRON_ID_2}-` },
        },
      },
    });
    expect(t1.map((t) => [t.accountId, t.repo])).toEqual([
      [DEFAULT_ACCOUNT_ID, "acme/widgets"],
    ]);
    expect(
      await prisma.task.count({
        where: { id: { startsWith: `SC-${CRON_ID_2}-` } },
      }),
    ).toBe(0);
    const t2 = await prisma.systemCronTrigger.findMany({
      where: { cronId: CRON_ID_2, accountId: ACCOUNT_2 },
    });
    expect(t2.map((t) => t.taskCount)).toEqual([0]);

    // An agent appears later: only slots after the claimed one fire.
    coverage[ACCOUNT_2] = ["acme/widgets"];
    expect((await narrowed.tick()).fired).toEqual([]);
    now = new Date("2026-11-15T07:00:30Z");
    await narrowed.tick();
    const t2b = await prisma.task.findMany({
      where: { id: { startsWith: `SC-${CRON_ID_2}-` } },
    });
    expect(t2b.map((t) => [t.accountId, t.id])).toEqual([
      [ACCOUNT_2, `SC-${CRON_ID_2}-20261115T070000Z-${ACCOUNT_2}-acme-widgets`],
    ]);
  });
});
