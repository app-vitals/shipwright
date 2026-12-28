/**
 * task-store/src/task-service.integration.test.ts
 *
 * Integration tests for TaskService.claim()'s atomic-UPDATE concurrent-claim
 * race against a real Postgres DB.
 *
 * Mirrors pull-request-service.integration.test.ts's harness and race
 * pattern, scoped to TaskService.claim()'s simpler two-argument signature
 * (id, claimedBy). Unlike PullRequestService.claim() (keyed on
 * repo/prNumber/commitSha/phase with both a CREATE and an UPDATE path),
 * TaskService.claim() only ever updates an existing row via a single
 * conditional UPDATE — `WHERE id = $1 AND status = 'pending' AND
 * "claimedBy" IS NULL` — so the race to exercise here is two concurrent
 * claim() calls against the SAME seeded pending row.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import {
  BadRequestError,
  ConflictError,
  WebhookDeliveryError,
} from "./errors.ts";
import type { Prisma, Task } from "./index.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";
import type { WebhookDispatcher } from "./webhook-dispatcher.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createPrismaClient(TEST_DB as string);
}

describeOrSkip(
  "TaskService.claim() concurrent-claim race (integration)",
  () => {
    let prisma: PrismaClient;
    let service: TaskService;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new TaskService(prisma);
      // TaskEvent's FK is ON DELETE RESTRICT (TCS-1.1) — clear event rows
      // before their parent Task rows, since claim()/etc. write them.
      await prisma.taskEvent.deleteMany();
      await prisma.task.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    it("concurrent claims against the SAME seeded pending row: exactly one wins, the other gets ConflictError", async () => {
      // Seed a single pending, unclaimed task row.
      const task = await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "concurrent-claim-race",
          status: "pending",
        },
      });

      // Race two simultaneous claim() calls for the same task id. Both read
      // the same stale snapshot conceptually, but claim() itself never does a
      // pre-update JS read/check — the conflict guard lives entirely in the
      // UPDATE's WHERE clause (status = 'pending' AND "claimedBy" IS NULL), so
      // Postgres is the sole arbiter under READ COMMITTED: only one UPDATE can
      // affect the row, the other affects zero rows and must throw
      // ConflictError.
      const results = await Promise.allSettled([
        service.claim(SYSTEM_PRINCIPAL, task.id, "agent-a"),
        service.claim(SYSTEM_PRINCIPAL, task.id, "agent-b"),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");

      // The core assertion the atomic UPDATE guarantees: exactly one winner,
      // exactly one ConflictError. If the conflict check instead lived only in
      // application JS (a read-then-write race), both writers could pass a
      // stale check and clobber each other — yielding two fulfilled results.
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const winner = fulfilled[0];
      if (winner.status === "fulfilled") {
        expect(winner.value.status).toBe("in_progress");
        expect(winner.value.claimedBy).not.toBeNull();
        expect(["agent-a", "agent-b"]).toContain(winner.value.claimedBy ?? "");
        expect(winner.value.claimedAt).not.toBeNull();
        expect(winner.value.heartbeatAt).not.toBeNull();
      }

      const loser = rejected[0];
      if (loser.status === "rejected") {
        expect(loser.reason).toBeInstanceOf(ConflictError);
      }

      // Exactly one claim landed in the DB, held by the winner.
      const row = await prisma.task.findUnique({ where: { id: task.id } });
      expect(row).not.toBeNull();
      if (!row) return;
      expect(row.status).toBe("in_progress");
      expect(row.claimedBy).not.toBeNull();
      if (winner.status === "fulfilled") {
        expect(row.claimedBy).toBe(winner.value.claimedBy);
      }
      expect(row.claimedAt).not.toBeNull();
      expect(row.heartbeatAt).not.toBeNull();
    });

    it("sequential claim after a claim on the same task still returns ConflictError (guard preserved)", async () => {
      const task = await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "sequential-claim-guard",
          status: "pending",
        },
      });

      // First claim wins outright.
      const first = await service.claim(SYSTEM_PRINCIPAL, task.id, "agent-a");
      expect(first.claimedBy).toBe("agent-a");
      expect(first.status).toBe("in_progress");

      // A second claim on the same, now-already-claimed row must 409 — the
      // WHERE clause's "claimedBy" IS NULL guard must reject it just as
      // reliably in the sequential case as in the concurrent race above.
      let caught: unknown;
      try {
        await service.claim(SYSTEM_PRINCIPAL, task.id, "agent-b");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConflictError);

      // The original claim is untouched.
      const row = await prisma.task.findUnique({ where: { id: task.id } });
      expect(row?.claimedBy).toBe("agent-a");
      expect(row?.status).toBe("in_progress");
    });

    it("claim() writes exactly the expected TaskEvent rows atomically (TCS-1.1)", async () => {
      const task = await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "claim-writes-task-events",
          status: "pending",
        },
      });

      const claimed = await service.claim(SYSTEM_PRINCIPAL, task.id, "agent-a");
      expect(claimed.status).toBe("in_progress");

      const events = await prisma.taskEvent.findMany({
        where: { taskId: task.id },
        orderBy: { field: "asc" },
      });

      // claim() changes status/claimedBy/claimedAt/startedAt/heartbeatAt in
      // the underlying UPDATE, but heartbeatAt is excluded from the audit
      // trail entirely (computeTaskTransitionDiff's TASK_AUDITED_FIELDS
      // allowlist omits it) — so exactly 4 rows are expected, one per
      // audited field that actually changed.
      const byField = Object.fromEntries(events.map((e) => [e.field, e]));
      expect(Object.keys(byField).sort()).toEqual(
        ["claimedAt", "claimedBy", "startedAt", "status"].sort(),
      );

      expect(byField.status.oldValue).toBe("pending");
      expect(byField.status.newValue).toBe("in_progress");
      expect(byField.status.method).toBe("claim");
      expect(byField.status.actor).toBe("agent-a");

      expect(byField.claimedBy.oldValue).toBeNull();
      expect(byField.claimedBy.newValue).toBe("agent-a");

      expect(byField.claimedAt.oldValue).toBeNull();
      expect(byField.claimedAt.newValue).not.toBeNull();

      expect(byField.startedAt.oldValue).toBeNull();
      expect(byField.startedAt.newValue).not.toBeNull();

      // No heartbeatAt row exists at all — confirms the exclusion holds even
      // though claim() does write heartbeatAt on the Task row itself.
      expect(byField.heartbeatAt).toBeUndefined();

      // Every row from this single claim() call shares the same `at` stamp —
      // confirms they were written together as one transition, not drifting
      // timestamps from separate writes.
      const atValues = new Set(events.map((e) => e.at));
      expect(atValues.size).toBe(1);
    });

    it("remove() deletes a task that has TaskEvent rows, without a foreign-key violation (TCS-1.1)", async () => {
      const task = await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "remove-with-events",
          status: "pending",
        },
      });
      await service.claim(SYSTEM_PRINCIPAL, task.id, "agent-a");

      const eventsBefore = await prisma.taskEvent.count({
        where: { taskId: task.id },
      });
      expect(eventsBefore).toBeGreaterThan(0);

      // TaskEvent's FK is ON DELETE RESTRICT — a naive prisma.task.delete()
      // would throw a foreign-key violation here. remove() must clear the
      // task's TaskEvent rows first, in the same transaction.
      await service.remove(SYSTEM_PRINCIPAL, task.id);

      const row = await prisma.task.findUnique({ where: { id: task.id } });
      expect(row).toBeNull();

      const eventsAfter = await prisma.taskEvent.count({
        where: { taskId: task.id },
      });
      expect(eventsAfter).toBe(0);
    });

    it("getEvents() returns rows from both a claim() and a subsequent release(), ordered oldest-first (TCS-1.2)", async () => {
      const task = await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          title: "claim-then-release-events",
          status: "pending",
        },
      });

      await service.claim(SYSTEM_PRINCIPAL, task.id, "agent-x");
      await service.release(SYSTEM_PRINCIPAL, task.id);

      const result = await service.getEvents(SYSTEM_PRINCIPAL, task.id);

      // claim() writes 4 rows (status/claimedBy/claimedAt/startedAt) and
      // release() writes 3 rows (status/claimedBy/claimedAt) — both
      // transitions' rows must be present in the audit trail.
      expect(result.total).toBe(7);
      expect(result.events).toHaveLength(7);

      const claimEvents = result.events.filter((e) => e.method === "claim");
      const releaseEvents = result.events.filter((e) => e.method === "release");
      expect(claimEvents).toHaveLength(4);
      expect(releaseEvents).toHaveLength(3);

      // Ordered oldest-first by `at` — every claim() row must precede every
      // release() row given the sequential await above.
      const claimAts = claimEvents.map((e) => e.at);
      const releaseAts = releaseEvents.map((e) => e.at);
      const maxClaimAt = claimAts.sort().at(-1) as string;
      const minReleaseAt = releaseAts.sort()[0] as string;
      expect(maxClaimAt <= minReleaseAt).toBe(true);

      // The returned array itself is sorted ascending by `at`.
      const ats = result.events.map((e) => e.at);
      const sortedAts = [...ats].sort();
      expect(ats).toEqual(sortedAts);

      // Spot-check the status transition rows from each phase.
      const statusClaim = claimEvents.find((e) => e.field === "status");
      expect(statusClaim?.oldValue).toBe("pending");
      expect(statusClaim?.newValue).toBe("in_progress");

      const statusRelease = releaseEvents.find((e) => e.field === "status");
      expect(statusRelease?.oldValue).toBe("in_progress");
      expect(statusRelease?.newValue).toBe("pending");
    });
  },
);

/**
 * TSW-1.2 — dispatcher-failure rollback + payload shape, against a real
 * Postgres DB. A thrown WebhookDeliveryError inside the $transaction
 * callback must propagate uncaught (Prisma rolls back automatically) so the
 * original call rejects with the same error and no partial write survives —
 * this is Postgres's transaction guarantee, not something a fake DB/mock
 * dispatcher could verify.
 */
