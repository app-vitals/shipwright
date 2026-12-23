/**
 * task-store/src/tasks.session-owner.integration.test.ts
 *
 * ACM-8.6 / ACM-5.2 (real Postgres): Session is the only owner. Task and
 * document owner filters and response ownerId/ownerType read the owner of
 * the row's session in the same account; a row with no session has a null
 * owner; page lookups are batched; changing the session owner changes what
 * its tasks show; owner fields on writes are accepted and never stored (the
 * columns are gone). An `owner` email filter resolves to a principal id.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { DocumentService } from "./document-service.ts";
import type { PrincipalLookup } from "./owner-sync.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import type { SessionOwner } from "./session-owner.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL, testPrincipal } from "./test-principal.ts";

/** Reads fill owner fields from the session; the declared row types lack them. */
const owned = <T>(row: T | null | undefined) =>
  row as (T & SessionOwner) | null | undefined;

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;
const ADMIN = { agentId: null, repos: null, accountId: null };

const PRINCIPALS: Record<string, { id: string; type: "user" | "agent" }> = {
  "a@example.com": { id: "mem_a", type: "user" },
  "b@example.com": { id: "agt_b", type: "agent" },
  "new@example.com": { id: "mem_new", type: "user" },
  "p@example.com": { id: "mem_p", type: "user" },
};
const lookup: PrincipalLookup = async (email) => PRINCIPALS[email] ?? null;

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
    service = new TaskService(counted, undefined, undefined, undefined, lookup);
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
          ownerId: "mem_a",
          ownerType: "user",
        },
        {
          slug: "shared",
          accountId: "acct-b",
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
    expect(
      ids(await service.list(TEST_PRINCIPAL, { owner: "a@example.com" })),
    ).toEqual(["t-a"]);
    expect(
      ids(await service.list(TEST_PRINCIPAL, { owner: "b@example.com" })),
    ).toEqual(["t-b"]);
    expect(
      ids(await service.list(TEST_PRINCIPAL, { ownerId: "mem_a" })),
    ).toEqual(["t-a"]);
    expect(
      ids(await service.list(TEST_PRINCIPAL, { ownerId: "agt_b" })),
    ).toEqual(["t-b"]);
    expect(
      (await service.list(TEST_PRINCIPAL, { owner: "nobody@example.com" }))
        .total,
    ).toBe(0);
    // Account-scoped callers never match the other account's same-slug session.
    expect(
      (
        await service.list(testPrincipal({ accountId: "acct-a" }), {
          owner: "b@example.com",
        })
      ).total,
    ).toBe(0);
  });

  it("reports ownerLookup ok / unavailable only when an owner filter is sent", async () => {
    await seed();
    expect(
      (await service.list(TEST_PRINCIPAL, { owner: "a@example.com" }))
        .ownerLookup,
    ).toBe("ok");
    const missing = await service.list(TEST_PRINCIPAL, {
      owner: "nobody@example.com",
    });
    expect(missing.ownerLookup).toBe("unavailable");
    expect(missing.total).toBe(0);
    const noLookup = new TaskService(prisma);
    expect(
      (await noLookup.list(TEST_PRINCIPAL, { owner: "a@example.com" }))
        .ownerLookup,
    ).toBe("unavailable");
    const plain = await service.list(TEST_PRINCIPAL, {});
    expect(plain).not.toHaveProperty("ownerLookup");
    expect(
      await service.list(TEST_PRINCIPAL, { ownerId: "mem_a" }),
    ).not.toHaveProperty("ownerLookup");
  });

  it("resolveOwner reports ownerLookup and an ownerId that filters listReady/listBlocked", async () => {
    await seed();
    const ok = await service.resolveOwner({ owner: "a@example.com" });
    expect(ok.ownerLookup).toBe("ok");
    expect(ok.filters).toEqual({ ownerId: "mem_a" });
    const ready = await service.listReady(TEST_PRINCIPAL, ok.filters);
    expect(ready.length).toBeGreaterThan(0);
    for (const t of ready) expect(owned(t)?.ownerId).toBe("mem_a");

    const missing = await service.resolveOwner({ owner: "nobody@example.com" });
    expect(missing.ownerLookup).toBe("unavailable");
    expect(await service.listReady(TEST_PRINCIPAL, missing.filters)).toEqual(
      [],
    );
    expect(
      await service.listBlocked(TEST_PRINCIPAL, undefined, missing.filters),
    ).toEqual([]);

    expect(
      (await new TaskService(prisma).resolveOwner({ owner: "a@example.com" }))
        .ownerLookup,
    ).toBe("unavailable");
    expect(await service.resolveOwner({})).not.toHaveProperty("ownerLookup");
  });

  it("responses carry the session owner; sessionless and unowned rows are null", async () => {
    await seed();
    const byId = new Map(
      (await service.list(testPrincipal({ accountId: "acct-a" }))).tasks.map(
        (t) => [t.id, t],
      ),
    );
    expect(byId.get("t-a")).toMatchObject({
      owner: null,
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
    const other = await service.get(
      { ...SYSTEM_PRINCIPAL, accountId: "acct-b" },
      "t-b",
    );
    expect(other).toMatchObject({ ownerId: "agt_b", ownerType: "agent" });
    await expect(
      service.get({ ...SYSTEM_PRINCIPAL, accountId: "acct-a" }, "t-b"),
    ).rejects.toThrow("task not found");
  });

  it("a list page resolves session owners in one query, not one per row", async () => {
    await prisma.session.createMany({
      data: Array.from({ length: 12 }, (_, i) => ({
        accountId: DEFAULT_ACCOUNT_ID,
        slug: `s${i}`,
        ownerId: `mem_o${i}`,
      })),
    });
    for (let i = 0; i < 12; i++) await mk(`bt-${i}`, `s${i}`);
    sessionQueries = 0;
    const page = await service.list(TEST_PRINCIPAL, {});
    expect(page.tasks).toHaveLength(12);
    expect(page.tasks.every((t) => owned(t)?.ownerId !== null)).toBe(true);
    expect(sessionQueries).toBe(1);
    sessionQueries = 0;
    await service.listReady(TEST_PRINCIPAL, {});
    expect(sessionQueries).toBe(1);
    sessionQueries = 0;
    await service.list(TEST_PRINCIPAL, { ownerId: "mem_o3" });
    expect(sessionQueries).toBeLessThanOrEqual(2);
  });

  it("changing a session owner changes what its tasks show and filter on", async () => {
    await seed();
    await prisma.session.update({
      where: { accountId_slug: { accountId: "acct-a", slug: "shared" } },
      data: { ownerId: "mem_new" },
    });
    expect(
      ids(await service.list(TEST_PRINCIPAL, { owner: "a@example.com" })),
    ).toEqual([]);
    expect(
      ids(await service.list(TEST_PRINCIPAL, { owner: "new@example.com" })),
    ).toEqual(["t-a"]);
    expect(owned(await service.get(SYSTEM_PRINCIPAL, "t-a"))?.ownerId).toBe(
      "mem_new",
    );
  });

  it("listReady and listBlocked filter and fill owners via the session", async () => {
    await seed();
    const ready = await service.listReady(TEST_PRINCIPAL, {
      owner: "a@example.com",
    });
    expect(ready.map((t) => t.id)).toEqual(["t-a"]);
    expect(owned(ready[0])?.ownerId).toBe("mem_a");
    await prisma.task.update({
      where: { id: "t-b" },
      data: { status: "blocked" },
    });
    const blocked = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      ownerId: "agt_b",
    });
    expect(blocked.map((t) => t.id)).toEqual(["t-b"]);
  });

  it("create and update ignore owner fields and respond with the session owner", async () => {
    await prisma.session.create({
      data: { accountId: DEFAULT_ACCOUNT_ID, slug: "w", ownerId: "mem_w" },
    });
    const created = await service.create(
      TEST_PRINCIPAL,
      {
        id: "w-1",

        title: "w",
        status: "pending",
        repo: null,
        session: "w",
        owner: "old-plugin@example.com",
        ownerId: "ignored",
        ownerType: "agent",
      } as never,
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(created).toMatchObject({ ownerId: "mem_w" });
    const updated = await service.update(SYSTEM_PRINCIPAL, "w-1", {
      owner: "x@example.com",
      ownerId: "ignored",
    } as never);
    expect(owned(updated)?.ownerId).toBe("mem_w");
    const row = await prisma.task.findUniqueOrThrow({ where: { id: "w-1" } });
    for (const dropped of ["owner", "ownerId", "ownerType"]) {
      expect(row).not.toHaveProperty(dropped);
    }
    await service.bulk(
      TEST_PRINCIPAL,
      [
        {
          id: "w-2",

          title: "w2",
          status: "pending",
          repo: null,
          session: "w",
          owner: "bulk@example.com",
        } as never,
      ],
      undefined,
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    const bulkRow = await prisma.task.findUniqueOrThrow({
      where: { id: "w-2" },
    });
    expect(bulkRow).not.toHaveProperty("owner");
  });

  it("document responses carry the session principal; the row stores none", async () => {
    const docs = new DocumentService(prisma, lookup);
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
    expect(row).not.toHaveProperty("ownerId");
    expect(row).not.toHaveProperty("ownerType");
    // A later owner never replaces the session's, and the response follows it.
    const again = await docs.register(
      { ...base, session: "p", owner: "z@example.com", ownerId: "mem_z" },
      "default",
      ADMIN,
    );
    expect(owned(again)?.ownerId).toBe("mem_p");
    const { documents } = await docs.list({}, ADMIN);
    expect(documents[0]?.ownerId).toBe("mem_p");
    // A document in a same-slug session of another account is not affected.
    const other = await docs.register(
      { ...base, session: "p" },
      "acct-other",
      ADMIN,
    );
    expect(owned(other)?.ownerId).toBeNull();
    const patched = await docs.patch(
      first.id,
      { ownerId: "zzz", prUrl: null } as never,
      ADMIN,
    );
    expect(owned(patched)?.ownerId).toBe("mem_p");
  });
});

