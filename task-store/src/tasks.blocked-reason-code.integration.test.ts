/**
 * task-store/src/tasks.blocked-reason-code.integration.test.ts
 *
 * `blockedReasonCode` filter, scope enforcement and keyset paging of
 * TaskService.list / listBlocked / listReady against a real Postgres DB.
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createStandaloneAccountLookup } from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { BadRequestError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import type { SessionServiceLike } from "./session-service.ts";
import { paginateKeyset, TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL, testPrincipal } from "./test-principal.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const at = (n: number) => new Date(Date.UTC(2026, 0, n));

describeOrSkip("blockedReasonCode filter (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;

  async function seed(
    id: string,
    day: number,
    extra: Record<string, unknown> = {},
  ) {
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id,
        title: id,
        status: "pending",
        createdAt: at(day),
        ...extra,
      } as never,
    });
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    // Four main_red (one ties createdAt), one gate, one blocked w/o a code,
    // one pending with no block at all.
    await seed("b-1", 1, {
      status: "blocked",
      blockedReason: "x",
      blockedReasonCode: "main_red",
      repo: "org/a",
      assignee: "agent-a",
    });
    await seed("b-2", 2, {
      status: "blocked",
      blockedReason: "x",
      blockedReasonCode: "main_red",
      repo: "org/b",
    });
    await seed("b-3", 2, {
      status: "blocked",
      blockedReason: "x",
      blockedReasonCode: "main_red",
      repo: "org/a",
    });
    await seed("b-4", 3, {
      status: "blocked",
      blockedReason: "x",
      blockedReasonCode: "main_red",
      repo: "org/c",
    });
    await seed("g-1", 4, {
      status: "blocked",
      blockedReason: "y",
      blockedReasonCode: "gate",
      repo: "org/a",
    });
    await seed("n-1", 5, { status: "blocked", blockedReason: "z" });
    await seed("p-1", 6);
    service = new TaskService(prisma);
  });

  afterEach(async () => {
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.$disconnect();
  });

  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

  it("list: filters on blockedReasonCode, total reflects the filter", async () => {
    const page = await service.list(TEST_PRINCIPAL, {
      blockedReasonCode: "main_red",
    });
    expect(ids(page.tasks)).toEqual(["b-1", "b-2", "b-3", "b-4"]);
    expect(page.total).toBe(4);
  });

  it("list: combines with state/status and pages consistently", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = await service.list(TEST_PRINCIPAL, {
        blockedReasonCode: "main_red",
        status: "blocked",
        limit: 3,
        cursor,
      });
      expect(page.total).toBe(4);
      seen.push(...ids(page.tasks));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(["b-1", "b-2", "b-3", "b-4"]);
  });

  it("list: an unknown code matches nothing", async () => {
    const page = await service.list(TEST_PRINCIPAL, {
      blockedReasonCode: "nope",
    });
    expect(page.tasks).toEqual([]);
    expect(page.total).toBe(0);
  });

  it("list: composes with scope (assignee OR repo)", async () => {
    const page = await service.list(TEST_PRINCIPAL, {
      blockedReasonCode: "main_red",
      scope: { agentIds: ["agent-a"], repos: ["org/c"] },
    });
    expect(ids(page.tasks)).toEqual(["b-1", "b-4"]);
  });

  it("list: scope params are rejected for a non-admin principal", async () => {
    await expect(
      service.list(testPrincipal({ agentId: "agent-a", repos: ["org/a"] }), {
        scope: { agentIds: ["agent-a"], repos: [] },
      }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  it("list: scope params are allowed for an admin principal", async () => {
    const page = await service.list(testPrincipal(), {
      scope: { agentIds: ["agent-a"], repos: [] },
    });
    expect(ids(page.tasks)).toEqual(["b-1"]);
  });

  it("listBlocked: filters on blockedReasonCode", async () => {
    const rows = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      blockedReasonCode: "gate",
    });
    expect(ids(rows)).toEqual(["g-1"]);
    const main = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      blockedReasonCode: "main_red",
    });
    expect(ids(main)).toEqual(["b-1", "b-2", "b-3", "b-4"]);
  });

  it("listBlocked: composes with repoIn (admin ?repos= narrowing) and scoped agents", async () => {
    const narrowed = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      blockedReasonCode: "main_red",
      repoIn: ["org/a"],
    });
    expect(ids(narrowed)).toEqual(["b-1", "b-3"]);
    const none = await service.listBlocked(TEST_PRINCIPAL, undefined, {
      repoIn: [],
    });
    expect(none).toEqual([]);
    const agent = await service.listBlocked(
      testPrincipal({ agentId: "agent-a", repos: ["org/c"] }),
      undefined,
      {
        blockedReasonCode: "main_red",
      },
    );
    expect(ids(agent)).toEqual(["b-1", "b-4"]);
  });

  it("listReady: blockedReasonCode narrows the ready set", async () => {
    const rows = await service.listReady(TEST_PRINCIPAL, {
      blockedReasonCode: "main_red",
    });
    expect(rows).toEqual([]);
    const all = await service.listReady(TEST_PRINCIPAL, {});
    expect(ids(all)).toEqual(["p-1"]);
  });

  it("paginateKeyset: pages blocked rows by (createdAt, id) with no skips, asc and desc", async () => {
    for (const sort of ["asc", "desc"] as const) {
      const rows = await service.listBlocked(TEST_PRINCIPAL, sort, {
        blockedReasonCode: "main_red",
      });
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const page = paginateKeyset(rows, { limit: 3, cursor, sort });
        expect(page.total).toBe(4);
        seen.push(...ids(page.rows));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      const asc = ["b-1", "b-2", "b-3", "b-4"];
      expect(seen).toEqual(sort === "asc" ? asc : [...asc].reverse());
    }
  });

  it("paginateKeyset: no limit and no cursor returns the rows untouched", async () => {
    const rows = await service.listBlocked(TEST_PRINCIPAL, undefined, {});
    const page = paginateKeyset(rows, {});
    expect(page.rows).toBe(rows);
    expect(page.nextCursor).toBeNull();
    expect(page.total).toBe(rows.length);
  });

  it("paginateKeyset: a malformed cursor is a 400", () => {
    expect(() => paginateKeyset([], { limit: 1, cursor: "%%%" })).toThrow(
      BadRequestError,
    );
  });
});

// The admin-only scope rule is enforced only in TaskService.list; this checks
// it still surfaces as an HTTP 400 for an agent token through the real route.
describeOrSkip("GET /tasks scope params over HTTP (integration)", () => {
  const ADMIN = "admin-token";
  const AGENT = "agent-token";
  const tokenService: TokenServiceLike = {
    async create() {
      throw new Error("unused");
    },
    async validate(raw: string) {
      if (raw === ADMIN) return { id: "tok-1", agentId: null };
      if (raw === AGENT) return { id: "tok-2", agentId: "agent-a" };
      return null;
    },
    async revoke() {
      return null;
    },
    async list() {
      return [];
    },
    async update() {
      return null;
    },
  };
  let prisma: PrismaClient;
  let app: ReturnType<typeof createTaskStoreApp>;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id: "s-1",
        title: "s-1",
        status: "pending",
        repo: "org/a",
        assignee: "agent-a",
      } as never,
    });
    app = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService,
      sessionService: {} as SessionServiceLike,
      accountLookup: createStandaloneAccountLookup(DEFAULT_ACCOUNT_ID),
      standaloneAccountId: DEFAULT_ACCOUNT_ID,
    });
  });

  afterEach(async () => {
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.$disconnect();
  });

  const get = (path: string, token: string) =>
    app.request(path, { headers: { Authorization: `Bearer ${token}` } });

  it("agent token: scopeAgentIds is a 400 from the service rule", async () => {
    const res = await get("/tasks?scopeAgentIds=agent-a", AGENT);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "admin-token only",
    );
  });

  it("agent token: scopeRepos alone is a 400 too", async () => {
    const res = await get("/tasks?scopeRepos=org/a", AGENT);
    expect(res.status).toBe(400);
  });

  it("admin token: scope params are accepted", async () => {
    const res = await get("/tasks?scopeAgentIds=agent-a", ADMIN);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tasks: { id: string }[] };
    expect(body.tasks.map((t) => t.id)).toEqual(["s-1"]);
  });
});

describeOrSkip("GET /tasks agentId filter (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;

  const seed = (id: string, day: number, extra: Record<string, unknown>) =>
    prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id,
        title: id,
        // A claimed task cannot be pending (task_pending_claimed_by_invariant).
        status: extra.claimedBy ? "in_progress" : "pending",
        createdAt: at(day),
        ...extra,
      } as never,
    });
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await seed("t-1", 1, { assignee: "agent-a" });
    await seed("t-2", 2, { assignee: "agent-b" });
    await seed("t-3", 3, { assignee: null, claimedBy: "agent-a" });
    await seed("t-4", 4, { assignee: "agent-c" });
    await seed("t-5", 5, { assignee: "agent-a", claimedBy: "agent-b" });
    service = new TaskService(prisma);
  });

  afterEach(async () => {
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.$disconnect();
  });

  it("matches assignee OR claimedBy against any listed id", async () => {
    const page = await service.list(TEST_PRINCIPAL, {
      agentIds: ["agent-a", "agent-c"],
    });
    expect(ids(page.tasks)).toEqual(["t-1", "t-3", "t-4", "t-5"]);
    expect(page.total).toBe(4);
  });

  it("pages correctly: total is the filtered count and no row is skipped or repeated", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = await service.list(TEST_PRINCIPAL, {
        agentIds: ["agent-a", "agent-b"],
        limit: 2,
        cursor,
      });
      expect(page.total).toBe(4);
      seen.push(...ids(page.tasks));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(["t-1", "t-2", "t-3", "t-5"]);
  });

  it("an empty list matches nothing; unset leaves results unchanged", async () => {
    expect((await service.list(TEST_PRINCIPAL, { agentIds: [] })).total).toBe(
      0,
    );
    expect((await service.list(TEST_PRINCIPAL, {})).total).toBe(5);
  });

  it("over HTTP, repeated ?agentId= narrows an admin token's list", async () => {
    const app = createTaskStoreApp({
      taskService: service,
      tokenService: {
        async validate() {
          return { id: "tok-1", agentId: null };
        },
      } as unknown as TokenServiceLike,
      sessionService: {} as SessionServiceLike,
      accountLookup: createStandaloneAccountLookup(DEFAULT_ACCOUNT_ID),
      standaloneAccountId: DEFAULT_ACCOUNT_ID,
    });
    const res = await app.request("/tasks?agentId=agent-c&agentId=agent-b", {
      headers: { Authorization: "Bearer x" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      tasks: { id: string }[];
      total: number;
    };
    expect(ids(body.tasks)).toEqual(["t-2", "t-4", "t-5"]);
    expect(body.total).toBe(3);
  });
});
