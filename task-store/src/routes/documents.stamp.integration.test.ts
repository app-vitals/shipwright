/**
 * task-store/src/routes/documents.stamp.integration.test.ts
 *
 * Integration tests (real Postgres) for quality-recording 4.1: the
 * pluginVersion / model / ranBy stamp on a PlanDocument, through both
 * registration paths (POST /documents and POST /sessions/:slug/plan).
 * First stamp wins; requests that omit the stamp store null.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { createStandaloneAccountLookup } from "../account-lookup.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import type { Clock } from "../clock.ts";
import { DocumentService } from "../document-service.ts";
import { ApiError } from "../errors.ts";
import { createPrismaClient, type PrismaClient } from "../prisma-client.ts";
import { SessionPlanService } from "../session-plan-service.ts";
import { SessionService } from "../session-service.ts";
import { TaskService } from "../task-service.ts";
import { createDocumentsRoutes } from "./documents.ts";
import { createSessionsRoutes } from "./sessions.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const clock: Clock = { now: () => new Date("2026-12-12T12:00:00.000Z") };

const STAMP_A = {
  pluginVersion: "1.2.3",
  model: "model-a",
  ranBy: "person",
} as const;
const STAMP_B = {
  pluginVersion: "9.9.9",
  model: "model-b",
  ranBy: "agent_autonomous",
} as const;
const NO_STAMP = { pluginVersion: null, model: null, ranBy: null };

describeOrSkip("PlanDocument stamp (integration)", () => {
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
    const docs = new DocumentService(prisma);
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

  const post = (a: ReturnType<typeof app>, path: string, body: unknown) =>
    a.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const SPEC = {
    session: "stamp",
    kind: "spec",
    number: 1,
    repo: "org/home",
    path: "planning/stamp/SPEC-0001.md",
  };
  const planBody = (stamp: object = {}) => ({
    plan: { repo: "org/home", path: "planning/stamp/PLAN.md", ...stamp },
    tasks: [],
  });
  const stored = async (kind: "spec" | "plan") => {
    const d = await prisma.planDocument.findFirstOrThrow({
      where: { session: "stamp", kind },
    });
    return { pluginVersion: d.pluginVersion, model: d.model, ranBy: d.ranBy };
  };

  describe("POST /documents", () => {
    it("stores the stamp when supplied and returns it", async () => {
      const res = await post(app(), "/documents", { ...SPEC, ...STAMP_A });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject(STAMP_A);
      expect(await stored("spec")).toEqual(STAMP_A);
    });

    it("omitting all three succeeds and stores null", async () => {
      const res = await post(app(), "/documents", SPEC);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject(NO_STAMP);
      expect(await stored("spec")).toEqual(NO_STAMP);
    });

    it("re-registering with a different stamp leaves the stored stamp unchanged", async () => {
      const a = app();
      await post(a, "/documents", { ...SPEC, ...STAMP_A });
      const res = await post(a, "/documents", {
        ...SPEC,
        prUrl: "https://github.com/org/home/pull/1",
        ...STAMP_B,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject(STAMP_A);
      expect(await stored("spec")).toEqual(STAMP_A);
      // other mutable fields still update
      const d = await prisma.planDocument.findFirstOrThrow({
        where: { session: "stamp" },
      });
      expect(d.prUrl).toBe("https://github.com/org/home/pull/1");
    });

    it("an unstamped document takes the first stamp that arrives later", async () => {
      const a = app();
      await post(a, "/documents", SPEC);
      const res = await post(a, "/documents", { ...SPEC, ...STAMP_A });
      expect(await res.json()).toMatchObject(STAMP_A);
      await post(a, "/documents", { ...SPEC, ...STAMP_B });
      expect(await stored("spec")).toEqual(STAMP_A);
    });

    it("re-registering without a stamp keeps the stored stamp", async () => {
      const a = app();
      await post(a, "/documents", { ...SPEC, ...STAMP_A });
      await post(a, "/documents", SPEC);
      expect(await stored("spec")).toEqual(STAMP_A);
    });

    it("rejects an unknown ranBy", async () => {
      const res = await post(app(), "/documents", { ...SPEC, ranBy: "robot" });
      expect(res.status).toBe(400);
    });
  });

  describe("POST /sessions/:slug/plan", () => {
    it("stores the stamp on the plan document when supplied", async () => {
      const res = await post(app(), "/sessions/stamp/plan", planBody(STAMP_A));
      expect(res.status).toBe(200);
      expect(await stored("plan")).toEqual(STAMP_A);
    });

    it("omitting all three succeeds and stores null", async () => {
      const res = await post(app(), "/sessions/stamp/plan", planBody());
      expect(res.status).toBe(200);
      expect(await stored("plan")).toEqual(NO_STAMP);
    });

    it("a second plan write with a different stamp leaves the stamp unchanged", async () => {
      const a = app();
      await post(a, "/sessions/stamp/plan", planBody(STAMP_A));
      const res = await post(a, "/sessions/stamp/plan", planBody(STAMP_B));
      expect(res.status).toBe(200);
      expect(await stored("plan")).toEqual(STAMP_A);
    });
  });
});