describeOrSkip("session list ownerLookup (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
    await prisma.session.create({
      data: {
        slug: "mine",
        accountId: "default",
        ownerId: "mem_a",
        ownerType: "user",
      },
    });
  });

  afterEach(async () => {
    await prisma.session.deleteMany();
    await prisma.$disconnect();
  });

  it("reports ok / unavailable only when an owner filter is sent", async () => {
    const svc = new SessionService(prisma, undefined, undefined, lookup);
    const ok = await svc.list(
      { owner: "a@example.com", state: "all" },
      SYSTEM_PRINCIPAL,
    );
    expect(ok.ownerLookup).toBe("ok");
    expect(ok.sessions.map((s) => s.slug)).toEqual(["mine"]);

    const missing = await svc.list(
      {
        owner: "nobody@example.com",
        state: "all",
      },
      SYSTEM_PRINCIPAL,
    );
    expect(missing.ownerLookup).toBe("unavailable");
    expect(missing.sessions).toEqual([]);

    const noLookup = new SessionService(prisma);
    expect(
      (
        await noLookup.list(
          {
            owner: "a@example.com",
            state: "all",
          },
          SYSTEM_PRINCIPAL,
        )
      ).ownerLookup,
    ).toBe("unavailable");

    expect(
      await svc.list({ state: "all" }, SYSTEM_PRINCIPAL),
    ).not.toHaveProperty("ownerLookup");
  });
});
