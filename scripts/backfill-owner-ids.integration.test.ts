/**
 * Integration test for scripts/backfill-owner-ids.ts against a real Postgres
 * (Session seeded from the live-shaped fixtures; Task and PlanDocument are
 * never touched) with the
 * principal lookup served through the HTTP resolver over an injected fetch.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  createPrismaClient,
  type PrismaClient,
} from "../task-store/src/prisma-client.ts";
import {
  createHttpResolver,
  createPrismaBackfillStore,
  formatReport,
  formatVerifyReport,
  parseOverrides,
  runBackfill,
  runVerify,
} from "./backfill-owner-ids.ts";
import {
  KNOWN_PRINCIPALS,
  MEMBER_ID,
  NOREPLY_EMAIL,
  SESSION_ROWS,
} from "./fixtures/owner-backfill-fixtures.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

/** Fake admin API: GET /principals/by-email. */
const fakeFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const email = url.searchParams.get("email") ?? "";
  const p = KNOWN_PRINCIPALS[email];
  if (!p)
    return new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
    });
  return Response.json({ id: p.id, type: p.type, email });
}) as unknown as typeof fetch;

describeOrSkip("backfill-owner-ids (integration)", () => {
  let prisma: PrismaClient;
  const resolve = createHttpResolver({
    apiUrl: "http://admin.test/",
    apiKey: "k",
    fetch: fakeFetch,
  });

  async function seed(): Promise<void> {
    await prisma.session.deleteMany();
    for (const r of SESSION_ROWS) {
      await prisma.session.create({ data: { slug: r.id, owner: r.owner } });
    }
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await seed();
  });

  afterEach(async () => {
    await prisma.planDocument.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
    await prisma.$disconnect();
  });

  it("dry-run writes nothing and lists unmapped owners with row counts", async () => {
    const report = await runBackfill({
      store: createPrismaBackfillStore(prisma),
      resolve,
      dryRun: true,
    });
    expect(
      await prisma.session.count({ where: { ownerId: { not: null } } }),
    ).toBe(0);
    expect(report.unmapped).toEqual([
      { owner: NOREPLY_EMAIL, count: 2 },
      { owner: "ghost@elsewhere.test", count: 1 },
    ]);
    expect(formatReport(report)).toContain(`${NOREPLY_EMAIL}  (2 rows)`);
  });

  it("apply maps mixed-case emails, keeps email owner, leaves unmapped null, and is idempotent", async () => {
    const store = createPrismaBackfillStore(prisma);
    const first = await runBackfill({ store, resolve, dryRun: false });
    expect(first.updated).toBe(3);
    const mixed = await prisma.session.findFirstOrThrow({
      where: { slug: "sess-a" },
    });
    expect(mixed.ownerId).toBe(MEMBER_ID);
    expect(mixed.ownerType).toBe("user");
    expect(mixed.owner).toBe("Dev.User@Example.com");
    const noreply = await prisma.session.findFirstOrThrow({
      where: { slug: "sess-d" },
    });
    expect(noreply.ownerId).toBeNull();
    const second = await runBackfill({ store, resolve, dryRun: false });
    expect(second.updated).toBe(0);
  });

  it("does not overwrite an ownerId already set by a write path", async () => {
    await prisma.session.updateMany({
      where: { slug: "sess-a" },
      data: { ownerId: "preset", ownerType: "agent" },
    });
    await runBackfill({
      store: createPrismaBackfillStore(prisma),
      resolve,
      dryRun: false,
    });
    const s = await prisma.session.findFirstOrThrow({
      where: { slug: "sess-a" },
    });
    expect(s.ownerId).toBe("preset");
    expect(s.ownerType).toBe("agent");
  });

  it("applies overrides to the noreply email", async () => {
    const overrides = parseOverrides(
      JSON.stringify({ [NOREPLY_EMAIL]: { id: "hand-matched", type: "user" } }),
    );
    await runBackfill({
      store: createPrismaBackfillStore(prisma),
      resolve,
      overrides,
      dryRun: false,
    });
    const s = await prisma.session.findFirstOrThrow({
      where: { slug: "sess-d" },
    });
    expect(s.ownerId).toBe("hand-matched");
  });

  it("never reads or writes Task or PlanDocument", async () => {
    await prisma.task.create({
      data: {
        id: "t-x",
        title: "t",
        status: "pending",
        repo: "a/b",
        owner: "dev.user@example.com",
      },
    });
    await runBackfill({
      store: createPrismaBackfillStore(prisma),
      resolve,
      dryRun: false,
    });
    const t = await prisma.task.findUniqueOrThrow({ where: { id: "t-x" } });
    expect(t.ownerId).toBeNull();
    await prisma.task.deleteMany();
  });

  it("--verify writes nothing, lists the gaps and fails; passes once backfilled and accepted", async () => {
    const store = createPrismaBackfillStore(prisma);
    const snapshot = async () =>
      JSON.stringify(
        await prisma.session.findMany({ orderBy: { slug: "asc" } }),
      );
    const before = await snapshot();
    const r1 = await runVerify({ store, resolve });
    expect(await snapshot()).toBe(before);
    expect(r1.ok).toBe(false);
    expect(r1.missingId.map((m) => m.owner).sort()).toEqual(
      [
        NOREPLY_EMAIL,
        "Dev.User@Example.com",
        "dev.user@example.com",
        "ghost@elsewhere.test",
        "second@example.com",
      ].sort(),
    );

    const overrides = parseOverrides(
      JSON.stringify({
        [NOREPLY_EMAIL]: { id: "hand", type: "user" },
        "ghost@elsewhere.test": { id: "hand2", type: "user" },
      }),
    );
    await runBackfill({ store, resolve, overrides, dryRun: false });
    const r2 = await runVerify({ store, resolve, overrides });
    expect(r2.ok).toBe(true);

    await prisma.session.updateMany({
      where: { slug: "sess-c" },
      data: { ownerId: "wrong" },
    });
    const r3 = await runVerify({ store, resolve, overrides });
    expect(r3.ok).toBe(false);
    expect(r3.principalMismatches[0]?.ownerId).toBe("wrong");
    expect(formatVerifyReport(r3)).toContain("FAILED");
  });
});

describe("createHttpResolver", () => {
  it("sends the admin bearer key, encodes the email, maps 404 to null and errors on 5xx", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        auth: new Headers(init?.headers).get("authorization"),
      });
      const email = new URL(String(input)).searchParams.get("email");
      if (email === "boom@x.co") return new Response("no", { status: 500 });
      if (email === "nobody@x.co") return new Response("{}", { status: 404 });
      return Response.json({ id: "m1", type: "user", email });
    }) as unknown as typeof fetch;
    const r = createHttpResolver({
      apiUrl: "http://a.test///",
      apiKey: "sek",
      fetch: f,
    });
    expect(await r("a+b@x.co")).toEqual({ id: "m1", type: "user" });
    expect(seen[0]).toEqual({
      url: "http://a.test/principals/by-email?email=a%2Bb%40x.co",
      auth: "Bearer sek",
    });
    expect(await r("nobody@x.co")).toBeNull();
    await expect(r("boom@x.co")).rejects.toThrow(/500/);
  });
});
