/**
 * Integration test for scripts/backfill-owner-ids.ts against a real Postgres
 * (Task, Session, PlanDocument seeded from the live-shaped fixtures) with the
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
  parseOverrides,
  runBackfill,
} from "./backfill-owner-ids.ts";
import {
  DOCUMENT_ROWS,
  KNOWN_PRINCIPALS,
  MEMBER_ID,
  NOREPLY_EMAIL,
  SESSION_ROWS,
  TASK_ROWS,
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
    await prisma.planDocument.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.session.deleteMany();
    for (const r of TASK_ROWS) {
      await prisma.task.create({
        data: {
          id: r.id,
          title: r.id,
          status: "pending",
          repo: "a/b",
          owner: r.owner,
        },
      });
    }
    for (const r of SESSION_ROWS) {
      await prisma.session.create({ data: { slug: r.id, owner: r.owner } });
    }
    let n = 0;
    for (const r of DOCUMENT_ROWS) {
      await prisma.planDocument.create({
        data: {
          id: r.id,
          session: `doc-session-${++n}`,
          kind: "plan",
          number: 1,
          repo: "a/b",
          path: `planning/${r.id}/PLAN.md`,
          owner: r.owner,
        },
      });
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
    expect(await prisma.task.count({ where: { ownerId: { not: null } } })).toBe(
      0,
    );
    expect(report.tables.Task.unmapped).toEqual([
      { owner: NOREPLY_EMAIL, count: 2 },
      { owner: "ghost@elsewhere.test", count: 1 },
    ]);
    expect(report.tables.PlanDocument.unmapped).toEqual([
      { owner: NOREPLY_EMAIL, count: 1 },
    ]);
    expect(formatReport(report)).toContain(`${NOREPLY_EMAIL}  (2 rows)`);
  });

  it("apply maps mixed-case emails, keeps email owner, leaves unmapped null, and is idempotent", async () => {
    const store = createPrismaBackfillStore(prisma);
    const first = await runBackfill({ store, resolve, dryRun: false });
    expect(first.tables.Task.updated).toBe(3);
    expect(first.tables.Session.updated).toBe(1);
    expect(first.tables.PlanDocument.updated).toBe(1);

    const mixed = await prisma.task.findUniqueOrThrow({ where: { id: "t-1" } });
    expect(mixed.ownerId).toBe(MEMBER_ID);
    expect(mixed.ownerType).toBe("user");
    expect(mixed.owner).toBe("Dev.User@Example.com"); // email column untouched
    const noreply = await prisma.task.findUniqueOrThrow({
      where: { id: "t-4" },
    });
    expect(noreply.ownerId).toBeNull();
    const nullOwner = await prisma.task.findUniqueOrThrow({
      where: { id: "t-7" },
    });
    expect(nullOwner.ownerId).toBeNull();

    const second = await runBackfill({ store, resolve, dryRun: false });
    expect(second.tables.Task.updated).toBe(0);
    expect(second.tables.Session.updated).toBe(0);
    expect(second.tables.PlanDocument.updated).toBe(0);
  });

  it("does not overwrite an ownerId already set by a write path", async () => {
    await prisma.task.update({
      where: { id: "t-1" },
      data: { ownerId: "preset", ownerType: "agent" },
    });
    await runBackfill({
      store: createPrismaBackfillStore(prisma),
      resolve,
      dryRun: false,
    });
    const t = await prisma.task.findUniqueOrThrow({ where: { id: "t-1" } });
    expect(t.ownerId).toBe("preset");
    expect(t.ownerType).toBe("agent");
  });

  it("applies overrides to the noreply email across tables", async () => {
    const overrides = parseOverrides(
      JSON.stringify({ [NOREPLY_EMAIL]: { id: "hand-matched", type: "user" } }),
    );
    await runBackfill({
      store: createPrismaBackfillStore(prisma),
      resolve,
      overrides,
      dryRun: false,
    });
    const t = await prisma.task.findUniqueOrThrow({ where: { id: "t-4" } });
    const d = await prisma.planDocument.findUniqueOrThrow({
      where: { id: "doc-c" },
    });
    expect(t.ownerId).toBe("hand-matched");
    expect(d.ownerId).toBe("hand-matched");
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