describeOrSkip("TaskService dispatcher wiring (TSW-1.2, integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  function throwingDispatcher(): WebhookDispatcher {
    return async () => {
      throw new WebhookDeliveryError("simulated webhook delivery failure");
    };
  }

  it("create(): a dispatcher failure rolls back the task row (no row survives)", async () => {
    const service = new TaskService(prisma, undefined, throwingDispatcher());

    await expect(
      service.create(
        TEST_PRINCIPAL,
        {
          title: "should-not-persist",
          status: "pending",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      ),
    ).rejects.toBeInstanceOf(WebhookDeliveryError);

    const rows = await prisma.task.findMany({
      where: { title: "should-not-persist" },
    });
    expect(rows).toHaveLength(0);
  });

  it("update(): a dispatcher failure rolls back the update (task unchanged)", async () => {
    const seeded = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "original-title",
        status: "pending",
      },
    });
    const service = new TaskService(prisma, undefined, throwingDispatcher());

    await expect(
      service.update(SYSTEM_PRINCIPAL, seeded.id, { title: "new-title" }),
    ).rejects.toBeInstanceOf(WebhookDeliveryError);

    const row = await prisma.task.findUnique({ where: { id: seeded.id } });
    expect(row?.title).toBe("original-title");
  });

  it("claim(): a dispatcher failure rolls back the claim (task remains pending, unclaimed)", async () => {
    const seeded = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "claim-rollback",
        status: "pending",
      },
    });
    const service = new TaskService(prisma, undefined, throwingDispatcher());

    await expect(
      service.claim(SYSTEM_PRINCIPAL, seeded.id, "agent-a"),
    ).rejects.toBeInstanceOf(WebhookDeliveryError);

    const row = await prisma.task.findUnique({ where: { id: seeded.id } });
    expect(row?.status).toBe("pending");
    expect(row?.claimedBy).toBeNull();
    expect(row?.claimedAt).toBeNull();
  });

  it("complete(): dispatcher is called with ('task.write', [theCompletedTask]) right before returning", async () => {
    const seeded = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "dispatch-payload-shape",
        status: "in_progress",
      },
    });

    const calls: Array<{ type: string; data: unknown }> = [];
    const dispatcher: WebhookDispatcher = async (type, data) => {
      calls.push({ type, data });
    };
    const service = new TaskService(prisma, undefined, dispatcher);

    const result = await service.complete(SYSTEM_PRINCIPAL, seeded.id);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.type).toBe("task.write");
    // ACM-5.2: the webhook carries the stored row; owner fields are not
    // columns, so only the read response adds them from the session.
    const {
      owner: _o,
      ownerId: _i,
      ownerType: _t,
      ...row
    } = result as Task & Record<string, unknown>;
    expect(calls[0]?.data).toEqual([row]);
  });
});

