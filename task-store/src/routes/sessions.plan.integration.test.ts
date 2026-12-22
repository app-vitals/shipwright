/**
 * task-store/src/routes/sessions.plan.integration.test.ts
 *
 * Integration tests (real Postgres) for PWE-3.1: POST /sessions/{slug}/plan
 * writes the session, the plan document, the stamped tasks and the planned
 * specs in ONE transaction. Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
 * skips otherwise.
 *
 * Covers: the success path; atomicity under a forced failure at every stage
 * (plan registration, task insert, webhook, unknown spec, id collision);
 * all-repos scope (403); the planning lock (409); idempotent re-runs.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import {
  type Principal,
  principalFromAuth,
  SYSTEM_PRINCIPAL,
} from "../access-policy.ts";
import { createStandaloneAccountLookup } from "../account-lookup.ts";
import { NO_ACCESS_ACCOUNT_ID, type TaskStoreAuthEnv } from "../auth.ts";
import type { Clock } from "../clock.ts";
import { DEFAULT_ACCOUNT_ID } from "../default-account.ts";
import { DocumentService } from "../document-service.ts";
import { ApiError, ConflictError, WebhookDeliveryError } from "../errors.ts";
import type { PrincipalLookup } from "../owner-sync.ts";
import { createPrismaClient, type PrismaClient } from "../prisma-client.ts";
import {
  type SessionPlanInput,
  SessionPlanService,
} from "../session-plan-service.ts";
import { PLANNING_LOCK_TTL_MS, SessionService } from "../session-service.ts";
import { TaskService } from "../task-service.ts";
import type { WebhookDispatcher } from "../webhook-dispatcher.ts";
import { createSessionsRoutes } from "./sessions.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const NOW = new Date("2026-11-19T12:00:00.000Z");
const clock: Clock = { now: () => NOW };

/** Resolves any @example.com email to a user principal (mem_<local>). */
const lookup: PrincipalLookup = async (email) =>
  email.endsWith("@example.com")
    ? { id: `mem_${email.split("@")[0]}`, type: "user" }
    : null;

