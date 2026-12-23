/**
 * task-store/src/session-service.integration.test.ts
 *
 * Integration tests for SessionService.upsert() and its wiring into
 * TaskService.create()/bulk() (SESH-1.2), against a real Postgres DB.
 *
 * Covers:
 *   - a task write with a non-blank session creates the Session row
 *   - a second write to the same session does not change createdAt or
 *     overwrite an existing title
 *   - bulk() upserts the Session row the same way as create()
 *   - writing into an archived session clears archivedAt (un-archive)
 *   - session: null / "" / "   " create no Session row at all, and
 *     create()/bulk() still work unchanged for those tasks
 *   - TSW-1.3: bulk() is now atomic — one $transaction for the whole call.
 *     A mid-batch P2002 collision rolls back every row inserted earlier in
 *     the same call (including their session upserts) and rejects with
 *     ConflictError; a full-batch success fires exactly one task.write event
 *     containing every created row; a webhook failure mid-batch also rolls
 *     back the whole batch and rejects with WebhookDeliveryError.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { ConflictError, WebhookDeliveryError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { SessionService } from "./session-service.ts";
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
  "SessionService upsert via TaskService.create()/bulk() (integration)",
  () => {
    let prisma: PrismaClient;
    let service: TaskService;

    beforeEach(async () => {
      prisma = makePrisma();
      service = new TaskService(prisma);
      // TaskEvent's FK is ON DELETE RESTRICT (TCS-1.1) — clear event rows
      // before their parent Task rows.
      await prisma.taskEvent.deleteMany();
      await prisma.task.deleteMany();
      await prisma.session.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    // ─── create() ────────────────────────────────────────────────────────────

    it("create() with session: 'x' creates a Session row with slug 'x'", async () => {
      const task = await service.create(
        TEST_PRINCIPAL,
        {
          title: "task with session",
          status: "pending",
          session: "x",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      expect(task.session).toBe("x");

      const row = await prisma.session.findUnique({
        where: { accountId_slug: { accountId: DEFAULT_ACCOUNT_ID, slug: "x" } },
      });
      expect(row).not.toBeNull();
      expect(row?.slug).toBe("x");
      expect(row?.title).toBeNull();
      expect(row?.archivedAt).toBeNull();
    });

    it("a second create() into the same session does not change createdAt or overwrite an existing title", async () => {
      // Seed a Session with a title directly — create() has no way to set a
      // title itself, so this simulates a row that was titled some other way.
      const seeded = await prisma.session.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          slug: "x",
          title: "My Session Title",
        },
      });

      await service.create(
        TEST_PRINCIPAL,
        {
          title: "first task",
          status: "pending",
          session: "x",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      const afterFirst = await prisma.session.findUnique({
        where: { accountId_slug: { accountId: DEFAULT_ACCOUNT_ID, slug: "x" } },
      });
      expect(afterFirst?.title).toBe("My Session Title");
      expect(afterFirst?.createdAt.getTime()).toBe(seeded.createdAt.getTime());

      // A second write to the same session must not change createdAt or wipe
      // the title.
      await service.create(
        TEST_PRINCIPAL,
        {
          title: "second task",
          status: "pending",
          session: "x",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      const afterSecond = await prisma.session.findUnique({
        where: { accountId_slug: { accountId: DEFAULT_ACCOUNT_ID, slug: "x" } },
      });
      expect(afterSecond?.title).toBe("My Session Title");
      expect(afterSecond?.createdAt.getTime()).toBe(seeded.createdAt.getTime());

      // Exactly one Session row exists for the slug — no duplicate created.
      const count = await prisma.session.count({ where: { slug: "x" } });
      expect(count).toBe(1);
    });

    it("writing a task into an archived session clears archivedAt (un-archive)", async () => {
      const archivedAt = new Date("2026-01-01T00:00:00.000Z");
      await prisma.session.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          slug: "archived-session",
          archivedAt,
          archivedBy: "someone",
        },
      });

      await service.create(
        TEST_PRINCIPAL,
        {
          title: "revives the session",
          status: "pending",
          session: "archived-session",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );

      const row = await prisma.session.findUnique({
        where: {
          accountId_slug: {
            accountId: DEFAULT_ACCOUNT_ID,
            slug: "archived-session",
          },
        },
      });
      expect(row?.archivedAt).toBeNull();
      // archivedBy is untouched by the upsert hook — out of scope for v1.
      expect(row?.archivedBy).toBe("someone");
    });

    // ─── bulk() ───────────────────────────────────────────────────────────────

    it("bulk() with session: 'x' on one or more tasks upserts the Session row", async () => {
      const result = await service.bulk(
        TEST_PRINCIPAL,
        [
          {
            title: "bulk task 1",
            status: "pending",
            session: "bulk-x",
          },
          {
            title: "bulk task 2",
            status: "pending",
            session: "bulk-x",
          },
          {
            title: "bulk task 3",
            status: "pending",
            session: "bulk-y",
          },
        ],
        undefined,
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      expect(result.inserted).toBe(3);
      expect(result.skipped).toEqual([]);

      const rowX = await prisma.session.findUnique({
        where: {
          accountId_slug: { accountId: DEFAULT_ACCOUNT_ID, slug: "bulk-x" },
        },
      });
      expect(rowX).not.toBeNull();
      const rowY = await prisma.session.findUnique({
        where: {
          accountId_slug: { accountId: DEFAULT_ACCOUNT_ID, slug: "bulk-y" },
        },
      });
      expect(rowY).not.toBeNull();

      // Only one Session row for "bulk-x" despite two tasks writing into it.
      const countX = await prisma.session.count({
        where: { slug: "bulk-x" },
      });
      expect(countX).toBe(1);
    });

    it("bulk() writing into an archived session clears archivedAt", async () => {
      await prisma.session.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          slug: "bulk-archived",
          archivedAt: new Date(),
        },
      });

      const result = await service.bulk(
        TEST_PRINCIPAL,
        [
          {
            title: "bulk revive",
            status: "pending",
            session: "bulk-archived",
          },
        ],
        undefined,
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      expect(result.inserted).toBe(1);

      const row = await prisma.session.findUnique({
        where: {
          accountId_slug: {
            accountId: DEFAULT_ACCOUNT_ID,
            slug: "bulk-archived",
          },
        },
      });
      expect(row?.archivedAt).toBeNull();
    });

    it("bulk()'s P2002 collision rolls back the entire batch, including already-processed session upserts", async () => {
      const existing = await service.create(
        TEST_PRINCIPAL,
        {
          id: "dup-id",
          title: "existing task",
          status: "pending",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      expect(existing.id).toBe("dup-id");

      await expect(
        service.bulk(
          TEST_PRINCIPAL,
          [
            {
              title: "fine task",
              status: "pending",
              session: "bulk-ok",
            },
            {
              id: "dup-id",
              title: "colliding task",
              status: "pending",
              session: "should-not-exist",
            },
          ],
          undefined,
          { accountOverride: DEFAULT_ACCOUNT_ID },
        ),
      ).rejects.toBeInstanceOf(ConflictError);

      // The colliding task's session upsert must not have run.
      const shouldNotExist = await prisma.session.findUnique({
        where: {
          accountId_slug: {
            accountId: DEFAULT_ACCOUNT_ID,
            slug: "should-not-exist",
          },
        },
      });
      expect(shouldNotExist).toBeNull();

      // The WHOLE batch rolled back — "fine task"'s session upsert, which ran
      // earlier in the same transaction, must also not have landed.
      const fine = await prisma.session.findUnique({
        where: {
          accountId_slug: { accountId: DEFAULT_ACCOUNT_ID, slug: "bulk-ok" },
        },
      });
      expect(fine).toBeNull();

      // "fine task" itself must not exist as a row either.
      const fineTask = await prisma.task.findFirst({
        where: { title: "fine task" },
      });
      expect(fineTask).toBeNull();
    });

    it("bulk(): full-batch success fires exactly one task.write event containing every created row", async () => {
      const calls: Array<{ type: string; data: unknown }> = [];
      const dispatcher: WebhookDispatcher = async (type, data) => {
        calls.push({ type, data });
      };
      const dispatchingService = new TaskService(prisma, undefined, dispatcher);

      const result = await dispatchingService.bulk(
        TEST_PRINCIPAL,
        [
          {
            title: "batch task 1",
            status: "pending",
          },
          {
            title: "batch task 2",
            status: "pending",
          },
          {
            title: "batch task 3",
            status: "pending",
          },
        ],
        undefined,
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );

      expect(result.inserted).toBe(3);
      expect(result.skipped).toEqual([]);

      expect(calls).toHaveLength(1);
      expect(calls[0]?.type).toBe("task.write");
      const dispatched = calls[0]?.data as Array<{ title: string }>;
      expect(dispatched).toHaveLength(3);
      expect(dispatched.map((t) => t.title).sort()).toEqual([
        "batch task 1",
        "batch task 2",
        "batch task 3",
      ]);
    });

    it("bulk(): a mid-batch P2002 collision rolls back every row in the batch (proven via direct Postgres query, not just the rejected promise)", async () => {
      await service.create(
        TEST_PRINCIPAL,
        {
          id: "mid-batch-dup",
          title: "seeded",
          status: "pending",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );

      await expect(
        service.bulk(
          TEST_PRINCIPAL,
          [
            {
              title: "before-collision",
              status: "pending",
            },
            {
              id: "mid-batch-dup",
              title: "colliding",
              status: "pending",
            },
            {
              title: "after-collision",
              status: "pending",
            },
          ],
          undefined,
          { accountOverride: DEFAULT_ACCOUNT_ID },
        ),
      ).rejects.toBeInstanceOf(ConflictError);

      const before = await prisma.task.findFirst({
        where: { title: "before-collision" },
      });
      expect(before).toBeNull();

      const after = await prisma.task.findFirst({
        where: { title: "after-collision" },
      });
      expect(after).toBeNull();
    });

    it("bulk(): a webhook failure mid-batch rolls back every row in the batch and rejects with WebhookDeliveryError", async () => {
      const throwingDispatcher: WebhookDispatcher = async () => {
        throw new WebhookDeliveryError("simulated webhook delivery failure");
      };
      const failingService = new TaskService(
        prisma,
        undefined,
        throwingDispatcher,
      );

      await expect(
        failingService.bulk(
          TEST_PRINCIPAL,
          [
            {
              title: "webhook-fail-1",
              status: "pending",
            },
            {
              title: "webhook-fail-2",
              status: "pending",
            },
            {
              title: "webhook-fail-3",
              status: "pending",
            },
          ],
          undefined,
          { accountOverride: DEFAULT_ACCOUNT_ID },
        ),
      ).rejects.toBeInstanceOf(WebhookDeliveryError);

      const rows = await prisma.task.findMany({
        where: { title: { startsWith: "webhook-fail-" } },
      });
      expect(rows).toHaveLength(0);
    });

    // ─── concurrency ────────────────────────────────────────────────────────

    it("two concurrent create()s into the same brand-new session both succeed and leave exactly one Session row", async () => {
      // Regression guard: upsert() used to do a plain findUnique-then-create,
      // which isn't atomic — two overlapping transactions writing into the
      // same brand-new slug could both observe "no row yet", then race on
      // session.create(). A caught P2002 from inside a Prisma interactive
      // transaction doesn't actually recover it either: Postgres marks the
      // whole transaction aborted after any failed statement, so the
      // subsequent COMMIT silently discards it (including the
      // already-successful Task insert) without Prisma surfacing an error —
      // the promise resolves "fulfilled" with data that was never actually
      // persisted. upsert() now issues a single atomic
      // `INSERT ... ON CONFLICT (slug) DO UPDATE` via Prisma's native
      // session.upsert(), which has no such race window.
      const results = await Promise.allSettled([
        service.create(
          TEST_PRINCIPAL,
          {
            title: "racer a",
            status: "pending",
            session: "fresh-race-slug",
          },
          { accountOverride: DEFAULT_ACCOUNT_ID },
        ),
        service.create(
          TEST_PRINCIPAL,
          {
            title: "racer b",
            status: "pending",
            session: "fresh-race-slug",
          },
          { accountOverride: DEFAULT_ACCOUNT_ID },
        ),
      ]);

      const rejected = results.filter((r) => r.status === "rejected");
      expect(rejected).toEqual([]);

      const rows = await prisma.session.findMany({
        where: { slug: "fresh-race-slug" },
      });
      expect(rows).toHaveLength(1);

      const tasks = await prisma.task.findMany({
        where: { session: "fresh-race-slug" },
      });
      expect(tasks).toHaveLength(2);
    });

    // ─── no-op for blank session ───────────────────────────────────────────────

    it("create() with session: null creates no Session row", async () => {
      const task = await service.create(
        TEST_PRINCIPAL,
        {
          title: "no session",
          status: "pending",
          session: null,
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      expect(task.session).toBeNull();
      const count = await prisma.session.count();
      expect(count).toBe(0);
    });

    it("create() with session: '' creates no Session row", async () => {
      const task = await service.create(
        TEST_PRINCIPAL,
        {
          title: "empty session",
          status: "pending",
          session: "",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      expect(task.session).toBe("");
      const count = await prisma.session.count();
      expect(count).toBe(0);
    });

    it("create() with session: '   ' (whitespace-only) creates no Session row", async () => {
      const task = await service.create(
        TEST_PRINCIPAL,
        {
          title: "whitespace session",
          status: "pending",
          session: "   ",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      expect(task.session).toBe("   ");
      const count = await prisma.session.count();
      expect(count).toBe(0);
    });

    it("bulk() with session: null/''/'   ' creates no Session rows and tasks still insert", async () => {
      const result = await service.bulk(
        TEST_PRINCIPAL,
        [
          {
            title: "bulk null",
            status: "pending",
            session: null,
          },
          {
            title: "bulk empty",
            status: "pending",
            session: "",
          },
          {
            title: "bulk whitespace",
            status: "pending",
            session: "   ",
          },
        ],
        undefined,
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      expect(result.inserted).toBe(3);
      expect(result.skipped).toEqual([]);
      const count = await prisma.session.count();
      expect(count).toBe(0);
    });
  },
);

// ─── list() / get() (SESH-2.2) ─────────────────────────────────────────────────
//
// The smoke tests in routes/sessions.smoke.test.ts inject a hand-written
// SessionServiceLike double — they verify the route's contract, but never
// execute SessionService.list()/get()'s real Prisma-backed logic (state
// filtering, agentScope visibility, sorting). Per data_layer_own_database,
// that logic belongs here, against a real Postgres DB, not mocked.

describeOrSkip("SessionService.list() / get() (integration)", () => {
  let prisma: PrismaClient;
  let taskService: TaskService;
  let sessionService: SessionService;

  beforeEach(async () => {
    prisma = makePrisma();
    taskService = new TaskService(prisma);
    sessionService = new SessionService(prisma);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("list({ repoScope }) returns a session only when every task repo is in the set (ACM-7.6)", async () => {
    const mk = (id: string, session: string, repo: string) =>
      taskService.create(
        TEST_PRINCIPAL,
        {
          id,
          title: id,
          status: "pending",
          session,
          repo,
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
    await mk("rs-a1", "rs-inside", "org/a");
    await mk("rs-a2", "rs-inside", "org/b");
    await mk("rs-b1", "rs-mixed", "org/a");
    await mk("rs-b2", "rs-mixed", "org/z");
    await mk("rs-c1", "rs-outside", "org/z");
    await taskService.create(
      TEST_PRINCIPAL,
      {
        id: "rs-d1",
        title: "no repo",
        status: "pending",
        session: "rs-norepo",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const slugsFor = async (repoScope?: string[]) =>
      (
        await sessionService.list({ state: "all", repoScope }, SYSTEM_PRINCIPAL)
      ).sessions
        .map((s) => s.slug)
        .sort();

    expect(await slugsFor(["org/a", "org/b"])).toEqual(["rs-inside"]);
    expect(await slugsFor(["org/a", "org/b", "org/z"])).toEqual([
      "rs-inside",
      "rs-mixed",
      "rs-outside",
    ]);
    expect(await slugsFor([])).toEqual([]);
    expect(await slugsFor(undefined)).toEqual([
      "rs-inside",
      "rs-mixed",
      "rs-norepo",
      "rs-outside",
    ]);
  });

  it("list() with no filters excludes closed and archived sessions by default", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "active task",
        status: "pending",
        session: "active-session",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "closed task",
        status: "done",
        session: "closed-session",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "archived task",
        status: "pending",
        session: "archived-session",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await prisma.session.update({
      where: {
        accountId_slug: {
          accountId: DEFAULT_ACCOUNT_ID,
          slug: "archived-session",
        },
      },
      data: { archivedAt: new Date() },
    });

    const result = await sessionService.list({}, SYSTEM_PRINCIPAL);
    const slugs = result.sessions.map((s) => s.slug);
    expect(slugs).toContain("active-session");
    expect(slugs).not.toContain("closed-session");
    expect(slugs).not.toContain("archived-session");
  });

  it("list({state:'archived'}) returns only archived sessions", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "active task",
        status: "pending",
        session: "active-session",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "archived task",
        status: "pending",
        session: "archived-session",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await prisma.session.update({
      where: {
        accountId_slug: {
          accountId: DEFAULT_ACCOUNT_ID,
          slug: "archived-session",
        },
      },
      data: { archivedAt: new Date() },
    });

    const result = await sessionService.list(
      { state: "archived" },
      SYSTEM_PRINCIPAL,
    );
    const slugs = result.sessions.map((s) => s.slug);
    expect(slugs).toEqual(["archived-session"]);
  });

  it("list({state:'closed'}) returns closed sessions even when archived", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "closed archived task",
        status: "done",
        session: "closed-archived-session",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await prisma.session.update({
      where: {
        accountId_slug: {
          accountId: DEFAULT_ACCOUNT_ID,
          slug: "closed-archived-session",
        },
      },
      data: { archivedAt: new Date() },
    });

    const result = await sessionService.list(
      { state: "closed" },
      SYSTEM_PRINCIPAL,
    );
    const slugs = result.sessions.map((s) => s.slug);
    expect(slugs).toEqual(["closed-archived-session"]);
  });

  it("list({sort:'waitingSince'}) places the oldest waiting session first, non-waiting after", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "older blocked task",
        status: "blocked",
        session: "wait-older",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    // Real wall-clock gap so `updatedAt` (and thus waitingSince) differs.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "newer blocked task",
        status: "blocked",
        session: "wait-newer",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "active task",
        status: "pending",
        session: "not-waiting-older",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "more recently active task",
        status: "pending",
        session: "not-waiting-newer",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const result = await sessionService.list(
      {
        state: "all",
        sort: "waitingSince",
      },
      SYSTEM_PRINCIPAL,
    );
    const slugs = result.sessions.map((s) => s.slug);
    const waitOlderIdx = slugs.indexOf("wait-older");
    const waitNewerIdx = slugs.indexOf("wait-newer");
    const notWaitingOlderIdx = slugs.indexOf("not-waiting-older");
    const notWaitingNewerIdx = slugs.indexOf("not-waiting-newer");
    expect(waitOlderIdx).toBeGreaterThanOrEqual(0);
    expect(waitOlderIdx).toBeLessThan(waitNewerIdx);
    expect(waitNewerIdx).toBeLessThan(notWaitingNewerIdx);
    expect(waitNewerIdx).toBeLessThan(notWaitingOlderIdx);
    // Non-waiting sessions are sorted by lastActivityAt descending (most
    // recently active first) among themselves.
    expect(notWaitingNewerIdx).toBeLessThan(notWaitingOlderIdx);
  });

  it("list({sort:'createdAt'}) orders sessions by Session.createdAt desc, independent of activity", async () => {
    for (const session of ["ca-oldest", "ca-newest", "ca-middle"]) {
      await taskService.create(
        TEST_PRINCIPAL,
        {
          title: session,
          status: "pending",
          session,
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // Activity order is oldest < newest < middle; pin createdAt to a
    // different order so the assertion can only pass via createdAt.
    const createdAt = {
      "ca-oldest": new Date("2026-01-01T00:00:00.000Z"),
      "ca-middle": new Date("2026-02-01T00:00:00.000Z"),
      "ca-newest": new Date("2026-03-01T00:00:00.000Z"),
    };
    for (const [slug, date] of Object.entries(createdAt)) {
      await prisma.session.updateMany({
        where: { slug },
        data: { createdAt: date },
      });
    }

    const result = await sessionService.list(
      {
        state: "all",
        sort: "createdAt",
      },
      SYSTEM_PRINCIPAL,
    );
    expect(result.sessions.map((s) => s.slug)).toEqual([
      "ca-newest",
      "ca-middle",
      "ca-oldest",
    ]);
  });

  it("list({repo}) only returns sessions whose rollup.repos includes any of the given repo(s)", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "in target repo",
        status: "pending",
        session: "repo-match",
        repo: "org/target-repo",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "in other repo",
        status: "pending",
        session: "repo-no-match",
        repo: "org/other-repo",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const result = await sessionService.list(
      {
        state: "all",
        repo: "org/target-repo",
      },
      SYSTEM_PRINCIPAL,
    );
    const slugs = result.sessions.map((s) => s.slug);
    expect(slugs).toContain("repo-match");
    expect(slugs).not.toContain("repo-no-match");
  });

  describe("list({agentId}) (any-of, server-side totals and paging)", () => {
    beforeEach(async () => {
      for (const [session, assignee] of [
        ["ag-a-1", "agent-a"],
        ["ag-a-2", "agent-a"],
        ["ag-b-1", "agent-b"],
        ["ag-c-1", "agent-c"],
      ] as const) {
        await taskService.create(
          TEST_PRINCIPAL,
          {
            title: `task in ${session}`,
            status: "pending",
            session,
            assignee,
          },
          { accountOverride: DEFAULT_ACCOUNT_ID },
        );
      }
    });

    it("a single id (string) matches only that agent's sessions", async () => {
      const result = await sessionService.list(
        { state: "all", agentId: "agent-a" },
        SYSTEM_PRINCIPAL,
      );
      expect(result.sessions.map((s) => s.slug).sort()).toEqual([
        "ag-a-1",
        "ag-a-2",
      ]);
      expect(result.total).toBe(2);
    });

    it("several ids match any-of and total counts the filtered set", async () => {
      const result = await sessionService.list(
        { state: "all", agentId: ["agent-a", "agent-b"] },
        SYSTEM_PRINCIPAL,
      );
      expect(result.sessions.map((s) => s.slug).sort()).toEqual([
        "ag-a-1",
        "ag-a-2",
        "ag-b-1",
      ]);
      expect(result.total).toBe(3);
    });

    it("pages the filtered set with a cursor and a stable total", async () => {
      const filters = {
        state: "all" as const,
        agentId: ["agent-a", "agent-b"],
        sort: "createdAt" as const,
        limit: 2,
      };
      const first = await sessionService.list(filters, SYSTEM_PRINCIPAL);
      expect(first.sessions).toHaveLength(2);
      expect(first.total).toBe(3);
      expect(first.nextCursor).toBeTruthy();
      const second = await sessionService.list(
        { ...filters, cursor: first.nextCursor ?? undefined },
        SYSTEM_PRINCIPAL,
      );
      expect(second.sessions).toHaveLength(1);
      expect(second.total).toBe(3);
      expect(second.nextCursor).toBeNull();
      const all = [...first.sessions, ...second.sessions].map((s) => s.slug);
      expect(new Set(all).size).toBe(3);
      expect(all).not.toContain("ag-c-1");
    });

    it("an id matching no session returns nothing", async () => {
      const result = await sessionService.list(
        { state: "all", agentId: ["nobody"] },
        SYSTEM_PRINCIPAL,
      );
      expect(result.sessions).toEqual([]);
      expect(result.total).toBe(0);
    });
  });

  it("list({org}) only returns sessions whose rollup.repos org-prefix matches the given org", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "in target org",
        status: "pending",
        session: "org-match",
        repo: "target-org/some-repo",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "in other org",
        status: "pending",
        session: "org-no-match",
        repo: "other-org/some-repo",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const result = await sessionService.list(
      {
        state: "all",
        org: "target-org",
      },
      SYSTEM_PRINCIPAL,
    );
    const slugs = result.sessions.map((s) => s.slug);
    expect(slugs).toContain("org-match");
    expect(slugs).not.toContain("org-no-match");
  });

  it("list({org: [...]}) matches sessions in any of the given orgs (OR semantics)", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "in org a",
        status: "pending",
        session: "org-a-match",
        repo: "org-a/repo-1",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "in org b",
        status: "pending",
        session: "org-b-match",
        repo: "org-b/repo-1",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "in org c",
        status: "pending",
        session: "org-c-no-match",
        repo: "org-c/repo-1",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const result = await sessionService.list(
      {
        state: "all",
        org: ["org-a", "org-b"],
      },
      SYSTEM_PRINCIPAL,
    );
    const slugs = result.sessions.map((s) => s.slug);
    expect(slugs).toContain("org-a-match");
    expect(slugs).toContain("org-b-match");
    expect(slugs).not.toContain("org-c-no-match");
  });

  it("list({org}) with no matching org returns no sessions for that filter", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "in some org",
        status: "pending",
        session: "some-org-session",
        repo: "some-org/some-repo",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const result = await sessionService.list(
      {
        state: "all",
        org: "nonexistent-org",
      },
      SYSTEM_PRINCIPAL,
    );
    const slugs = result.sessions.map((s) => s.slug);
    expect(slugs).not.toContain("some-org-session");
  });

  it("list({org, state}) combines the org filter with an existing state filter (AND)", async () => {
    // Both sessions are "waiting" (status: "blocked" per the sort test above)
    // so the state filter alone can't distinguish them — only the org filter
    // can, which is the point: this proves org narrows a same-state result
    // set rather than merely reflecting the state filter's own work.
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "waiting task in target org",
        status: "blocked",
        session: "org-and-state-match",
        repo: "target-org/repo-1",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "waiting task in other org",
        status: "blocked",
        session: "org-mismatch-state-match",
        repo: "other-org/repo-1",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const result = await sessionService.list(
      {
        state: "waiting",
        org: "target-org",
      },
      SYSTEM_PRINCIPAL,
    );
    const slugs = result.sessions.map((s) => s.slug);
    expect(slugs).toContain("org-and-state-match");
    expect(slugs).not.toContain("org-mismatch-state-match");
  });

  it("list({agentScope}) only returns sessions with a task assigned to the agent or in its repo scope", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "assigned to agent",
        status: "pending",
        session: "scoped-by-assignee",
        assignee: "agent-1",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "in scoped repo",
        status: "pending",
        session: "scoped-by-repo",
        repo: "org/scoped-repo",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "unrelated",
        status: "pending",
        session: "scoped-hidden",
        repo: "org/other-repo",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const result = await sessionService.list(
      {
        state: "all",
        agentScope: { agentId: "agent-1", repos: ["org/scoped-repo"] },
      },
      SYSTEM_PRINCIPAL,
    );
    const slugs = result.sessions.map((s) => s.slug);
    expect(slugs).toContain("scoped-by-assignee");
    expect(slugs).toContain("scoped-by-repo");
    expect(slugs).not.toContain("scoped-hidden");
  });

  it("get() returns null for a slug with no Session row", async () => {
    const result = await sessionService.get(
      "does-not-exist",
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(result).toBeNull();
  });

  it("get() returns null when agentScope has no qualifying task in an existing session", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "unrelated",
        status: "pending",
        session: "not-mine",
        repo: "org/other-repo",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const result = await sessionService.get(
      "not-mine",
      {
        agentId: "agent-1",
        repos: ["org/scoped-repo"],
      },
      DEFAULT_ACCOUNT_ID,
    );
    expect(result).toBeNull();
  });

  it("(SSP-6.7 regression) list()/get() without an account resolve default-account sessions exactly as before", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "default task",
        status: "pending",
        session: "legacy-session",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const listed = await sessionService.list({}, SYSTEM_PRINCIPAL);
    expect(listed.sessions.map((s) => [s.accountId, s.slug])).toEqual([
      [DEFAULT_ACCOUNT_ID, "legacy-session"],
    ]);
    expect(listed.sessions[0]?.counts).toEqual({
      total: 1,
      open: 1,
      closed: 0,
    });

    const got = await sessionService.get(
      "legacy-session",
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(got?.accountId).toBe(DEFAULT_ACCOUNT_ID);
    expect(
      await sessionService.get("legacy-session", undefined, "other"),
    ).toBeNull();
  });

  it("get() returns the flattened session+rollup shape for a visible session", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "a task",
        status: "pending",
        session: "flat-session",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );

    const result = await sessionService.get(
      "flat-session",
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(result).not.toBeNull();
    expect(result?.slug).toBe("flat-session");
    expect(result?.accountId).toBe(DEFAULT_ACCOUNT_ID);
    expect(result?.state).toBe("active");
    expect(result?.counts).toEqual({ total: 1, open: 1, closed: 0 });
    expect(result?.archived).toBe(false);
    expect(Array.isArray(result?.waitingTasks)).toBe(true);
  });

  it("get()/list() carry totalHours and distinctLayers matching the admin page semantics", async () => {
    const mk = (
      id: string,
      extra: { hours?: number; layer?: string; status?: "pending" | "done" },
    ) =>
      taskService.create(
        TEST_PRINCIPAL,
        {
          id,
          title: id,
          status: extra.status ?? "pending",
          session: "totals-session",
          hours: extra.hours,
          layer: extra.layer,
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
    await mk("tot-1", { hours: 1.5, layer: "api" });
    await mk("tot-2", { layer: "api" });
    await mk("tot-3", { hours: 2, layer: "ui", status: "done" });
    await mk("tot-4", {});

    const got = await sessionService.get(
      "totals-session",
      undefined,
      DEFAULT_ACCOUNT_ID,
    );
    expect(got?.totalHours).toBe(3.5);
    expect(got?.distinctLayers).toBe(2);
    const listed = await sessionService.list(
      { state: "all" },
      SYSTEM_PRINCIPAL,
    );
    const item = listed.sessions.find((s) => s.slug === "totals-session");
    expect(item?.totalHours).toBe(3.5);
    expect(item?.distinctLayers).toBe(2);
  });
});

// ─── update() (SESH-3.1) ────────────────────────────────────────────────────
//
// The smoke tests in routes/sessions.smoke.test.ts inject a hand-written
// SessionServiceLike double covering the route's admin-vs-agent-token
// authorization contract — they never execute SessionService.update()'s real
// Prisma-backed write. Per data_layer_own_database, the archive/unarchive/
// rename semantics belong here, against a real Postgres DB.

describeOrSkip("SessionService.update() (integration)", () => {
  let prisma: PrismaClient;
  let taskService: TaskService;
  let sessionService: SessionService;

  beforeEach(async () => {
    prisma = makePrisma();
    taskService = new TaskService(prisma);
    sessionService = new SessionService(prisma);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("update() omitting every field leaves title and archive fields untouched", async () => {
    await taskService.create(
      TEST_PRINCIPAL,
      {
        title: "a task",
        status: "pending",
        session: "untouched-fields",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await prisma.session.update({
      where: {
        accountId_slug: {
          accountId: DEFAULT_ACCOUNT_ID,
          slug: "untouched-fields",
        },
      },
      data: { title: "Keep Me" },
    });

    const result = await sessionService.update(
      "untouched-fields",
      {},
      "dan",
      DEFAULT_ACCOUNT_ID,
    );

    expect(result.title).toBe("Keep Me");
    expect(result.archived).toBe(false);
  });

  it("update() on a nonexistent slug rejects with NotFoundError", async () => {
    await expect(
      sessionService.update(
        "does-not-exist",
        { homeRepo: "org/x" },
        "dan",
        DEFAULT_ACCOUNT_ID,
      ),
    ).rejects.toThrow();
  });
});

// ─── Cross-session dependencies (RCD-1.1) ───────────────────────────────────

describeOrSkip(
  "SessionService cross-session dependency resolution (integration)",
  () => {
    let prisma: PrismaClient;
    let taskService: TaskService;
    let sessionService: SessionService;

    beforeEach(async () => {
      prisma = makePrisma();
      taskService = new TaskService(prisma);
      sessionService = new SessionService(prisma);
      await prisma.taskEvent.deleteMany();
      await prisma.task.deleteMany();
      await prisma.session.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    /** Wrap prisma so task.findMany calls are counted (no global mocks). */
    function countingService(): {
      service: SessionService;
      calls: () => number;
    } {
      let count = 0;
      const taskProxy = new Proxy(prisma.task, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (prop !== "findMany") {
            return typeof value === "function" ? value.bind(target) : value;
          }
          return (...args: unknown[]) => {
            count++;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      const proxied = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === "task") return taskProxy;
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as PrismaClient;
      return { service: new SessionService(proxied), calls: () => count };
    }

    async function seed(depStatus: "done" | "pending"): Promise<void> {
      await taskService.create(
        TEST_PRINCIPAL,
        {
          id: "rcd-dep",
          title: "dep in session A",
          status: depStatus,
          session: "rcd-a",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      await taskService.create(
        TEST_PRINCIPAL,
        {
          id: "rcd-gated",
          title: "hitl task in session B",
          status: "pending",
          hitl: true,
          dependencies: ["rcd-dep"],
          session: "rcd-b",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
    }

    it("get() reports a hitl task waiting when its cross-session dependency is closed", async () => {
      await seed("done");
      const result = await sessionService.get(
        "rcd-b",
        undefined,
        DEFAULT_ACCOUNT_ID,
      );
      expect(result?.state).toBe("waiting");
      expect(result?.waitingTasks).toEqual([
        { id: "rcd-gated", kind: "hitl", title: "hitl task in session B" },
      ]);
      // External dep is never counted.
      expect(result?.counts).toEqual({ total: 1, open: 1, closed: 0 });
    });

    it("list() reports a hitl task waiting when its cross-session dependency is closed", async () => {
      await seed("done");
      const result = await sessionService.list(
        { state: "all" },
        SYSTEM_PRINCIPAL,
      );
      const b = result.sessions.find((s) => s.slug === "rcd-b");
      expect(b?.state).toBe("waiting");
      expect(b?.waitingTasks).toEqual([
        { id: "rcd-gated", kind: "hitl", title: "hitl task in session B" },
      ]);
      expect(b?.counts).toEqual({ total: 1, open: 1, closed: 0 });
    });

    it("an open cross-session dependency suppresses waiting in get() and list()", async () => {
      await seed("pending");
      const got = await sessionService.get(
        "rcd-b",
        undefined,
        DEFAULT_ACCOUNT_ID,
      );
      expect(got?.waitingTasks).toEqual([]);
      expect(got?.state).toBe("active");

      const listed = await sessionService.list(
        { state: "all" },
        SYSTEM_PRINCIPAL,
      );
      const b = listed.sessions.find((s) => s.slug === "rcd-b");
      expect(b?.waitingTasks).toEqual([]);
      expect(b?.state).toBe("active");
    });

    it("a dependency id that does not exist stays unmet", async () => {
      await taskService.create(
        TEST_PRINCIPAL,
        {
          id: "rcd-orphan",
          title: "gated on a missing task",
          status: "pending",
          hitl: true,
          dependencies: ["no-such-task"],
          session: "rcd-b",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      const got = await sessionService.get(
        "rcd-b",
        undefined,
        DEFAULT_ACCOUNT_ID,
      );
      expect(got?.waitingTasks).toEqual([]);
    });

    it("does not resolve a dependency from another account", async () => {
      await taskService.create(
        TEST_PRINCIPAL,
        {
          id: "rcd-other-acct-dep",
          title: "closed dep in account B",
          status: "done",
          session: "rcd-a",
        },
        { accountOverride: "acct-b" },
      );
      await taskService.create(
        TEST_PRINCIPAL,
        {
          id: "rcd-acct-a-gated",
          title: "hitl task in account A",
          status: "pending",
          hitl: true,
          dependencies: ["rcd-other-acct-dep"],
          session: "rcd-b",
        },
        { accountOverride: "acct-a" },
      );

      const got = await sessionService.get("rcd-b", undefined, "acct-a");
      expect(got?.waitingTasks).toEqual([]);

      const listed = await sessionService.list(
        { state: "all" },
        SYSTEM_PRINCIPAL,
      );
      const a = listed.sessions.find(
        (s) => s.accountId === "acct-a" && s.slug === "rcd-b",
      );
      expect(a?.waitingTasks).toEqual([]);
    });

    it("list() fetches out-of-session dependencies with one batched query", async () => {
      // The dep belongs to no session, so it is not among the loaded tasks.
      await taskService.create(
        TEST_PRINCIPAL,
        {
          id: "rcd-loose-dep",
          title: "dep with no session",
          status: "done",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      for (const [id, session] of [
        ["rcd-gated-1", "rcd-b"],
        ["rcd-gated-2", "rcd-c"],
      ] as const) {
        await taskService.create(
          TEST_PRINCIPAL,
          {
            id,
            title: `hitl task in ${session}`,
            status: "pending",
            hitl: true,
            dependencies: ["rcd-loose-dep"],
            session,
          },
          { accountOverride: DEFAULT_ACCOUNT_ID },
        );
      }
      const { service, calls } = countingService();
      const result = await service.list({ state: "all" }, SYSTEM_PRINCIPAL);
      // One findMany for session tasks + one for all external dependencies.
      expect(calls()).toBe(2);
      for (const slug of ["rcd-b", "rcd-c"]) {
        expect(result.sessions.find((x) => x.slug === slug)?.state).toBe(
          "waiting",
        );
      }
    });

    it("skips the external query when there are no cross-session dependencies", async () => {
      await taskService.create(
        TEST_PRINCIPAL,
        {
          id: "rcd-solo",
          title: "no deps",
          status: "pending",
          session: "rcd-a",
        },
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
      const { service, calls } = countingService();
      await service.list({ state: "all" }, SYSTEM_PRINCIPAL);
      expect(calls()).toBe(1);
    });
  },
);

// ─── Derived document fields (prState / planned) ───────────────────────────────

describeOrSkip(
  "SessionService documents carry derived fields (integration)",
  () => {
    let prisma: PrismaClient;
    let sessionService: SessionService;

    beforeEach(async () => {
      prisma = makePrisma();
      sessionService = new SessionService(prisma);
      await prisma.task.deleteMany();
      await prisma.pullRequestEvent.deleteMany();
      await prisma.pullRequest.deleteMany();
      await prisma.planDocument.deleteMany();
      await prisma.session.deleteMany();
    });

    afterEach(async () => {
      await prisma.$disconnect();
    });

    async function seed() {
      await prisma.session.create({
        data: { slug: "derived", accountId: DEFAULT_ACCOUNT_ID },
      });
      const merged = await prisma.planDocument.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          session: "derived",
          kind: "spec",
          number: 1,
          repo: "org/home",
          path: "planning/derived/SPEC-0001.md",
          prUrl: "https://github.com/org/home/pull/7",
        },
      });
      await prisma.planDocument.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          session: "derived",
          kind: "spec",
          number: 2,
          repo: "org/home",
          path: "planning/derived/SPEC-0002.md",
        },
      });
      await prisma.pullRequest.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          repo: "org/home",
          prNumber: 7,
          state: "merged",
        },
      });
      await prisma.task.create({
        data: {
          id: "derived-t1",
          accountId: DEFAULT_ACCOUNT_ID,
          title: "t",
          status: "pending",
          session: "derived",
          specDocumentId: merged.id,
        },
      });
    }

    it("list() derives prState and planned for each embedded document", async () => {
      await seed();
      const { sessions } = await sessionService.list(
        { state: "all" },
        SYSTEM_PRINCIPAL,
      );
      const docs = sessions.find((s) => s.slug === "derived")?.documents ?? [];
      expect(docs.map((d) => [d.number, d.prState, d.planned])).toEqual([
        [1, "merged", true],
        [2, null, false],
      ]);
    });

    it("get() derives prState and planned for each embedded document", async () => {
      await seed();
      const session = await sessionService.get(
        "derived",
        undefined,
        DEFAULT_ACCOUNT_ID,
      );
      expect(
        session?.documents.map((d) => [d.number, d.prState, d.planned]),
      ).toEqual([
        [1, "merged", true],
        [2, null, false],
      ]);
    });
  },
);
