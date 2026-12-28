/**
 * task-store/src/routes/documents.old-shape.integration.test.ts
 *
 * Integration tests (real Postgres) for session-documents-simplify-2.3:
 * PlanDocument no longer stores `state`, `owner`, `plannedAt`, `commitSha` or
 * `title`, but installed plugins can lag the store, so request bodies that
 * still send them must succeed with the fields ignored. A document `owner`
 * still sets the session's owner when the session has none, and the derived
 * `prState` / `planned` are unaffected.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { createStandaloneAccountLookup } from "../account-lookup.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import type { Clock } from "../clock.ts";
import { DEFAULT_ACCOUNT_ID } from "../default-account.ts";
import { DocumentService } from "../document-service.ts";
import { ApiError } from "../errors.ts";
import type { PrincipalLookup } from "../owner-sync.ts";
import { createPrismaClient, type PrismaClient } from "../prisma-client.ts";
import { SessionPlanService } from "../session-plan-service.ts";
import { SessionService } from "../session-service.ts";
import { TaskService } from "../task-service.ts";
import { createDocumentsRoutes } from "./documents.ts";
import { createSessionsRoutes } from "./sessions.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const NOW = new Date("2026-11-29T12:00:00.000Z");
const clock: Clock = { now: () => NOW };

/** Resolves any @x.com / @example.com email to a user principal (mem_<local>). */
const lookup: PrincipalLookup = async (email) =>
  email.endsWith("@x.com") || email.endsWith("@example.com")
    ? { id: `mem_${email.split("@")[0]}`, type: "user" }
    : null;

const DROPPED = ["state", "owner", "plannedAt", "commitSha", "title"] as const;

describeOrSkip("old-shape document bodies (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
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

  function app() {
    const docs = new DocumentService(prisma, lookup);
    const tasks = new TaskService(prisma, clock, async () => {});
    const parent = new OpenAPIHono<TaskStoreAuthEnv>();
    parent.use("*", async (c, next) => {
      c.set("agentId", null);
      c.set("repos", null);
      c.set("accountId", null);
      c.set("scopeDegraded", false);
      await next();
    });
    parent.onError((err, c) =>
      err instanceof ApiError
        ? c.json({ error: err.message }, err.statusCode as 400)
        : c.json({ error: String(err) }, 500),
    );
    // account-consistency-7.1: admin creates need an account.
    const accountLookup = createStandaloneAccountLookup("default");
    parent.route("/documents", createDocumentsRoutes(docs, { accountLookup }));
    parent.route(
      "/sessions",
      createSessionsRoutes(
        new SessionService(prisma, clock),
        new SessionPlanService(prisma, tasks, docs, clock),
        { accountLookup },
      ),
    );
    return parent;
  }

  const send = (
    a: ReturnType<typeof app>,
    method: string,
    path: string,
    body: unknown,
  ) =>
    a.request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const OLD_SPEC = {
    session: "old",
    kind: "spec",
    number: 1,
    repo: "org/home",
    path: "planning/old/SPEC-0001.md",
    prUrl: "https://github.com/org/home/pull/7",
    title: "Old title",
    owner: "dev@example.com",
    state: "pr_open",
    commitSha: "abc123",
    plannedAt: "2026-11-17T12:00:00.000Z",
  };

  it("POST /documents accepts and ignores the removed fields, and sets the session owner", async () => {
    const a = app();
    const res = await send(a, "POST", "/documents", OLD_SPEC);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    for (const f of DROPPED) expect(doc).not.toHaveProperty(f);
    expect(doc.prUrl).toBe(OLD_SPEC.prUrl);

    const session = await prisma.session.findFirst({ where: { slug: "old" } });
    expect(session?.ownerId).toBe("mem_dev");
    expect(session?.homeRepo).toBe("org/home");
  });

  it("a document owner never overwrites an existing session owner", async () => {
    const a = app();
    await send(a, "POST", "/documents", OLD_SPEC);
    const res = await send(a, "POST", "/documents", {
      ...OLD_SPEC,
      number: 2,
      path: "planning/old/SPEC-0002.md",
      owner: "other@example.com",
    });
    expect(res.status).toBe(200);
    const session = await prisma.session.findFirst({ where: { slug: "old" } });
    expect(session?.ownerId).toBe("mem_dev");
  });

  it("PATCH /documents/:id accepts and ignores the removed fields", async () => {
    const a = app();
    const created = (await (
      await send(a, "POST", "/documents", OLD_SPEC)
    ).json()) as { id: string };
    const res = await send(a, "PATCH", `/documents/${created.id}`, {
      prUrl: "https://github.com/org/home/pull/8",
      owner: "x@example.com",
      state: "merged",
      plannedAt: null,
      commitSha: "def456",
      title: "New title",
    });
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    for (const f of DROPPED) expect(doc).not.toHaveProperty(f);
    expect(doc.prUrl).toBe("https://github.com/org/home/pull/8");
  });

  it("derived prState and planned are unchanged by the removed fields", async () => {
    const a = app();
    const created = (await (
      await send(a, "POST", "/documents", OLD_SPEC)
    ).json()) as { id: string };
    await prisma.pullRequest.create({
      data: {
        accountId: "default",
        repo: "org/home",
        prNumber: 7,
        state: "merged",
      },
    });
    // An old plugin still stamping plannedAt / state does not make it planned.
    await send(a, "PATCH", `/documents/${created.id}`, {
      plannedAt: "2026-11-18T12:00:00.000Z",
      state: "merged",
    });
    let list = (await (await a.request("/documents?session=old")).json()) as {
      documents: { prState: unknown; planned: unknown }[];
    };
    expect(list.documents.map((d) => [d.prState, d.planned])).toEqual([
      ["merged", false],
    ]);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: "t-old",
        title: "t",
        status: "pending",
        session: "old",
        specDocumentId: created.id,
      },
    });
    list = (await (await a.request("/documents?session=old")).json()) as {
      documents: { prState: unknown; planned: unknown }[];
    };
    expect(list.documents.map((d) => [d.prState, d.planned])).toEqual([
      ["merged", true],
    ]);
  });

  it("POST /sessions/{slug}/plan accepts a plan carrying title and owner", async () => {
    const a = app();
    const res = await send(a, "POST", "/sessions/old/plan", {
      plan: {
        repo: "org/home",
        path: "planning/old/PLAN.md",
        title: "Old plan title",
        owner: "dev@example.com",
      },
      tasks: [{ id: "OLD-1.1", title: "t", status: "pending", repo: "org/a" }],
    });
    expect(res.status).toBe(200);
    const plan = await prisma.planDocument.findFirst({
      where: { session: "old", kind: "plan" },
    });
    expect(plan).not.toBeNull();
    for (const f of DROPPED) expect(plan).not.toHaveProperty(f);
    const session = await prisma.session.findFirst({ where: { slug: "old" } });
    expect(session?.ownerId).toBe("mem_dev");
  });
});