describeOrSkip("POST /sessions/{slug}/plan (integration)", () => {
  let prisma: PrismaClient;
  let dispatched: unknown[][];
  let webhook: WebhookDispatcher;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    dispatched = [];
    webhook = async (_type, data) => {
      dispatched.push(data as unknown[]);
    };
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.planDocument.deleteMany();
    await prisma.session.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  type Overrides = {
    documentService?: DocumentService;
    taskService?: TaskService;
    /** The caller's account; defaults to "default" for agents, null for admin. */
    accountId?: string | null;
  };

  function appFor(
    agentId: string | null,
    repos: string[] | null,
    overrides: Overrides = {},
  ) {
    const tasks =
      overrides.taskService ??
      new TaskService(prisma, clock, (type, data) => webhook(type, data));
    const docs =
      overrides.documentService ?? new DocumentService(prisma, lookup);
    const planner = new SessionPlanService(prisma, tasks, docs, clock);
    const parent = new OpenAPIHono<TaskStoreAuthEnv>();
    parent.use("*", async (c, next) => {
      c.set("agentId", agentId);
      c.set("repos", repos);
      c.set(
        "accountId",
        overrides.accountId !== undefined
          ? overrides.accountId
          : agentId === null
            ? null
            : "default",
      );
      c.set("scopeDegraded", false);
      await next();
    });
    // Mirrors app.ts: ApiError status + ConflictError details in the body.
    parent.onError((err, c) => {
      if (err instanceof ApiError) {
        const details = err instanceof ConflictError ? err.details : undefined;
        return c.json(
          { ...details, error: err.message },
          err.statusCode as 400,
        );
      }
      return c.json({ error: String(err) }, 500);
    });
    parent.route(
      "/",
      // account-consistency-7.1: admin plans need an account.
      createSessionsRoutes(new SessionService(prisma, clock), planner, {
        accountLookup: createStandaloneAccountLookup("default"),
      }),
    );
    return parent;
  }

  const admin = (o?: Overrides) => appFor(null, null, o);
  const agent = (repos: string[], o?: Overrides) => appFor("agent-1", repos, o);

  const post = (app: ReturnType<typeof appFor>, slug: string, body: unknown) =>
    app.request(`/${slug}/plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const task = (id: string, repo: string | null = "org/a", extra = {}) => ({
    id,
    title: `task ${id}`,
    status: "pending",
    repo,
    ...extra,
  });

  const planBody = (extra: Record<string, unknown> = {}) => ({
    plan: {
      repo: "org/home",
      path: "planning/s/PLAN.md",
      owner: "owner@example.com",
      repos: ["org/a", "org/b"],
    },
    tasks: [task("S-1.1"), task("S-1.2", "org/b")],
    specs: [1],
    ...extra,
  });

  /** planBody whose first task references spec 1 (required for specs: [1]). */
  const planBodyWithSpec = (extra: Record<string, unknown> = {}) =>
    planBody({
      tasks: [
        task("S-1.1", "org/a", { specNumber: 1 }),
        task("S-1.2", "org/b"),
      ],
      ...extra,
    });

  async function seedSpec(slug: string, number: number, repo = "org/home") {
    return prisma.planDocument.create({
      data: {
        accountId: "default",
        session: slug,
        kind: "spec",
        number,
        repo,
        path: `planning/${slug}/SPEC-000${number}.md`,
      },
    });
  }

  /** Asserts that the request wrote nothing for `slug`. */
  async function expectNothingWritten(slug: string, taskIds: string[]) {
    expect(
      await prisma.session.findUnique({
        where: { accountId_slug: { accountId: "default", slug } },
      }),
    ).toBeNull();
    expect(
      await prisma.planDocument.count({
        where: { session: slug, kind: "plan" },
      }),
    ).toBe(0);
    expect(await prisma.task.count({ where: { id: { in: taskIds } } })).toBe(0);
  }

  // ─── Success path ───────────────────────────────────────────────────────

  it("creates the session, plan document, stamped tasks and planned specs", async () => {
    await seedSpec("s", 1);
    await seedSpec("s", 2);
    const res = await post(admin(), "s", planBodyWithSpec());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      planDocumentId: string;
      inserted: number;
    };
    expect(body.inserted).toBe(2);

    const session = await prisma.session.findUnique({
      where: { accountId_slug: { accountId: "default", slug: "s" } },
    });
    expect(session?.ownerId).toBe("mem_owner");
    expect(session?.homeRepo).toBe("org/home");

    const plan = await prisma.planDocument.findUnique({
      where: { id: body.planDocumentId },
    });
    expect(plan?.kind).toBe("plan");
    expect(plan?.number).toBe(1);
    expect(plan?.repo).toBe("org/home");
    expect(plan?.repos).toEqual(["org/a", "org/b"]);

    const tasks = await prisma.task.findMany({ orderBy: { id: "asc" } });
    expect(tasks.map((t) => t.id)).toEqual(["S-1.1", "S-1.2"]);
    for (const t of tasks) {
      expect(t.session).toBe("s");
      expect(t.accountId).toBe("default");
      expect(t.planDocumentId).toBe(body.planDocumentId);
      expect(t.originKind).toBe("document");
      expect(t.originRef).toBe(body.planDocumentId);
    }

    const specs = await prisma.planDocument.findMany({
      where: { session: "s", kind: "spec" },
      orderBy: { number: "asc" },
    });
    // Planned is derived: the listed spec is referenced by a task.
    expect(tasks.find((t) => t.id === "S-1.1")?.specDocumentId).toBe(
      specs[0].id,
    );
    expect(tasks.some((t) => t.specDocumentId === specs[1].id)).toBe(false);

    // One webhook for the whole batch.
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toHaveLength(2);
  });

  it("an agent with every repo in scope may write the plan", async () => {
    const res = await post(
      agent(["org/home", "org/a", "org/b"]),
      "s",
      planBody({ specs: [] }),
    );
    expect(res.status).toBe(200);
    expect(await prisma.task.count()).toBe(2);
  });

  // ─── Atomicity: a forced failure at any stage writes nothing ────────────

  it("a task id collision is 409 and rolls back the session, plan, tasks and specs", async () => {
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: "S-1.2",
        title: "taken",
        status: "pending",
        repo: "org/z",
      },
    });
    // Spec lives in another session's slug so this session stays unwritten.
    const res = await post(admin(), "fresh", planBody({ specs: [] }));
    expect(res.status).toBe(409);
    await expectNothingWritten("fresh", ["S-1.1"]);
    expect(dispatched).toHaveLength(0);
  });

  it("a collision leaves an existing spec unreferenced", async () => {
    const spec = await seedSpec("s", 1);
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: "S-1.2",
        title: "taken",
        status: "pending",
        repo: "org/z",
      },
    });
    expect((await post(admin(), "s", planBodyWithSpec())).status).toBe(409);
    expect(
      await prisma.task.count({ where: { specDocumentId: spec.id } }),
    ).toBe(0);
    expect(
      await prisma.planDocument.count({
        where: { session: "s", kind: "plan" },
      }),
    ).toBe(0);
    expect(await prisma.task.count({ where: { id: "S-1.1" } })).toBe(0);
  });

  it("an agent's collision gets the generic body", async () => {
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: "S-1.1",
        title: "taken",
        status: "pending",
        repo: "org/z",
      },
    });
    const res = await post(
      agent(["org/home", "org/a", "org/b"]),
      "s",
      planBody({ specs: [] }),
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(
      "task id unavailable",
    );
  });

  it("a webhook delivery failure is 502 and writes nothing", async () => {
    webhook = async () => {
      throw new WebhookDeliveryError("receiver down");
    };
    const res = await post(admin(), "fresh", planBody({ specs: [] }));
    expect(res.status).toBe(502);
    await expectNothingWritten("fresh", ["S-1.1", "S-1.2"]);
  });

  it("an unregistered spec is 400 and writes nothing", async () => {
    const res = await post(admin(), "fresh", planBody({ specs: [7] }));
    expect(res.status).toBe(400);
    await expectNothingWritten("fresh", ["S-1.1", "S-1.2"]);
  });

  it("a failure right after the plan registers rolls back the session and plan", async () => {
    const real = new DocumentService(prisma);
    const failing = Object.create(real) as DocumentService;
    failing.register = async (...args) => {
      await real.register(...args);
      throw new Error("forced failure after register");
    };
    const res = await post(
      admin({ documentService: failing }),
      "fresh",
      planBody({ specs: [] }),
    );
    expect(res.status).toBe(500);
    await expectNothingWritten("fresh", ["S-1.1", "S-1.2"]);
  });

  it("a failure right after the tasks insert rolls back everything", async () => {
    const real = new TaskService(prisma, clock);
    const failing = Object.create(real) as TaskService;
    failing.bulk = async (...args) => {
      await real.bulk(...args);
      throw new Error("forced failure after bulk");
    };
    await seedSpec("s", 1);
    const res = await post(
      admin({ taskService: failing }),
      "s",
      planBodyWithSpec(),
    );
    expect(res.status).toBe(500);
    expect(await prisma.task.count()).toBe(0);
    expect(
      await prisma.planDocument.count({
        where: { session: "s", kind: "plan" },
      }),
    ).toBe(0);
  });

  // ─── Scope ──────────────────────────────────────────────────────────────

  it.each([
    ["the plan's home repo", ["org/a", "org/b"]],
    ["a plan target repo", ["org/home", "org/a"]],
    ["a task repo", ["org/home", "org/a", "org/x"]],
  ])("403 when %s is outside the agent's scope", async (_label, scope) => {
    const body = planBody({
      specs: [],
      plan: {
        repo: "org/home",
        path: "planning/s/PLAN.md",
        repos: scope.includes("org/x") ? ["org/a"] : ["org/a", "org/b"],
      },
      tasks: scope.includes("org/x")
        ? [task("S-1.1"), task("S-1.2", "org/b")]
        : [task("S-1.1")],
    });
    const res = await post(agent(scope), "fresh", body);
    expect(res.status).toBe(403);
    await expectNothingWritten("fresh", ["S-1.1", "S-1.2"]);
  });

  it("403 when the existing session spans a repo outside the agent's scope", async () => {
    await prisma.session.create({ data: { slug: "s", accountId: "default" } });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: "OTHER-1",
        title: "t",
        status: "pending",
        repo: "org/secret",
        session: "s",
      },
    });
    const res = await post(
      agent(["org/home", "org/a", "org/b"]),
      "s",
      planBody({ specs: [] }),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).not.toContain("org/secret");
    expect(await prisma.task.count()).toBe(1);
    expect(await prisma.planDocument.count()).toBe(0);
  });

  // Every repo is in scope, so only the no-access refusal can stop this. With
  // no tasks, TaskService.bulk (which also refuses) is never reached, so
  // assertCanCreate in SessionPlanService is the sole guard.
  it.each([
    ["with tasks", [task("S-1.1"), task("S-1.2", "org/b")]],
    ["with no tasks", []],
  ])(
    "403 when the agent has no account (no-access sentinel), %s, and writes nothing",
    async (_label, tasks) => {
      const res = await post(
        agent(["org/home", "org/a", "org/b"], {
          accountId: NO_ACCESS_ACCOUNT_ID,
        }),
        "fresh",
        planBody({ specs: [], tasks }),
      );
      expect(res.status).toBe(403);
      expect(await prisma.session.count({ where: { slug: "fresh" } })).toBe(0);
      expect(await prisma.planDocument.count()).toBe(0);
      expect(await prisma.task.count()).toBe(0);
    },
  );

  // ─── Planning lock ──────────────────────────────────────────────────────

  async function lockSession(holder: string, expiresAt: Date) {
    await prisma.session.create({
      data: {
        slug: "s",
        accountId: "default",
        planningLockHolder: holder,
        planningLockExpiresAt: expiresAt,
      },
    });
  }
  const live = new Date(NOW.getTime() + PLANNING_LOCK_TTL_MS / 2);

  it("a live lock held by someone else is 409 naming the holder; nothing written", async () => {
    await lockSession("agent-2", live);
    const res = await post(
      agent(["org/home", "org/a", "org/b"]),
      "s",
      planBody({ specs: [] }),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { holder: string; expiresAt: string };
    expect(body.holder).toBe("agent-2");
    expect(body.expiresAt).toBe(live.toISOString());
    expect(await prisma.task.count()).toBe(0);
    expect(await prisma.planDocument.count()).toBe(0);
  });

  it("the lock holder itself may write, and the lock is left in place", async () => {
    await lockSession("agent-1", live);
    const res = await post(
      agent(["org/home", "org/a", "org/b"]),
      "s",
      planBody({ specs: [] }),
    );
    expect(res.status).toBe(200);
    const row = await prisma.session.findUnique({
      where: { accountId_slug: { accountId: "default", slug: "s" } },
    });
    expect(row?.planningLockHolder).toBe("agent-1");
  });

  it("an explicit body holder is honoured", async () => {
    await lockSession("plan-pass-7", live);
    const res = await post(
      admin(),
      "s",
      planBody({ specs: [], holder: "plan-pass-7" }),
    );
    expect(res.status).toBe(200);
    // The explicit holder released the lock on success (PWE bookkeeping), so
    // the next default-holder write is free to proceed.
    expect(
      (await post(admin(), "s", planBody({ specs: [], tasks: [] }))).status,
    ).toBe(200);
  });

  it("an explicit body holder that is NOT the lock holder is still 409", async () => {
    await lockSession("plan-pass-7", live);
    const res = await post(
      admin(),
      "s",
      planBody({ specs: [], holder: "someone-else" }),
    );
    expect(res.status).toBe(409);
    const row = await prisma.session.findUnique({
      where: { accountId_slug: { accountId: "default", slug: "s" } },
    });
    expect(row?.planningLockHolder).toBe("plan-pass-7");
  });

  it("an expired lock does not block the write", async () => {
    await lockSession("agent-2", new Date(NOW.getTime() - 1000));
    const res = await post(admin(), "s", planBody({ specs: [] }));
    expect(res.status).toBe(200);
  });

  // ─── Idempotency ────────────────────────────────────────────────────────

  it("re-running the same plan reuses the document and 409s on existing task ids", async () => {
    await seedSpec("s", 1);
    const first = (await (
      await post(admin(), "s", planBodyWithSpec())
    ).json()) as {
      planDocumentId: string;
    };
    const again = await post(admin(), "s", planBodyWithSpec());
    expect(again.status).toBe(409);
    expect(
      await prisma.planDocument.count({
        where: { session: "s", kind: "plan" },
      }),
    ).toBe(1);

    // Same plan, new tasks: same document id, tasks appended.
    const more = await post(
      admin(),
      "s",
      planBody({
        tasks: [task("S-2.1", "org/a", { specNumber: 1 })],
        specs: [1],
      }),
    );
    expect(more.status).toBe(200);
    const body = (await more.json()) as {
      planDocumentId: string;
      inserted: number;
    };
    expect(body.planDocumentId).toBe(first.planDocumentId);
    expect(body.inserted).toBe(1);
    expect(await prisma.task.count({ where: { session: "s" } })).toBe(3);
  });

  // ─── Validation ─────────────────────────────────────────────────────────

  it("400 when a task names a different session; nothing written", async () => {
    const res = await post(
      admin(),
      "fresh",
      planBody({
        specs: [],
        tasks: [task("S-1.1", "org/a", { session: "x" })],
      }),
    );
    expect(res.status).toBe(400);
    await expectNothingWritten("fresh", ["S-1.1"]);
  });

  it("400 for a task that POST /tasks/bulk would reject (bad status)", async () => {
    const res = await post(
      admin(),
      "fresh",
      planBody({
        specs: [],
        tasks: [task("S-1.1", "org/a", { status: "nope" })],
      }),
    );
    expect(res.status).toBe(400);
    await expectNothingWritten("fresh", ["S-1.1"]);
  });

  it("the service alone also refuses an out-of-scope request before writing", async () => {
    const planner = new SessionPlanService(
      prisma,
      new TaskService(prisma, clock),
      new DocumentService(prisma),
      clock,
    );
    const input: SessionPlanInput = {
      session: "fresh",
      accountId: "default",
      holder: "agent-1",
      plan: { repo: "org/home", path: "p" },
      tasks: [],
      specs: [],
    };
    await expect(
      planner.plan(
        input,
        principalFromAuth({
          agentId: "agent-1",
          repos: ["org/a"],
          accountId: "default",
        }),
      ),
    ).rejects.toThrow("outside this token's scope");
    await expectNothingWritten("fresh", []);
  });

  it("the service hands the caller's principal (not SYSTEM_PRINCIPAL) to TaskService.bulk", async () => {
    const real = new TaskService(prisma, clock);
    const bulkPrincipals: Principal[] = [];
    const recording: Pick<TaskService, "bulk"> = {
      bulk: (principal, tasks, tx) => {
        bulkPrincipals.push(principal);
        return real.bulk(principal, tasks, tx);
      },
    };
    const planner = new SessionPlanService(
      prisma,
      recording,
      new DocumentService(prisma),
      clock,
    );
    const caller = principalFromAuth({
      agentId: "agent-1",
      repos: ["org/a"],
      accountId: "default",
    });
    const input: SessionPlanInput = {
      session: "fresh",
      accountId: "default",
      holder: "agent-1",
      plan: { repo: "org/a", path: "p" },
      tasks: [
        { ...task("S-1.1", "org/a"), accountId: "default" },
      ] as SessionPlanInput["tasks"],
      specs: [],
    };
    await planner.plan(input, caller);
    expect(bulkPrincipals).toHaveLength(1);
    expect(bulkPrincipals[0]).toBe(caller);
    expect(bulkPrincipals[0]).not.toBe(SYSTEM_PRINCIPAL);
    expect(await prisma.task.count({ where: { id: "S-1.1" } })).toBe(1);
  });

  // ─── Slug rules and case-insensitive lookup (STI-1.2) ────────────────────

  const getSession = (app: ReturnType<typeof appFor>, slug: string) =>
    app.request(`/${encodeURIComponent(slug)}`);

  describe("new-session slug validation", () => {
    it.each([
      ["uppercase", "Fresh"],
      ["leading digit", "1fresh"],
      ["over 64 chars", "a".repeat(65)],
      ["slash", "a%2Fb"],
    ])(
      "400 with a rename-me message for %s and nothing is written",
      async (_n, slug) => {
        const res = await post(
          admin(),
          slug,
          planBody({ specs: [], tasks: [] }),
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("please choose a different name");
        expect(await prisma.session.count()).toBe(0);
      },
    );

    it("accepts a 64-char valid slug", async () => {
      const res = await post(
        admin(),
        "a".repeat(64),
        planBody({ specs: [], tasks: [] }),
      );
      expect(res.status).toBe(200);
    });

    it("a legacy slug with uppercase still resolves and accepts plan writes", async () => {
      await prisma.session.create({
        data: { accountId: "default", slug: "Legacy_Slug" },
      });
      const res = await post(
        admin(),
        "Legacy_Slug",
        planBody({ specs: [], tasks: [task("LEG-1.1")] }),
      );
      expect(res.status).toBe(200);
      expect(await prisma.session.count()).toBe(1);
      expect((await getSession(admin(), "Legacy_Slug")).status).toBe(200);
    });
  });

  describe("case-insensitive lookup", () => {
    it("409 naming the existing slug for a case-variant of an existing session", async () => {
      await prisma.session.create({
        data: { accountId: "default", slug: "existing" },
      });
      const res = await post(
        admin(),
        "Existing",
        planBody({ specs: [], tasks: [] }),
      );
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("'existing'");
      expect(await prisma.session.count()).toBe(1);
    });

    it("409 names a legacy uppercase slug when a lowercase variant is requested", async () => {
      await prisma.session.create({
        data: { accountId: "default", slug: "Legacy" },
      });
      const res = await post(
        admin(),
        "legacy",
        planBody({ specs: [], tasks: [] }),
      );
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain(
        "'Legacy'",
      );
    });

    it("the same slug in another account is not a conflict", async () => {
      await prisma.session.create({
        data: { accountId: "other", slug: "shared" },
      });
      const res = await post(
        admin(),
        "shared",
        planBody({ specs: [], tasks: [] }),
      );
      expect(res.status).toBe(200);
    });

    it("GET /sessions/:slug matches case-insensitively and returns the canonical slug", async () => {
      await prisma.session.create({
        data: { accountId: "default", slug: "mixed-case" },
      });
      const res = await getSession(admin(), "MIXED-Case");
      expect(res.status).toBe(200);
      expect(((await res.json()) as { slug: string }).slug).toBe("mixed-case");
    });

    it("GET /sessions/:slug rolls up tasks and documents of the canonical slug", async () => {
      await prisma.session.create({
        data: { accountId: "default", slug: "rollup" },
      });
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          id: "R-1.1",
          title: "t",
          status: "pending",
          session: "rollup",
        },
      });
      await seedSpec("rollup", 1);
      const res = await getSession(admin(), "ROLLUP");
      const body = (await res.json()) as {
        documents: unknown[];
        counts?: unknown;
      };
      expect(body.documents).toHaveLength(1);
    });

    it("session= filter on tasks and documents is case-insensitive", async () => {
      await prisma.session.create({
        data: { accountId: "default", slug: "filtered" },
      });
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          id: "F-1.1",
          title: "t",
          status: "pending",
          session: "filtered",
        },
      });
      await seedSpec("filtered", 1);
      const tasks = await new TaskService(prisma, clock).list(
        SYSTEM_PRINCIPAL,
        {
          session: "FILTERED",
        },
      );
      expect(tasks.tasks.map((t) => t.id)).toEqual(["F-1.1"]);
      const docs = await new DocumentService(prisma).list(
        { session: "Filtered" },
        { agentId: null, repos: null, accountId: null },
      );
      expect(docs.documents).toHaveLength(1);
    });
  });

  // ─── Write-side bookkeeping (owner, lock release, closes, specs) ────────

  const sessionRow = (slug = "s") =>
    prisma.session.findUnique({
      where: { accountId_slug: { accountId: "default", slug } },
    });

  const seedKindTask = (
    id: string,
    kind: "initiative" | "idea" | "prd" | "dev",
    status = "pending",
    repo: string | null = "org/home",
  ) =>
    prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id,
        title: id,
        status: status as never,
        kind,
        repo,
      },
    });

  describe("owner (ACM-8.6)", () => {
    it("stores no owner on tasks; task-level owner fields are ignored", async () => {
      const res = await post(
        admin(),
        "s",
        planBody({
          specs: [],
          tasks: [task("S-1.1"), task("S-1.2", "org/a", { owner: "x@y.com" })],
        }),
      );
      expect(res.status).toBe(200);
      const rows = await prisma.task.findMany({ orderBy: { id: "asc" } });
      for (const t of rows) {
        expect(t).not.toHaveProperty("owner");
        expect(t).not.toHaveProperty("ownerId");
      }
    });

    it("an existing session owner is never replaced by the plan owner", async () => {
      await prisma.session.create({
        data: { slug: "s", accountId: "default", ownerId: "mem_first" },
      });
      await post(admin(), "s", planBody({ specs: [] }));
      const row = await prisma.session.findFirstOrThrow({
        where: { slug: "s" },
      });
      expect(row.ownerId).toBe("mem_first");
    });
  });

  describe("planning lock release", () => {
    it("releases the lock held by holder on success", async () => {
      await lockSession("plan-pass-7", live);
      const res = await post(
        admin(),
        "s",
        planBody({ specs: [], holder: "plan-pass-7" }),
      );
      expect(res.status).toBe(200);
      const row = await sessionRow();
      expect(row?.planningLockHolder).toBeNull();
      expect(row?.planningLockExpiresAt).toBeNull();
    });

    it("is a no-op when the lock is free (explicit holder)", async () => {
      const res = await post(
        admin(),
        "s",
        planBody({ specs: [], holder: "plan-pass-7" }),
      );
      expect(res.status).toBe(200);
      expect((await sessionRow())?.planningLockHolder).toBeNull();
    });

    it("leaves the lock alone when no holder was passed", async () => {
      await lockSession("admin", live);
      const res = await post(admin(), "s", planBody({ specs: [] }));
      expect(res.status).toBe(200);
      expect((await sessionRow())?.planningLockHolder).toBe("admin");
    });

    it("keeps the lock when the write fails (409 id collision)", async () => {
      await lockSession("plan-pass-7", live);
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          id: "S-1.2",
          title: "taken",
          status: "pending",
          repo: "org/z",
        },
      });
      const res = await post(
        admin(),
        "s",
        planBody({ specs: [], holder: "plan-pass-7" }),
      );
      expect(res.status).toBe(409);
      expect((await sessionRow())?.planningLockHolder).toBe("plan-pass-7");
    });
  });

  // ─── One-spec default task→spec link (quality-recording 5.1) ─────────────

  describe("default spec link", () => {
    const specTasks = (extra: Record<string, unknown>[] = []) => [
      task("S-1.1"),
      task("S-1.2", "org/b"),
      ...extra,
    ];
    const links = async () =>
      Object.fromEntries(
        (await prisma.task.findMany({ orderBy: { id: "asc" } })).map((t) => [
          t.id,
          t.specDocumentId,
        ]),
      );

    it("a one-spec plan links every task that names no spec", async () => {
      const spec = await seedSpec("s", 1);
      const res = await post(admin(), "s", planBody({ tasks: specTasks() }));
      expect(res.status).toBe(200);
      expect(await links()).toEqual({
        "S-1.1": spec.id,
        "S-1.2": spec.id,
      });
    });

    it("a two-spec plan leaves unnamed tasks unlinked", async () => {
      const one = await seedSpec("s", 1);
      const two = await seedSpec("s", 2);
      const res = await post(
        admin(),
        "s",
        planBody({
          specs: [1, 2],
          tasks: [
            task("S-1.1", "org/a", { specNumber: 1 }),
            task("S-1.2", "org/b", { specNumber: 2 }),
            task("S-1.3"),
          ],
        }),
      );
      expect(res.status).toBe(200);
      expect(await links()).toEqual({
        "S-1.1": one.id,
        "S-1.2": two.id,
        "S-1.3": null,
      });
    });

    it("a plan listing no spec links nothing", async () => {
      await seedSpec("s", 1);
      const res = await post(
        admin(),
        "s",
        planBody({ specs: [], tasks: specTasks() }),
      );
      expect(res.status).toBe(200);
      expect(await links()).toEqual({ "S-1.1": null, "S-1.2": null });
    });

    it("an explicit specDocumentId is kept in a one-spec plan", async () => {
      await seedSpec("s", 1);
      const other = await seedSpec("s", 2);
      const res = await post(
        admin(),
        "s",
        planBody({
          tasks: [
            task("S-1.1", "org/a", { specDocumentId: other.id }),
            task("S-1.2", "org/b", { specNumber: 1 }),
          ],
        }),
      );
      expect(res.status).toBe(200);
      const l = await links();
      expect(l["S-1.1"]).toBe(other.id);
      expect(l["S-1.2"]).not.toBe(other.id);
      expect(l["S-1.2"]).not.toBeNull();
    });

    it("leaves a pre-existing task's spec link untouched", async () => {
      await seedSpec("s", 1);
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          id: "OLD-1",
          title: "old",
          status: "pending",
          repo: "org/a",
          session: "s",
        },
      });
      await post(admin(), "s", planBody({ tasks: specTasks() }));
      const old = await prisma.task.findUnique({ where: { id: "OLD-1" } });
      expect(old?.specDocumentId).toBeNull();
    });
  });

  describe("spec originTaskId then plan closes", () => {
    it("closes the task once; the plan's closes only adds the plan link", async () => {
      await seedKindTask("INI-1", "initiative");
      const docs = new DocumentService(prisma, lookup);
      const spec = await docs.register(
        {
          session: "s",
          kind: "spec",
          number: 1,
          repo: "org/home",
          path: "planning/s/SPEC-0001.md",
          originTaskId: "INI-1",
        },
        "default",
        { agentId: null, repos: null, accountId: null },
      );
      const afterSpec = await prisma.task.findUnique({
        where: { id: "INI-1" },
      });
      expect(afterSpec?.status).toBe("done");
      expect(afterSpec?.specDocumentId).toBe(spec.id);
      const originRow = await prisma.planDocument.findUnique({
        where: { id: spec.id },
      });
      expect(originRow?.originTaskId).toBe("INI-1");

      const res = await post(
        admin(),
        "s",
        planBody({ closes: { taskId: "INI-1" } }),
      );
      expect(res.status).toBe(200);
      const { planDocumentId } = (await res.json()) as {
        planDocumentId: string;
      };
      const row = await prisma.task.findUnique({ where: { id: "INI-1" } });
      expect(row?.status).toBe("done");
      expect(row?.source).toBe("planning/s/SPEC-0001.md");
      expect(row?.completedAt).toBe(afterSpec?.completedAt ?? "");
      expect(row?.specDocumentId).toBe(spec.id);
      expect(row?.planDocumentId).toBe(planDocumentId);
    });
  });

  describe("closes", () => {
    const closesBody = (taskId: string, extra = {}) =>
      planBody({ specs: [], closes: { taskId }, ...extra });

    for (const kind of ["initiative", "idea", "prd"] as const) {
      it(`closes an open ${kind} task: done, source = plan path, planDocumentId`, async () => {
        await seedKindTask("INI-1", kind);
        const res = await post(admin(), "s", closesBody("INI-1"));
        expect(res.status).toBe(200);
        const { planDocumentId } = (await res.json()) as {
          planDocumentId: string;
        };
        const row = await prisma.task.findUnique({ where: { id: "INI-1" } });
        expect(row?.status).toBe("done");
        expect(row?.source).toBe("planning/s/PLAN.md");
        expect(row?.planDocumentId).toBe(planDocumentId);
        expect(row?.completedAt).toBe(NOW.toISOString());
      });
    }

    it("an already-closed task is only linked", async () => {
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          id: "INI-1",
          title: "t",
          status: "cancelled",
          kind: "initiative",
          source: "orig",
        },
      });
      const res = await post(admin(), "s", closesBody("INI-1"));
      const { planDocumentId } = (await res.json()) as {
        planDocumentId: string;
      };
      const row = await prisma.task.findUnique({ where: { id: "INI-1" } });
      expect(row?.status).toBe("cancelled");
      expect(row?.source).toBe("orig");
      expect(row?.planDocumentId).toBe(planDocumentId);
    });

    it("a dev task is left alone, no error", async () => {
      await seedKindTask("DEV-1", "dev");
      const res = await post(admin(), "s", closesBody("DEV-1"));
      expect(res.status).toBe(200);
      const row = await prisma.task.findUnique({ where: { id: "DEV-1" } });
      expect(row?.status).toBe("pending");
      expect(row?.planDocumentId).toBeNull();
    });

    it("a missing task is ignored (200)", async () => {
      expect((await post(admin(), "s", closesBody("NOPE"))).status).toBe(200);
      expect(await prisma.task.count({ where: { id: "NOPE" } })).toBe(0);
    });

    it("an agent cannot close a task in a repo outside its scope", async () => {
      await seedKindTask("INI-1", "initiative", "pending", "org/secret");
      const res = await post(
        agent(["org/home", "org/a", "org/b"]),
        "s",
        closesBody("INI-1"),
      );
      expect(res.status).toBe(200);
      expect(
        (await prisma.task.findUnique({ where: { id: "INI-1" } }))?.status,
      ).toBe("pending");
    });

    it("a failed write (409 collision) leaves the closed-to-be task untouched", async () => {
      await seedKindTask("INI-1", "initiative");
      await prisma.task.create({
        data: {
          accountId: DEFAULT_ACCOUNT_ID,
          id: "S-1.2",
          title: "taken",
          status: "pending",
          repo: "org/z",
        },
      });
      const res = await post(admin(), "s", closesBody("INI-1"));
      expect(res.status).toBe(409);
      const row = await prisma.task.findUnique({ where: { id: "INI-1" } });
      expect(row?.status).toBe("pending");
      expect(row?.source).toBeNull();
      expect(row?.planDocumentId).toBeNull();
    });

    it("a malformed closes is 400", async () => {
      const res = await post(
        admin(),
        "s",
        planBody({ specs: [], closes: { taskId: 5 } }),
      );
      expect(res.status).toBe(400);
    });
  });

  describe("every listed spec must be referenced by a task", () => {
    it("an unreferenced spec is 400 and writes nothing (lock + closes untouched)", async () => {
      await seedSpec("s", 1);
      await seedSpec("s", 2);
      await seedKindTask("INI-1", "initiative");
      await lockSession("h", live);
      const res = await post(
        admin(),
        "s",
        planBody({
          holder: "h",
          closes: { taskId: "INI-1" },
          specs: [1, 2],
          tasks: [task("S-1.1", "org/a", { specNumber: 1 })],
        }),
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(
        "spec 2",
      );
      expect(await prisma.task.count({ where: { id: "S-1.1" } })).toBe(0);
      expect(await prisma.planDocument.count({ where: { kind: "plan" } })).toBe(
        0,
      );
      expect(
        await prisma.task.count({ where: { specDocumentId: { not: null } } }),
      ).toBe(0);
      expect(
        (await prisma.task.findUnique({ where: { id: "INI-1" } }))?.status,
      ).toBe("pending");
      expect((await sessionRow())?.planningLockHolder).toBe("h");
    });

    it("specNumber resolves to specDocumentId and is not stored", async () => {
      const spec = await seedSpec("s", 1);
      const res = await post(
        admin(),
        "s",
        planBody({
          specs: [1],
          tasks: [task("S-1.1", "org/a", { specNumber: 1 })],
        }),
      );
      expect(res.status).toBe(200);
      const row = await prisma.task.findUnique({ where: { id: "S-1.1" } });
      expect(row?.specDocumentId).toBe(spec.id);
    });

    it("a task may reference the spec through specDocumentId", async () => {
      const spec = await seedSpec("s", 1);
      const res = await post(
        admin(),
        "s",
        planBody({
          specs: [1],
          tasks: [task("S-1.1", "org/a", { specDocumentId: spec.id })],
        }),
      );
      expect(res.status).toBe(200);
    });

    it("a specNumber outside specs is 400", async () => {
      await seedSpec("s", 1);
      const res = await post(
        admin(),
        "s",
        planBody({
          specs: [],
          tasks: [task("S-1.1", "org/a", { specNumber: 1 })],
        }),
      );
      expect(res.status).toBe(400);
      expect(await prisma.task.count()).toBe(0);
    });
  });
});
