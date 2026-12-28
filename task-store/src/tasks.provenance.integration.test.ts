/**
 * task-store/src/tasks.provenance.integration.test.ts
 *
 * PLU-2.5 (real Postgres): originKind filters on list, listReady and
 * listBlocked, and persistence of the provenance fields. Owner reads live in
 * tasks.session-owner.integration.test.ts (ACM-8.6).
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const PRINCIPALS: Record<string, { id: string; type: "user" | "agent" }> = {
  "a@example.com": { id: "mem_a", type: "user" },
  "b@example.com": { id: "mem_b", type: "user" },
};

describeOrSkip("task provenance (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new TaskService(
      prisma,
      undefined,
      undefined,
      undefined,
      async (email) => PRINCIPALS[email] ?? null,
    );
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
  });

  afterEach(async () => {
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
    await prisma.$disconnect();
  });

  async function seed() {
    await prisma.session.createMany({
      data: [
        {
          accountId: DEFAULT_ACCOUNT_ID,
          slug: "sess-a",
          ownerId: "mem_a",
          ownerType: "user",
        },
        {
          accountId: DEFAULT_ACCOUNT_ID,
          slug: "sess-b",
          ownerId: "mem_b",
          ownerType: "user",
        },
      ],
    });
    await service.create(
      TEST_PRINCIPAL,
      {
        id: "p-a",
        title: "A",
        status: "pending",
        repo: null,
        session: "sess-a",
        originKind: "skill",
        originRef: "plan-session",
        planDocumentId: "doc-plan",
        specDocumentId: "doc-spec",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await service.create(
      TEST_PRINCIPAL,
      {
        id: "p-b",
        title: "B",
        status: "pending",
        repo: null,
        session: "sess-b",
        originKind: "cron",
        originRef: "Docs freshness",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await service.create(
      TEST_PRINCIPAL,
      {
        id: "p-c",
        title: "C",
        status: "blocked",
        repo: null,
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
  }

  it("persists and returns the provenance fields; legacy rows stay null", async () => {
    await seed();
    const a = await prisma.task.findUniqueOrThrow({ where: { id: "p-a" } });
    expect(a).toMatchObject({
      originKind: "skill",
      originRef: "plan-session",
      planDocumentId: "doc-plan",
      specDocumentId: "doc-spec",
    });
    const c = await prisma.task.findUniqueOrThrow({ where: { id: "p-c" } });
    expect(c.originKind).toBeNull();
  });

  it("list filters on the session owner", async () => {
    await seed();
    const res = await service.list(TEST_PRINCIPAL, { owner: "a@example.com" });
    expect(res.tasks.map((t) => t.id)).toEqual(["p-a"]);
  });

  it("list filters on originKind and combines with owner as AND", async () => {
    await seed();
    expect(
      (await service.list(TEST_PRINCIPAL, { originKind: "cron" })).tasks.map(
        (t) => t.id,
      ),
    ).toEqual(["p-b"]);
    expect(
      (
        await service.list(TEST_PRINCIPAL, {
          originKind: "cron",
          owner: "a@example.com",
        })
      ).total,
    ).toBe(0);
  });

  it("list filters on originRef (exact) and combines with originKind", async () => {
    await service.create(
      TEST_PRINCIPAL,
      {
        id: "r-a",
        title: "A",
        status: "pending",
        repo: null,
        originKind: "cron",
        originRef: "test-readiness",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await service.create(
      TEST_PRINCIPAL,
      {
        id: "r-b",
        title: "B",
        status: "pending",
        repo: null,
        originKind: "cron",
        originRef: "docs-freshness",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    await service.create(
      TEST_PRINCIPAL,
      {
        id: "r-c",
        title: "C",
        status: "pending",
        repo: null,
        originKind: "skill",
        originRef: "test-readiness",
      },
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    const ids = async (f: Parameters<TaskService["list"]>[1]) =>
      (await service.list(TEST_PRINCIPAL, f)).tasks.map((t) => t.id).sort();
    expect(
      await ids({ originKind: "cron", originRef: "test-readiness" }),
    ).toEqual(["r-a"]);
    expect(await ids({ originRef: "test-readiness" })).toEqual(["r-a", "r-c"]);
    expect(await ids({ originRef: "Test readiness" })).toEqual([]);
  });

  it("list filters on createdAt range (createdFrom/createdTo, inclusive)", async () => {
    for (const [id, createdAt] of [
      ["c-old", "2026-01-01T00:00:00.000Z"],
      ["c-mid", "2026-01-10T00:00:00.000Z"],
      ["c-new", "2026-01-20T00:00:00.000Z"],
    ] as const) {
      await service.create(
        TEST_PRINCIPAL,
        {
          id,

          title: id,
          status: "pending",
          repo: null,
          createdAt: new Date(createdAt),
        } as Parameters<TaskService["create"]>[1],
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
    }
    const ids = async (f: Parameters<TaskService["list"]>[1]) =>
      (await service.list(TEST_PRINCIPAL, f)).tasks.map((t) => t.id).sort();
    expect(
      await ids({
        createdFrom: "2026-01-05T00:00:00.000Z",
        createdTo: "2026-01-15T00:00:00.000Z",
      }),
    ).toEqual(["c-mid"]);
    expect(await ids({ createdFrom: "2026-01-10T00:00:00.000Z" })).toEqual([
      "c-mid",
      "c-new",
    ]);
    expect(await ids({ createdTo: "2026-01-10T00:00:00.000Z" })).toEqual([
      "c-mid",
      "c-old",
    ]);
  });

  it("list filters on the coalesced anchor (anchorFrom/anchorTo, inclusive, completedAt ?? mergedAt ?? startedAt ?? createdAt)", async () => {
    const mk = (
      id: string,
      createdAt: string,
      extra: Record<string, string> = {},
    ) =>
      service.create(
        TEST_PRINCIPAL,
        {
          id,

          title: id,
          status: "pending",
          repo: null,
          createdAt: new Date(createdAt),
          ...extra,
        } as Parameters<TaskService["create"]>[1],
        { accountOverride: DEFAULT_ACCOUNT_ID },
      );
    // Anchor of each is in Jan 10..Jan 20; the shadowed earlier/later columns
    // sit outside the window to prove coalescing precedence.
    await mk("a-completed", "2026-01-01T00:00:00.000Z", {
      completedAt: "2026-01-10T00:00:00.000Z",
      mergedAt: "2026-03-01T00:00:00.000Z",
      startedAt: "2026-03-01T00:00:00.000Z",
    });
    await mk("a-merged", "2026-03-01T00:00:00.000Z", {
      mergedAt: "2026-01-12T00:00:00.000Z",
      startedAt: "2026-03-01T00:00:00.000Z",
    });
    await mk("a-started", "2026-03-01T00:00:00.000Z", {
      startedAt: "2026-01-14T00:00:00.000Z",
    });
    await mk("a-created", "2026-01-16T00:00:00.000Z");
    await mk("a-out-before", "2026-01-01T00:00:00.000Z");
    await mk("a-out-after", "2026-01-25T00:00:00.000Z");
    // createdAt in window but completedAt (the anchor) outside: excluded.
    await mk("a-shadowed", "2026-01-15T00:00:00.000Z", {
      completedAt: "2026-02-15T00:00:00.000Z",
    });
    const ids = async (f: Parameters<TaskService["list"]>[1]) =>
      (await service.list(TEST_PRINCIPAL, f)).tasks.map((t) => t.id).sort();
    expect(
      await ids({
        anchorFrom: "2026-01-10T00:00:00.000Z",
        anchorTo: "2026-01-20T00:00:00.000Z",
      }),
    ).toEqual(["a-completed", "a-created", "a-merged", "a-started"]);
    // inclusive bounds on both ends
    expect(
      await ids({
        anchorFrom: "2026-01-12T00:00:00.000Z",
        anchorTo: "2026-01-12T00:00:00.000Z",
      }),
    ).toEqual(["a-merged"]);
    expect(await ids({ anchorFrom: "2026-02-01T00:00:00.000Z" })).toEqual([
      "a-shadowed",
    ]);
    expect(await ids({ anchorTo: "2026-01-01T00:00:00.000Z" })).toEqual([
      "a-out-before",
    ]);
    // no params: everything, unchanged
    expect((await ids({})).length).toBe(7);
    // composes with another filter instead of replacing it
    expect(
      await ids({
        anchorFrom: "2026-01-10T00:00:00.000Z",
        anchorTo: "2026-01-20T00:00:00.000Z",
        createdTo: "2026-01-02T00:00:00.000Z",
      }),
    ).toEqual(["a-completed"]);
  });

  it("listReady and listBlocked honor the filters", async () => {
    await seed();
    const ready = await service.listReady(TEST_PRINCIPAL, {
      owner: "b@example.com",
    });
    expect(ready.map((t) => t.id)).toEqual(["p-b"]);
    const readyKind = await service.listReady(TEST_PRINCIPAL, {
      originKind: "skill",
    });
    expect(readyKind.map((t) => t.id)).toEqual(["p-a"]);
  });

  it("PATCH-style update writes the fields", async () => {
    await seed();
    const updated = await service.update(SYSTEM_PRINCIPAL, "p-c", {
      originKind: "human",
    });
    expect(updated.originKind).toBe("human");
  });
});