// TLH-2.1: colliding task `pr` links warn (never reject).
describeOrSkip("TaskService colliding pr link warning (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;
  let warnings: string[];
  const realWarn = console.warn;

  beforeEach(async () => {
    prisma = makePrisma();
    service = new TaskService(prisma);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    warnings = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
  });

  afterEach(async () => {
    console.warn = realWarn;
    await prisma.$disconnect();
  });

  const collisionWarnings = () =>
    warnings.filter((w) => w.includes("pr collision"));

  async function seedHolder(over: Record<string, unknown> = {}): Promise<void> {
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: "HOLDER-1",
        title: "holder",
        status: "pr_open",
        repo: "org/repo",
        branch: "feat/a",
        pr: 42,
        ...over,
      },
    });
  }

  it("PATCH to a pr held by a non-terminal task on a different branch warns and still succeeds", async () => {
    await seedHolder();
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: "NEW-1",
        title: "new",
        status: "in_progress",
        repo: "org/repo",
        branch: "feat/b",
      },
    });
    const updated = await service.update(SYSTEM_PRINCIPAL, "NEW-1", { pr: 42 });
    expect(updated.pr).toBe(42);
    expect(collisionWarnings()).toHaveLength(1);
    expect(collisionWarnings()[0]).toContain("HOLDER-1");
  });

  it("create() with a colliding pr warns and still succeeds", async () => {
    await seedHolder();
    const created = await service.create(
      TEST_PRINCIPAL,
      {
        id: "NEW-2",
        title: "new",
        status: "pr_open",
        repo: "org/repo",
        branch: "feat/b",
        pr: 42,
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(created.pr).toBe(42);
    expect(collisionWarnings()).toHaveLength(1);
  });

  it("bulk() with a colliding pr warns and still succeeds", async () => {
    await seedHolder();
    const res = await service.bulk(
      TEST_PRINCIPAL,
      [
        {
          id: "NEW-3",
          title: "new",
          status: "pr_open",
          repo: "org/repo",
          branch: "feat/b",
          pr: 42,
        },
      ],
      undefined,
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(res.inserted).toBe(1);
    expect(collisionWarnings()).toHaveLength(1);
  });

  it("does not warn for same-branch bundle-mates", async () => {
    await seedHolder();
    await service.create(
      TEST_PRINCIPAL,
      {
        id: "NEW-4",
        title: "mate",
        status: "pr_open",
        repo: "org/repo",
        branch: "feat/a",
        pr: 42,
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(collisionWarnings()).toHaveLength(0);
  });

  it("does not warn when the holder is terminal", async () => {
    await seedHolder({ status: "merged" });
    await service.create(
      TEST_PRINCIPAL,
      {
        id: "NEW-5",
        title: "new",
        status: "pr_open",
        repo: "org/repo",
        branch: "feat/b",
        pr: 42,
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(collisionWarnings()).toHaveLength(0);
  });

  it("does not warn for a different repo", async () => {
    await seedHolder();
    await service.create(
      TEST_PRINCIPAL,
      {
        id: "NEW-6",
        title: "new",
        status: "pr_open",
        repo: "org/other",
        branch: "feat/b",
        pr: 42,
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(collisionWarnings()).toHaveLength(0);
  });

  it("does not warn when re-setting the task's own pr", async () => {
    await seedHolder();
    await service.update(SYSTEM_PRINCIPAL, "HOLDER-1", { pr: 42 });
    expect(collisionWarnings()).toHaveLength(0);
  });
});

// Cron-origin session derivation + PATCH session upsert (SCS-1.1).
describeOrSkip("TaskService cron session derivation (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;
  const realWarn = console.warn;

  const cron = {
    status: "pending" as const,
    originKind: "cron",
    originRef: "error-patrol",
    repo: "app-vitals/shipwright",
  };
  const sessionRow = (slug: string) =>
    prisma.session.findFirst({ where: { slug } });

  beforeEach(async () => {
    prisma = makePrisma();
    service = new TaskService(prisma);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
    console.warn = () => {};
  });

  afterEach(async () => {
    console.warn = realWarn;
    await prisma.$disconnect();
  });

  it("create() derives the session and creates the Session row", async () => {
    const t = await service.create(
      TEST_PRINCIPAL,
      {
        id: "CS-1",
        title: "t",
        ...cron,
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(t.session).toBe("error-patrol-shipwright");
    expect(await sessionRow("error-patrol-shipwright")).not.toBeNull();
  });

  it("create() keeps an explicit session", async () => {
    const t = await service.create(
      TEST_PRINCIPAL,
      {
        id: "CS-2",
        title: "t",
        session: "mine",
        ...cron,
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(t.session).toBe("mine");
    expect(await sessionRow("error-patrol-shipwright")).toBeNull();
  });

  it("create() derives nothing for non-cron origin or blank repo", async () => {
    const a = await service.create(
      TEST_PRINCIPAL,
      {
        id: "CS-3",
        title: "t",
        ...cron,
        originKind: "document",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    const b = await service.create(
      TEST_PRINCIPAL,
      {
        id: "CS-4",
        title: "t",
        ...cron,
        repo: "",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(a.session).toBeNull();
    expect(b.session).toBeNull();
  });

  it("create() with an invalid-slug originRef succeeds with no session", async () => {
    const t = await service.create(
      TEST_PRINCIPAL,
      {
        id: "CS-5",
        title: "t",
        ...cron,
        originRef: "9 bad",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(t.session).toBeNull();
  });

  it("bulk() derives sessions and keeps explicit ones", async () => {
    await service.bulk(
      TEST_PRINCIPAL,
      [
        { id: "CS-6", title: "t", ...cron },
        {
          id: "CS-7",
          title: "t",
          session: "explicit",
          ...cron,
        },
      ],
      undefined,
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(
      (await prisma.task.findUnique({ where: { id: "CS-6" } }))?.session,
    ).toBe("error-patrol-shipwright");
    expect(
      (await prisma.task.findUnique({ where: { id: "CS-7" } }))?.session,
    ).toBe("explicit");
    expect(await sessionRow("error-patrol-shipwright")).not.toBeNull();
    expect(await sessionRow("explicit")).not.toBeNull();
  });

  it("update() with a non-blank session creates the Session row", async () => {
    await service.create(
      TEST_PRINCIPAL,
      {
        id: "CS-8",
        title: "t",
        status: "pending",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(await sessionRow("patched-session")).toBeNull();
    await service.update(SYSTEM_PRINCIPAL, "CS-8", {
      session: "patched-session",
    });
    expect(await sessionRow("patched-session")).not.toBeNull();
  });
});

describeOrSkip(
  "TaskService.update() metadata merge-patch (integration)",
  () => {
    let prisma: PrismaClient;
    let service: TaskService;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new TaskService(prisma);
      await prisma.taskEvent.deleteMany();
      await prisma.task.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    it("merges nested objects, null deletes a key, arrays replace", async () => {
      await service.create(
        TEST_PRINCIPAL,
        {
          id: "MP-1",
          title: "t",
          status: "pending",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      await service.update(SYSTEM_PRINCIPAL, "MP-1", {
        metadata: { a: { b: 1 }, list: [1, 2] },
      });
      const merged = await service.update(SYSTEM_PRINCIPAL, "MP-1", {
        metadata: { a: { c: 2 }, list: [3] },
      });
      expect(merged.metadata).toEqual({ a: { b: 1, c: 2 }, list: [3] });
      const deleted = await service.update(SYSTEM_PRINCIPAL, "MP-1", {
        metadata: { a: null },
      });
      expect(deleted.metadata).toEqual({ list: [3] });
    });

    it("creates the object when the stored metadata is null", async () => {
      await service.create(
        TEST_PRINCIPAL,
        {
          id: "MP-2",
          title: "t",
          status: "pending",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      const updated = await service.update(SYSTEM_PRINCIPAL, "MP-2", {
        metadata: { k: "v" },
      });
      expect(updated.metadata).toEqual({ k: "v" });
    });

    it("rejects a non-object metadata body with BadRequestError", async () => {
      await service.create(
        TEST_PRINCIPAL,
        {
          id: "MP-3",
          title: "t",
          status: "pending",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      for (const bad of [[1], "str", 5, null]) {
        await expect(
          (async () =>
            service.update(SYSTEM_PRINCIPAL, "MP-3", {
              metadata: bad as unknown as Prisma.InputJsonValue,
            }))(),
        ).rejects.toBeInstanceOf(BadRequestError);
      }
    });

    it("leaves metadata untouched when the PATCH omits it", async () => {
      await service.create(
        TEST_PRINCIPAL,
        {
          id: "MP-4",
          title: "t",
          status: "pending",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      await service.update(SYSTEM_PRINCIPAL, "MP-4", { metadata: { keep: 1 } });
      const updated = await service.update(SYSTEM_PRINCIPAL, "MP-4", {
        note: "x",
      });
      expect(updated.metadata).toEqual({ keep: 1 });
    });

    it("concurrent writers of different top-level keys both survive", async () => {
      await service.create(
        TEST_PRINCIPAL,
        {
          id: "MP-5",
          title: "t",
          status: "pending",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          service.update(SYSTEM_PRINCIPAL, "MP-5", {
            metadata: { [`writer${i}`]: { n: i } },
          }),
        ),
      );
      const row = await prisma.task.findUnique({ where: { id: "MP-5" } });
      expect(Object.keys(row?.metadata as object).sort()).toEqual(
        Array.from({ length: 8 }, (_, i) => `writer${i}`).sort(),
      );
    });

    it("records a metadata change in the task-transition audit event", async () => {
      await service.create(
        TEST_PRINCIPAL,
        {
          id: "MP-6",
          title: "t",
          status: "pending",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      await service.update(SYSTEM_PRINCIPAL, "MP-6", { metadata: { a: 1 } });
      await service.update(SYSTEM_PRINCIPAL, "MP-6", { metadata: { b: 2 } });
      const events = await prisma.taskEvent.findMany({
        where: { taskId: "MP-6", field: "metadata" },
        orderBy: { createdAt: "asc" },
      });
      const last = events[events.length - 1];
      expect(JSON.parse(last?.newValue as string)).toEqual({ a: 1, b: 2 });
    });
  },
);

describeOrSkip(
  "TaskService dependency id lookups resolve flagged edges (integration)",
  () => {
    let prisma: PrismaClient;
    let service: TaskService;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new TaskService(prisma);
      await prisma.taskEvent.deleteMany();
      await prisma.task.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    it("get() resolves ID@released against the bare dependency id", async () => {
      await service.create(
        TEST_PRINCIPAL,
        {
          id: "FD-B",
          title: "dep",
          status: "merged",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      await service.create(
        TEST_PRINCIPAL,
        {
          id: "FD-A",
          title: "a",
          status: "pending",
          dependencies: ["FD-B@released"],
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      const blocked = await service.get(SYSTEM_PRINCIPAL, "FD-A");
      expect(blocked?.blockedBy).toEqual([
        { type: "dependency", id: "FD-B", status: "merged" },
      ]);

      await service.update(SYSTEM_PRINCIPAL, "FD-B", { status: "released" });
      const cleared = await service.get(SYSTEM_PRINCIPAL, "FD-A");
      expect(cleared?.blockedBy).toEqual([]);
    });

    it("list(state=blocked) resolves flagged dependency entries", async () => {
      await service.create(
        TEST_PRINCIPAL,
        {
          id: "FD-D",
          title: "dep",
          status: "pr_open",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      await service.create(
        TEST_PRINCIPAL,
        {
          id: "FD-C",
          title: "c",
          status: "pending",
          dependencies: ["FD-D@deployed"],
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      const blocked = await service.listBlocked(TEST_PRINCIPAL);
      const c = blocked.find((t) => t.id === "FD-C");
      expect(c?.blockedBy).toEqual([
        { type: "dependency", id: "FD-D", status: "pr_open" },
      ]);
    });
  },
);
