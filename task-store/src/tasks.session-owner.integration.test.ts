/**
 * task-store/src/tasks.session-owner.integration.test.ts
 *
 * ACM-8.6 (real Postgres): Session is the only owner. Task and document
 * owner filters and response owner fields read the owner of the row's
 * session in the same account; a row with no session has a null owner;
 * page lookups are batched; changing the session owner changes what its
 * tasks show; owner fields on writes are accepted and never stored.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DocumentService } from "./document-service.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;
const ADMIN = { repos: null, accountId: null };

describeOrSkip("session-derived task owners (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;
  let sessionQueries: number;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    sessionQueries = 0;
    // Counts Session reads so the batching test can assert on them.
    const counted = new Proxy(prisma, {
      get(target, key, receiver) {
        if (key === "session") {
          return new Proxy(target.session, {
            get(s, m) {
              if (m === "findMany") {
                return (...args: unknown[]) => {
                  sessionQueries++;
                  return (s.findMany as (...a: unknown[]) => unknown)(...args);
                };
              }
              return Reflect.get(s, m);
            },
          });
        }
        return Reflect.get(target, key, receiver);
      },
    });
    service = new TaskService(counted);
    await prisma.planDocument.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
  });

  afterEach(async () => {
    await prisma.planDocument.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
    await prisma.$disconnect();
  });

  const mk = (id: string, session: string | null, accountId = "default") =>
    prisma.task.create({
      data: {
        id,
        title: id,
        status: "pending",
        repo: null,
        session,
        accountId,
      },
    });

  async function seed() {
    await prisma.session.createMany({
      data: [
        {
          slug: "shared",
          accountId: "acct-a",
          owner: "a@example.com",
          ownerId: "mem_a",
          ownerType: "user",
        },
        {
          slug: "shared",
          accountId: "acct-b",
          owner: "b@example.com",
          ownerId: "agt_b",
          ownerType: "agent",
        },
        { slug: "unowned", accountId: "acct-a" },
      ],
    });
    await mk("t-a", "shared", "acct-a");
    await mk("t-b", "shared", "acct-b");
    await mk("t-un", "unowned", "acct-a");
    await mk("t-none", null, "acct-a");
    await mk("t-ghost", "no-such-session", "acct-a");
  }

  const ids = (r: { tasks: { id: string }[] }) =>
    r.tasks.map((t) => t.id).sort();

  it("owner and ownerId filters match the session owner within the task's account", async () => {
    await seed();
    expect(ids(await service.list({ owner: "a@example.com" }))).toEqual([
      "t-a",
    ]);
    expect(ids(await service.list({ owner: "b@example.com" }))).toEqual([
      "t-b",
    ]);
    expect(ids(await service.list({ ownerId: "mem_a" }))).toEqual(["t-a"]);
    expect(ids(await service.list({ ownerId: "agt_b" }))).toEqual(["t-b"]);
    expect((await service.list({ owner: "nobody@example.com" })).total).toBe(0);
    // Account-scoped callers never match the other account's same-slug session.
    expect(
      (await service.list({ owner: "b@example.com", accountId: "acct-a" }))
        .total,
    ).toBe(0);
  });

  it("an owner filter does not match a stale owner stored on the task row", async () => {
    await seed();
    await prisma.task.update({
      where: { id: "t-none" },
      data: { owner: "a@example.com", ownerId: "mem_a" },
    });
    expect(ids(await service.list({ owner: "a@example.com" }))).toEqual([
      "t-a",
    ]);
    expect(ids(await service.list({ ownerId: "mem_a" }))).toEqual(["t-a"]);
  });

  it("responses carry the session owner; sessionless and unowned rows are null", async () => {
    await seed();
    const byId = new Map(
      (await service.list({ accountId: "acct-a" })).tasks.map((t) => [t.id, t]),
    );
    expect(byId.get("t-a")).toMatchObject({
      owner: "a@example.com",
      ownerId: "mem_a",
      ownerType: "user",
    });
    for (const id of ["t-un", "t-none", "t-ghost"]) {
      expect(byId.get(id)).toMatchObject({
        owner: null,
        ownerId: null,
        ownerType: null,
      });
    }
    const other = await service.get("t-b", "acct-b");
    expect(other).toMatchObject({ owner: "b@example.com", ownerType: "agent" });
    expect(await service.get("t-b", "acct-a")).toBeNull();
  });

  it("a list page resolves session owners in one query, not one per row", async () => {
    await prisma.session.createMany({
      data: Array.from({ length: 12 }, (_, i) => ({
        slug: `s${i}`,
        owner: `o${i}@example.com`,
      })),
    });
    for (let i = 0; i < 12; i++) await mk(`bt-${i}`, `s${i}`);
    sessionQueries = 0;
    const page = await service.list({});
    expect(page.tasks).toHaveLength(12);
    expect(page.tasks.every((t) => t.owner !== null)).toBe(true);
    expect(sessionQueries).toBe(1);
    sessionQueries = 0;
    await service.listReady(undefined, undefined, {});
    expect(sessionQueries).toBe(1);
    sessionQueries = 0;
    await service.list({ owner: "o3@example.com" });
    expect(sessionQueries).toBeLessThanOrEqual(2);
  });

  it("changing a session owner changes what its tasks show and filter on", async () => {
    await seed();
    await prisma.session.update({
      where: { accountId_slug: { accountId: "acct-a", slug: "shared" } },
      data: { owner: "new@example.com", ownerId: "mem_new" },
    });
    expect(ids(await service.list({ owner: "a@example.com" }))).toEqual([]);
    expect(ids(await service.list({ owner: "new@example.com" }))).toEqual([
      "t-a",
    ]);
    expect((await service.get("t-a"))?.owner).toBe("new@example.com");
  });

  it("listReady and listBlocked filter and fill owners via the session", async () => {
    await seed();
    const ready = await service.listReady(undefined, undefined, {
      owner: "a@example.com",
    });
    expect(ready.map((t) => t.id)).toEqual(["t-a"]);
    expect(ready[0]?.ownerId).toBe("mem_a");
    await prisma.task.update({
      where: { id: "t-b" },
      data: { status: "blocked" },
    });
    const blocked = await service.listBlocked(undefined, undefined, undefined, {
      ownerId: "agt_b",
    });
    expect(blocked.map((t) => t.id)).toEqual(["t-b"]);
  });

  it("create and update ignore owner fields and respond with the session owner", async () => {
    await prisma.session.create({
      data: { slug: "w", owner: "w@example.com", ownerId: "mem_w" },
    });
    const created = await service.create({
      id: "w-1",
      title: "w",
      status: "pending",
      repo: null,
      session: "w",
      owner: "old-plugin@example.com",
      ownerId: "ignored",
      ownerType: "agent",
    });
    expect(created).toMatchObject({ owner: "w@example.com", ownerId: "mem_w" });
    const updated = await service.update("w-1", {
      owner: "x@example.com",
      ownerId: "ignored",
    });
    expect(updated.owner).toBe("w@example.com");
    const row = await prisma.task.findUniqueOrThrow({ where: { id: "w-1" } });
    expect([row.owner, row.ownerId, row.ownerType]).toEqual([null, null, null]);
    await service.bulk([
      {
        id: "w-2",
        title: "w2",
        status: "pending",
        repo: null,
        session: "w",
        owner: "bulk@example.com",
      },
    ]);
    const bulkRow = await prisma.task.findUniqueOrThrow({
      where: { id: "w-2" },
    });
    expect(bulkRow.owner).toBeNull();
  });

  it("document responses carry the session principal, never one stored on the row", async () => {
    const docs = new DocumentService(prisma);
    const base = {
      kind: "plan" as const,
      repo: "a/b",
      path: "planning/p/PLAN.md",
    };
    const first = await docs.register(
      {
        ...base,
        session: "p",
        owner: "p@example.com",
        ownerId: "mem_p",
        ownerType: "user",
      },
      "default",
      ADMIN,
    );
    expect(first).toMatchObject({ ownerId: "mem_p", ownerType: "user" });
    const row = await prisma.planDocument.findUniqueOrThrow({
      where: { id: first.id },
    });
    expect([row.ownerId, row.ownerType]).toEqual([null, null]);
    // A later owner never replaces the session's, and the response follows it.
    const again = await docs.register(
      { ...base, session: "p", owner: "z@example.com", ownerId: "mem_z" },
      "default",
      ADMIN,
    );
    expect(again.ownerId).toBe("mem_p");
    const { documents } = await docs.list({}, ADMIN);
    expect(documents[0]?.ownerId).toBe("mem_p");
    // A document in a same-slug session of another account is not affected.
    const other = await docs.register(
      { ...base, session: "p" },
      "acct-other",
      ADMIN,
    );
    expect(other.ownerId).toBeNull();
    const patched = await docs.patch(
      first.id,
      { ownerId: "zzz", prUrl: null } as never,
      ADMIN,
    );
    expect(patched.ownerId).toBe("mem_p");
  });
});
