/**
 * task-store/src/session-scope-service.integration.test.ts
 *
 * Integration tests (real Postgres) for the session/plan scope rules living in
 * the services, driven through a required Principal rather than the HTTP
 * routes: SessionService.assertVisible / assertWritable (PWE-1.1) and
 * SessionPlanService.plan's scope check (PWE-3.1).
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { principalFromAuth, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DocumentService } from "./document-service.ts";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import {
  type SessionPlanInput,
  SessionPlanService,
} from "./session-plan-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const agent = (repos: string[], accountId = "default") =>
  principalFromAuth({ agentId: "agent-1", repos, accountId });

describeOrSkip("session scope rules in the services (integration)", () => {
  let prisma: PrismaClient;
  let sessions: SessionService;
  let planner: SessionPlanService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    sessions = new SessionService(prisma);
    planner = new SessionPlanService(
      prisma,
      new TaskService(prisma),
      new DocumentService(prisma),
    );
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.planDocument.deleteMany();
    await prisma.session.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  async function seed(
    slug: string,
    taskRepos: string[],
    docRepo?: { repo: string; repos?: string[] },
  ) {
    await prisma.session.create({ data: { slug, accountId: "default" } });
    let i = 0;
    for (const repo of taskRepos) {
      await prisma.task.create({
        data: {
          id: `${slug}-${i++}`,
          title: "t",
          status: "pending",
          session: slug,
          repo,
          accountId: "default",
        },
      });
    }
    if (docRepo) {
      await prisma.planDocument.create({
        data: {
          accountId: "default",
          session: slug,
          kind: "spec",
          number: 1,
          repo: docRepo.repo,
          repos: docRepo.repos ?? [],
          path: `planning/${slug}/SPEC-0001.md`,
        },
      });
    }
  }

  describe("SessionService.assertWritable", () => {
    it("lets the system principal write any session, even one with no repos", async () => {
      await seed("empty", []);
      await expect(
        sessions.assertWritable(SYSTEM_PRINCIPAL, "empty", "default"),
      ).resolves.toBeUndefined();
    });

    it("lets an agent write a session wholly inside its scope", async () => {
      await seed("s", ["org/a", "org/b"]);
      await expect(
        sessions.assertWritable(agent(["org/a", "org/b"]), "s", "default"),
      ).resolves.toBeUndefined();
    });

    it("403 naming the out-of-scope repos when the session spans one", async () => {
      await seed("s", ["org/a", "org/b"]);
      const err = await sessions
        .assertWritable(agent(["org/a"]), "s", "default")
        .catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenError);
      expect((err as Error).message).toBe(
        "session spans repos outside this token's scope: org/b",
      );
    });

    it("counts document home and target repos", async () => {
      await seed("s", ["org/a"], { repo: "org/docs", repos: ["org/a"] });
      await expect(
        sessions.assertWritable(agent(["org/a"]), "s", "default"),
      ).rejects.toThrow("org/docs");
    });

    it("403 for an agent on a session with no repos (admin-only)", async () => {
      await seed("empty", []);
      // Visible only through assignment; give the agent an assigned repo-less task.
      await prisma.task.create({
        data: {
          id: "empty-0",
          title: "t",
          status: "pending",
          session: "empty",
          repo: null,
          assignee: "agent-1",
          accountId: "default",
        },
      });
      await expect(
        sessions.assertWritable(agent(["org/a"]), "empty", "default"),
      ).rejects.toThrow(
        "session has no repos; only admin tokens may update it",
      );
    });

    it("404 when the session is not visible to the agent, or missing", async () => {
      await seed("s", ["org/other"]);
      await expect(
        sessions.assertWritable(agent(["org/a"]), "s", "default"),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        sessions.assertWritable(agent(["org/a"]), "nope", "default"),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it("404 for another account's session", async () => {
      await seed("s", ["org/a"]);
      await expect(
        sessions.assertWritable(agent(["org/a"], "other"), "s", "other"),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe("SessionService.assertVisible", () => {
    it("404 for an agent without a qualifying task; passes for system", async () => {
      await seed("s", ["org/other"]);
      await expect(
        sessions.assertVisible(agent(["org/a"]), "s", "default"),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        sessions.assertVisible(SYSTEM_PRINCIPAL, "s", "default"),
      ).resolves.toBeUndefined();
      await expect(
        sessions.assertVisible(agent(["org/other"]), "s", "default"),
      ).resolves.toBeUndefined();
    });
  });

  describe("SessionPlanService.plan scope check (POST /sessions/:slug/plan)", () => {
    const input = (over: Partial<SessionPlanInput> = {}): SessionPlanInput => ({
      session: "fresh",
      accountId: "default",
      holder: "agent-1",
      plan: { repo: "org/home", path: "p.md" },
      tasks: [],
      specs: [],
      ...over,
    });

    it("403 when the plan home repo is out of scope, writing nothing", async () => {
      await expect(planner.plan(input(), agent(["org/a"]))).rejects.toThrow(
        "repos outside this token's scope: org/home",
      );
      expect(await prisma.session.count()).toBe(0);
      expect(await prisma.planDocument.count()).toBe(0);
    });

    it("403 when a target repo or task repo is out of scope", async () => {
      await expect(
        planner.plan(
          input({ plan: { repo: "org/a", path: "p.md", repos: ["org/x"] } }),
          agent(["org/a"]),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        planner.plan(
          input({
            plan: { repo: "org/a", path: "p.md" },
            tasks: [
              { id: "T-1", title: "t", repo: "org/y" },
            ] as SessionPlanInput["tasks"],
          }),
          agent(["org/a"]),
        ),
      ).rejects.toThrow("org/y");
      expect(await prisma.session.count()).toBe(0);
    });

    it("403 when the existing session already spans an out-of-scope repo", async () => {
      await seed("fresh", ["org/b"]);
      await expect(
        planner.plan(
          input({ plan: { repo: "org/a", path: "p.md" } }),
          agent(["org/a"]),
        ),
      ).rejects.toThrow("session spans repos outside this token's scope");
    });

    it("an agent with every repo in scope may write; so may the system principal", async () => {
      const a = await planner.plan(
        input({ plan: { repo: "org/a", path: "p.md" } }),
        agent(["org/a"]),
      );
      expect(a.inserted).toBe(0);
      const s = await planner.plan(
        input({ session: "other", plan: { repo: "org/zzz", path: "q.md" } }),
        SYSTEM_PRINCIPAL,
      );
      expect(s.planDocumentId).toBeString();
    });

    it("masks a task id collision for account-scoped principals only", async () => {
      await prisma.task.create({
        data: {
          id: "T-1",
          title: "t",
          status: "pending",
          repo: "org/a",
          accountId: "default",
        },
      });
      const clash = input({
        plan: { repo: "org/a", path: "p.md" },
        tasks: [
          {
            id: "T-1",
            title: "t",
            status: "pending",
            repo: "org/a",
            accountId: "default",
          },
        ] as SessionPlanInput["tasks"],
      });
      const scoped = await planner
        .plan(clash, agent(["org/a"]))
        .catch((e) => e);
      expect(scoped).toBeInstanceOf(ConflictError);
      expect((scoped as Error).message).toBe("task id unavailable");
      const sys = await planner
        .plan({ ...clash, session: "other" }, SYSTEM_PRINCIPAL)
        .catch((e) => e);
      expect(sys).toBeInstanceOf(ConflictError);
      expect((sys as Error).message).not.toBe("task id unavailable");
    });
  });
});
