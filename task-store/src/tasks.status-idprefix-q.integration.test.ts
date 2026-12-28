/**
 * task-store/src/tasks.status-idprefix-q.integration.test.ts
 *
 * GET /tasks multi-value ?status=a,b, ?idPrefix= (id startsWith) and ?q=
 * (case-insensitive title substring), alone and composed with the existing
 * session/repo/state filters, plus the ready/blocked post-filter paths.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { createStandaloneAccountLookup } from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import type { SessionServiceLike } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;
const TOKEN = "valid-token";

const tokenService: TokenServiceLike = {
  async create() {
    throw new Error("unused");
  },
  async validate(raw: string) {
    return raw === TOKEN ? { id: "tok-1", agentId: null } : null;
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

describeOrSkip("GET /tasks status list, idPrefix and q (integration)", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createTaskStoreApp>;

  const ids = async (qs: string): Promise<string[]> => {
    const res = await app.request(`/tasks${qs}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tasks: { id: string }[] };
    return body.tasks.map((t) => t.id).sort();
  };

  const seed = (
    id: string,
    title: string,
    status: "pending" | "blocked" | "done" | "in_progress",
    extra: { session?: string; repo?: string } = {},
  ) =>
    prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        id,
        title,
        status,
        repo: extra.repo ?? null,
        session: extra.session ?? null,
      },
    });

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    app = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService,
      sessionService: {} as SessionServiceLike,
      accountLookup: createStandaloneAccountLookup("default"),
      standaloneAccountId: "default",
    });
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await seed("AAA-1.1", "Add Widget parser", "pending", {
      session: "s1",
      repo: "org/a",
    });
    await seed("AAA-1.2", "Fix widget render", "blocked", {
      session: "s1",
      repo: "org/a",
    });
    await seed("AAA-2.1", "Refactor cache", "done", {
      session: "s2",
      repo: "org/b",
    });
    await seed("BBB-1.1", "Widget docs", "in_progress", {
      session: "s2",
      repo: "org/b",
    });
    await seed("BBB-1.2", "Tune cache", "pending", {
      session: "s1",
      repo: "org/b",
    });
  });

  it("multi-value status matches any listed status", async () => {
    expect(await ids("?status=pending,blocked")).toEqual([
      "AAA-1.1",
      "AAA-1.2",
      "BBB-1.2",
    ]);
  });

  it("single status is unchanged", async () => {
    expect(await ids("?status=done")).toEqual(["AAA-2.1"]);
  });

  it("status takes precedence over state", async () => {
    expect(await ids("?status=pending,blocked&state=closed")).toEqual([
      "AAA-1.1",
      "AAA-1.2",
      "BBB-1.2",
    ]);
  });

  it("idPrefix matches ids that start with the prefix", async () => {
    expect(await ids("?idPrefix=AAA-1")).toEqual(["AAA-1.1", "AAA-1.2"]);
    expect(await ids("?idPrefix=BBB")).toEqual(["BBB-1.1", "BBB-1.2"]);
    expect(await ids("?idPrefix=1.1")).toEqual([]);
  });

  it("q is a case-insensitive title substring", async () => {
    expect(await ids("?q=WIDGET")).toEqual(["AAA-1.1", "AAA-1.2", "BBB-1.1"]);
    expect(await ids("?q=cache")).toEqual(["AAA-2.1", "BBB-1.2"]);
  });

  it("composes status list, idPrefix, q, session and repo", async () => {
    expect(await ids("?status=pending,blocked&idPrefix=AAA&q=widget")).toEqual([
      "AAA-1.1",
      "AAA-1.2",
    ]);
    expect(await ids("?q=widget&session=s1")).toEqual(["AAA-1.1", "AAA-1.2"]);
    expect(await ids("?q=cache&repo=org/b&status=pending,done")).toEqual([
      "AAA-2.1",
      "BBB-1.2",
    ]);
    expect(await ids("?q=widget&state=open")).toEqual([
      "AAA-1.1",
      "AAA-1.2",
      "BBB-1.1",
    ]);
  });

  it("applies idPrefix and q to ?state=ready and ?state=blocked", async () => {
    expect(await ids("?state=ready&idPrefix=BBB")).toEqual(["BBB-1.2"]);
    expect(await ids("?state=ready&q=WIDGET")).toEqual(["AAA-1.1"]);
    expect(await ids("?state=blocked&q=widget")).toEqual(["AAA-1.2"]);
    expect(await ids("?state=blocked&idPrefix=BBB")).toEqual([]);
  });
});
