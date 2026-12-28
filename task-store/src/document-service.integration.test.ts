/**
 * task-store/src/document-service.integration.test.ts
 *
 * Integration tests for DocumentService (PLU-2.2) against a real Postgres DB:
 * register idempotency, the planned filter, session ensure, the owner-first
 * rule, and repo-scope enforcement.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { DocumentService } from "./document-service.ts";
import { ForbiddenError, NotFoundError } from "./errors.ts";
import type { PrincipalLookup } from "./owner-sync.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ACCOUNT = "default";
const ADMIN = { agentId: null, repos: null, accountId: null };

/** Resolves any @x.com / @example.com email to a user principal (mem_<local>). */
const lookup: PrincipalLookup = async (email) =>
  email.endsWith("@x.com") || email.endsWith("@example.com")
    ? { id: `mem_${email.split("@")[0]}`, type: "user" }
    : null;

function spec(n: number, extra: Record<string, unknown> = {}) {
  return {
    session: "x",
    kind: "spec" as const,
    number: n,
    repo: "org/home",
    path: `planning/x/SPEC-000${n}.md`,
    ...extra,
  };
}

describeOrSkip("DocumentService (integration)", () => {
  let prisma: PrismaClient;
  let service: DocumentService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new DocumentService(prisma, lookup);
    // TaskEvent's FK is ON DELETE RESTRICT: sibling suites on the shared
    // TEST_DB (plan writes) leave events behind.
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.planDocument.deleteMany();
    await prisma.session.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("registering the same session/kind/number twice yields one row with the later prUrl", async () => {
    const first = await service.register(
      spec(1, { prUrl: "https://github.com/org/home/pull/1" }),
      ACCOUNT,
      ADMIN,
    );
    const second = await service.register(
      spec(1, {
        prUrl: "https://github.com/org/home/pull/2",
        repos: ["org/a"],
      }),
      ACCOUNT,
      ADMIN,
    );
    expect(second.id).toBe(first.id);
    expect(await prisma.planDocument.count()).toBe(1);
    expect(second.prUrl).toBe("https://github.com/org/home/pull/2");
    expect(second.repos).toEqual(["org/a"]);
  });

  it("re-registering without optional fields does not wipe them", async () => {
    await service.register(
      spec(1, { prUrl: "u", repos: ["org/a"], originTaskId: "INI-9" }),
      ACCOUNT,
      ADMIN,
    );
    const again = await service.register(spec(1), ACCOUNT, ADMIN);
    expect(again.prUrl).toBe("u");
    expect(again.repos).toEqual(["org/a"]);
    expect(again.originTaskId).toBe("INI-9");
  });

  it("plans are always number 1", async () => {
    const plan = await service.register(
      {
        session: "x",
        kind: "plan",
        repo: "org/home",
        path: "planning/x/PLAN.md",
      },
      ACCOUNT,
      ADMIN,
    );
    expect(plan.number).toBe(1);
  });

  it("creates the session row when absent, resolving the owner email to ownerId and setting homeRepo", async () => {
    expect(await prisma.session.count()).toBe(0);
    await service.register(spec(1, { owner: "first@x.com" }), ACCOUNT, ADMIN);
    const session = await prisma.session.findUnique({
      where: { accountId_slug: { accountId: ACCOUNT, slug: "x" } },
    });
    expect(session?.ownerId).toBe("mem_first");
    expect(session?.ownerType).toBe("user");
    expect(session).not.toHaveProperty("owner");
    expect(session?.homeRepo).toBe("org/home");
  });

  it("a later document with a different owner does not change the session ownerId or homeRepo", async () => {
    await service.register(spec(1, { owner: "first@x.com" }), ACCOUNT, ADMIN);
    await service.register(
      spec(2, { owner: "second@x.com", repo: "org/other" }),
      ACCOUNT,
      ADMIN,
    );
    const session = await prisma.session.findFirst({ where: { slug: "x" } });
    expect(session?.ownerId).toBe("mem_first");
    expect(session?.homeRepo).toBe("org/home");
  });

  it("owner is taken from the first document that has one", async () => {
    await service.register(spec(1), ACCOUNT, ADMIN);
    await service.register(spec(2, { owner: "late@x.com" }), ACCOUNT, ADMIN);
    const session = await prisma.session.findFirst({ where: { slug: "x" } });
    expect(session?.ownerId).toBe("mem_late");
  });

  it("rejects a home repo outside the caller's repo scope and writes nothing", async () => {
    await expect(
      service.register(spec(1), ACCOUNT, {
        agentId: "test-agent",
        repos: ["org/else"],
        accountId: ACCOUNT,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(await prisma.planDocument.count()).toBe(0);
    expect(await prisma.session.count()).toBe(0);
  });

  it("rejects re-registering a key owned by a repo outside the caller's scope and leaves it unchanged", async () => {
    const owned = await service.register(
      spec(1, { repo: "org/b", prUrl: "https://github.com/org/b/pull/1" }),
      ACCOUNT,
      ADMIN,
    );
    const sessionBefore = await prisma.session.findFirst({
      where: { slug: "x" },
    });
    const scopeA = {
      agentId: "test-agent",
      repos: ["org/a"],
      accountId: ACCOUNT,
    };

    await expect(
      service.register(
        spec(1, {
          repo: "org/a",
          path: "planning/x/HIJACK.md",
          prUrl: "https://github.com/org/a/pull/9",
          owner: "evil@x.com",
        }),
        ACCOUNT,
        scopeA,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const after = await prisma.planDocument.findUnique({
      where: { id: owned.id },
    });
    // ownerId/ownerType are not columns: the register result adds them from the session.
    const {
      ownerId: _id,
      ownerType: _type,
      ...ownedRow
    } = owned as typeof owned & {
      ownerId: unknown;
      ownerType: unknown;
    };
    expect(after).toEqual(ownedRow);
    expect(await prisma.planDocument.count()).toBe(1);
    expect(await prisma.session.findFirst({ where: { slug: "x" } })).toEqual(
      sessionBefore,
    );

    // A key the scoped token does own still upserts in place.
    const mine = await service.register(
      spec(2, { repo: "org/a", prUrl: "first" }),
      ACCOUNT,
      scopeA,
    );
    const again = await service.register(
      spec(2, { repo: "org/a", prUrl: "second" }),
      ACCOUNT,
      scopeA,
    );
    expect(again.id).toBe(mine.id);
    expect(again.prUrl).toBe("second");
    expect(await prisma.planDocument.count()).toBe(2);
  });

  it("planned filter derives from tasks", async () => {
    const unplanned = await service.register(spec(1), ACCOUNT, ADMIN);
    const planned = await service.register(spec(2), ACCOUNT, ADMIN);
    const closed = await service.register(
      spec(3, { prUrl: "https://github.com/org/home/pull/30" }),
      ACCOUNT,
      ADMIN,
    );
    await service.register(
      { session: "x", kind: "plan", repo: "org/home", path: "p" },
      ACCOUNT,
      ADMIN,
    );
    await prisma.pullRequest.create({
      data: {
        accountId: ACCOUNT,
        repo: "org/home",
        prNumber: 30,
        state: "closed",
      },
    });
    await prisma.task.create({
      data: {
        id: "t-planned",
        accountId: ACCOUNT,
        title: "t",
        status: "pending",
        session: "x",
        specDocumentId: planned.id,
      },
    });

    const un = await service.list(
      { session: "x", kind: "spec", planned: false },
      ADMIN,
    );
    expect(un.documents.map((d) => d.id)).toEqual([unplanned.id]);
    expect(un.total).toBe(1);
    const done = await service.list({ planned: true }, ADMIN);
    expect(done.documents.map((d) => d.number)).toEqual([2]);
    expect(closed.id).toBeDefined();
  });

  it("planned=true includes a planned spec even when its PR is closed", async () => {
    const d = await service.register(
      spec(1, { prUrl: "https://github.com/org/home/pull/31" }),
      ACCOUNT,
      ADMIN,
    );
    await prisma.pullRequest.create({
      data: {
        accountId: ACCOUNT,
        repo: "org/home",
        prNumber: 31,
        state: "closed",
      },
    });
    await prisma.task.create({
      data: {
        id: "t-c",
        accountId: ACCOUNT,
        title: "t",
        status: "pending",
        session: "x",
        specDocumentId: d.id,
      },
    });
    const done = await service.list({ planned: true }, ADMIN);
    expect(done.documents.map((x) => x.id)).toEqual([d.id]);
    expect((await service.list({ planned: false }, ADMIN)).total).toBe(0);
  });

  it("derives prState from the joined PullRequest row", async () => {
    const urls: Record<number, string | null> = {
      1: "https://github.com/org/home/pull/41", // open
      2: "https://github.com/org/home/pull/42", // merged
      3: "https://github.com/org/home/pull/43", // closed
      4: "https://github.com/org/home/pull/44", // no PR row
      5: null, // no prUrl
      6: "https://gitlab.com/org/home/pull/45", // non-GitHub
      7: "https://github.com/org/home/pull/46", // PR row in another account
    };
    for (const [n, prUrl] of Object.entries(urls)) {
      await service.register(spec(Number(n), { prUrl }), ACCOUNT, ADMIN);
    }
    for (const [n, state] of [
      [41, "open"],
      [42, "merged"],
      [43, "closed"],
    ] as const) {
      await prisma.pullRequest.create({
        data: { accountId: ACCOUNT, repo: "org/home", prNumber: n, state },
      });
    }
    await prisma.pullRequest.create({
      data: {
        accountId: "other",
        repo: "org/home",
        prNumber: 46,
        state: "merged",
      },
    });

    const { documents } = await service.list({ session: "x" }, ADMIN);
    expect(documents.map((d) => [d.number, d.prState])).toEqual([
      [1, "open"],
      [2, "merged"],
      [3, "closed"],
      [4, null],
      [5, null],
      [6, null],
      [7, null],
    ]);
  });

  it("planned is true/false for specs and null for plans", async () => {
    const withTask = await service.register(spec(1), ACCOUNT, ADMIN);
    await service.register(spec(2), ACCOUNT, ADMIN);
    await service.register(
      { session: "x", kind: "plan", repo: "org/home", path: "p" },
      ACCOUNT,
      ADMIN,
    );
    await prisma.task.create({
      data: {
        id: "t-w",
        accountId: ACCOUNT,
        title: "t",
        status: "pending",
        session: "x",
        specDocumentId: withTask.id,
      },
    });
    const { documents } = await service.list({ session: "x" }, ADMIN);
    expect(documents.map((d) => [d.kind, d.number, d.planned])).toEqual([
      ["spec", 1, true],
      ["spec", 2, false],
      ["plan", 1, null],
    ]);
  });

  it("filters by session and account", async () => {
    await service.register(spec(1), ACCOUNT, ADMIN);
    await service.register(spec(2, { session: "y" }), "other", ADMIN);
    expect(
      (
        await service.list(
          {},
          { agentId: null, repos: null, accountId: "other" },
        )
      ).documents,
    ).toHaveLength(1);
    expect((await service.list({ session: "x" }, ADMIN)).total).toBe(1);
  });

  it("patch sets prUrl; out-of-scope is not found", async () => {
    const doc = await service.register(spec(1), ACCOUNT, ADMIN);
    const patched = await service.patch(doc.id, { prUrl: "u" }, ADMIN);
    expect(patched.prUrl).toBe("u");
    await expect(
      service.patch(
        doc.id,
        { prUrl: "v" },
        { agentId: "test-agent", repos: ["org/else"], accountId: null },
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(service.patch("nope", {}, ADMIN)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  // ─── originTaskId close-out ───────────────────────────────────────────────

  describe("spec originTaskId close-out", () => {
    const seedTask = (
      id: string,
      kind: "initiative" | "idea" | "prd" | "dev",
      status = "pending",
    ) =>
      prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          id,
          title: id,
          status: status as never,
          kind,
          repo: "org/home",
        },
      });

    it("closes an open initiative: specDocumentId, status done, source = spec path", async () => {
      await seedTask("INI-1", "initiative");
      const doc = await service.register(
        spec(1, { originTaskId: "INI-1" }),
        ACCOUNT,
        ADMIN,
      );
      const row = await prisma.task.findUnique({ where: { id: "INI-1" } });
      expect(row?.status).toBe("done");
      expect(row?.source).toBe("planning/x/SPEC-0001.md");
      expect(row?.specDocumentId).toBe(doc.id);
      expect(row?.completedAt).not.toBeNull();
    });

    it("an already-closed task is only linked", async () => {
      await seedTask("INI-1", "prd", "done");
      const doc = await service.register(
        spec(1, { originTaskId: "INI-1" }),
        ACCOUNT,
        ADMIN,
      );
      const row = await prisma.task.findUnique({ where: { id: "INI-1" } });
      expect(row?.status).toBe("done");
      expect(row?.source).toBeNull();
      expect(row?.specDocumentId).toBe(doc.id);
    });

    it("a dev task, a missing task and a plan document are left alone", async () => {
      await seedTask("DEV-1", "dev");
      await seedTask("INI-2", "initiative");
      await service.register(
        spec(1, { originTaskId: "DEV-1" }),
        ACCOUNT,
        ADMIN,
      );
      await service.register(
        spec(2, { originTaskId: "MISSING" }),
        ACCOUNT,
        ADMIN,
      );
      await service.register(
        {
          session: "x",
          kind: "plan",
          repo: "org/home",
          path: "planning/x/PLAN.md",
          originTaskId: "INI-2",
        },
        ACCOUNT,
        ADMIN,
      );
      const dev = await prisma.task.findUnique({ where: { id: "DEV-1" } });
      expect(dev?.status).toBe("pending");
      expect(dev?.specDocumentId).toBeNull();
      const ini = await prisma.task.findUnique({ where: { id: "INI-2" } });
      expect(ini?.status).toBe("pending");
    });

    it("re-registering the same spec is idempotent", async () => {
      await seedTask("INI-1", "idea");
      const a = await service.register(
        spec(1, { originTaskId: "INI-1" }),
        ACCOUNT,
        ADMIN,
      );
      const b = await service.register(
        spec(1, { originTaskId: "INI-1" }),
        ACCOUNT,
        ADMIN,
      );
      expect(b.id).toBe(a.id);
      expect(
        (await prisma.task.findUnique({ where: { id: "INI-1" } }))?.status,
      ).toBe("done");
    });
  });
});
