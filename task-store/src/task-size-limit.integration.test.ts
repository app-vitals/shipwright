/**
 * task-store/src/task-size-limit.integration.test.ts
 *
 * Every path that writes a task's description or metadata rejects an oversized
 * value with a 413 (and writes nothing); an already-oversized task can still
 * be moved through its statuses.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; the suite skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createStandaloneAccountLookup } from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import { DocumentService } from "./document-service.ts";
import { PayloadTooLargeError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { SessionPlanService } from "./session-plan-service.ts";
import { SessionService } from "./session-service.ts";
import { SystemCronService } from "./system-cron-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const LIMIT = 50_000;
const text = (n: number) => "x".repeat(n);
/** An object whose compact JSON is exactly `n` characters. */
const meta = (n: number, key = "a") => ({ [key]: text(n - key.length - 7) });

describeOrSkip("task description/metadata size limit", () => {
  let prisma: PrismaClient;
  let app: ReturnType<typeof createTaskStoreApp>;
  let token: string;
  let crons: SystemCronService;

  async function clear() {
    await prisma.taskToken.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.planDocument.deleteMany();
    await prisma.session.deleteMany();
    await prisma.systemCronTrigger.deleteMany();
    await prisma.systemCronDefinition.deleteMany();
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await clear();
    const taskService = new TaskService(prisma);
    const tokenService = new TaskTokenService(prisma);
    crons = new SystemCronService(prisma);
    token = (await tokenService.create(SYSTEM_PRINCIPAL, "size")).rawToken;
    app = createTaskStoreApp({
      taskService,
      tokenService,
      sessionService: new SessionService(prisma),
      sessionPlanService: new SessionPlanService(
        prisma,
        taskService,
        new DocumentService(prisma),
      ),
      accountLookup: createStandaloneAccountLookup("default"),
      standaloneAccountId: "default",
    });
  });

  afterEach(async () => {
    await clear();
    await prisma.$disconnect();
  });

  const send = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const task = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    title: "T",
    status: "pending",
    repo: null,
    ...extra,
  });

  async function expect413(
    res: Response,
    field: "description" | "metadata",
    size: number,
  ) {
    expect(res.status).toBe(413);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain(field);
    expect(error).toContain(String(LIMIT));
    expect(error).toContain(String(size));
  }

  const row = (id: string) => prisma.task.findUnique({ where: { id } });

  async function seedOversized(
    id: string,
    extra: Record<string, unknown> = {},
  ) {
    await prisma.task.create({
      data: {
        id,
        accountId: "default",
        title: "big",
        status: "pending",
        description: text(LIMIT * 2),
        metadata: meta(LIMIT * 2),
        ...extra,
      },
    });
  }

  // ─── Create ────────────────────────────────────────────────────────────────

  it("POST /tasks accepts both values exactly at the limit", async () => {
    const res = await send(
      "POST",
      "/tasks",
      task("at", { description: text(LIMIT), metadata: meta(LIMIT) }),
    );
    expect(res.status).toBe(201);
    expect((await row("at"))?.description).toHaveLength(LIMIT);
  });

  it("POST /tasks rejects an oversized description", async () => {
    const res = await send(
      "POST",
      "/tasks",
      task("over", { description: text(LIMIT + 1) }),
    );
    await expect413(res, "description", LIMIT + 1);
    expect(await row("over")).toBeNull();
  });

  it("POST /tasks rejects oversized metadata, whatever its JSON type", async () => {
    await expect413(
      await send("POST", "/tasks", task("o1", { metadata: meta(LIMIT + 1) })),
      "metadata",
      LIMIT + 1,
    );
    await expect413(
      await send("POST", "/tasks", task("o2", { metadata: [text(LIMIT)] })),
      "metadata",
      LIMIT + 4,
    );
    await expect413(
      await send("POST", "/tasks", task("o3", { metadata: text(LIMIT) })),
      "metadata",
      LIMIT + 2,
    );
    expect(await prisma.task.count()).toBe(0);
  });

  it("counts code points, not UTF-16 units", async () => {
    const at = await send(
      "POST",
      "/tasks",
      task("emoji", { description: "😀".repeat(LIMIT) }),
    );
    expect(at.status).toBe(201);
    await expect413(
      await send(
        "POST",
        "/tasks",
        task("emoji2", { description: "😀".repeat(LIMIT + 1) }),
      ),
      "description",
      LIMIT + 1,
    );
  });

  // ─── Bulk ──────────────────────────────────────────────────────────────────

  it("POST /tasks/bulk accepts values at the limit", async () => {
    const res = await send("POST", "/tasks/bulk", [
      task("b1", { description: text(LIMIT) }),
      task("b2", { metadata: meta(LIMIT) }),
    ]);
    expect(res.status).toBe(200);
    expect(await prisma.task.count()).toBe(2);
  });

  it("POST /tasks/bulk writes nothing when one task is oversized", async () => {
    for (const [field, extra] of [
      ["description", { description: text(LIMIT + 1) }],
      ["metadata", { metadata: meta(LIMIT + 1) }],
    ] as const) {
      const res = await send("POST", "/tasks/bulk", [
        task("ok", { session: "s-bulk" }),
        task("bad", extra),
      ]);
      await expect413(res, field, LIMIT + 1);
    }
    expect(await prisma.task.count()).toBe(0);
    expect(await prisma.session.count()).toBe(0);
  });

  // ─── Update ────────────────────────────────────────────────────────────────

  it("PATCH accepts values at the limit and rejects them over it", async () => {
    await send("POST", "/tasks", task("p"));
    const at = await send("PATCH", "/tasks/p", {
      description: text(LIMIT),
      metadata: meta(LIMIT),
    });
    expect(at.status).toBe(200);
    await expect413(
      await send("PATCH", "/tasks/p", { description: text(LIMIT + 1) }),
      "description",
      LIMIT + 1,
    );
    await expect413(
      await send("PATCH", "/tasks/p", { metadata: meta(LIMIT + 1) }),
      "metadata",
      LIMIT + 1,
    );
    expect((await row("p"))?.description).toHaveLength(LIMIT);
    expect((await row("p"))?.metadata).toEqual(meta(LIMIT));
  });

  it("PATCH checks the merged metadata, not only the patch", async () => {
    await send("POST", "/tasks", task("m", { metadata: meta(30_000, "a") }));
    // {"a":…} + ,"b":… merges to 29_999 + 30_000 characters.
    const res = await send("PATCH", "/tasks/m", {
      status: "blocked",
      metadata: meta(30_000, "b"),
    });
    await expect413(res, "metadata", 59_999);
    const stored = await row("m");
    expect(stored?.metadata).toEqual(meta(30_000, "a"));
    expect(stored?.status).toBe("pending");
  });

  it("PATCH can shrink oversized metadata with a merge", async () => {
    await seedOversized("shrink");
    const res = await send("PATCH", "/tasks/shrink", {
      metadata: { a: null, b: 1 },
    });
    expect(res.status).toBe(200);
    expect((await row("shrink"))?.metadata).toEqual({ b: 1 });
  });

  // ─── Session plan ──────────────────────────────────────────────────────────

  const plan = (tasks: unknown[]) => ({
    plan: { repo: "org/a", path: "planning/size/PLAN.md" },
    tasks,
  });

  it("POST /sessions/:slug/plan accepts values at the limit", async () => {
    const res = await send(
      "POST",
      "/sessions/size/plan",
      plan([
        task("s1", {
          repo: "org/a",
          description: text(LIMIT),
          metadata: meta(LIMIT),
        }),
      ]),
    );
    expect(res.status).toBe(200);
    expect(await prisma.task.count()).toBe(1);
  });

  it("POST /sessions/:slug/plan writes nothing when a task is oversized", async () => {
    for (const [field, extra] of [
      ["description", { description: text(LIMIT + 1) }],
      ["metadata", { metadata: meta(LIMIT + 1) }],
    ] as const) {
      const res = await send(
        "POST",
        "/sessions/size/plan",
        plan([
          task("s1", { repo: "org/a" }),
          task("s2", { repo: "org/a", ...extra }),
        ]),
      );
      await expect413(res, field, LIMIT + 1);
    }
    expect(await prisma.task.count()).toBe(0);
    expect(await prisma.session.count()).toBe(0);
    expect(await prisma.planDocument.count()).toBe(0);
  });

  // ─── System cron fire ──────────────────────────────────────────────────────

  async function fireCron(descriptionTemplate: string) {
    await crons.create(
      SYSTEM_PRINCIPAL,
      {
        id: "size-cron",
        name: "size",
        schedule: "0 9 * * *",
        titleTemplate: "t {repo}",
        descriptionTemplate,
        repoScope: "selected",
        repos: ["org/a"],
      },
      "default",
    );
    return crons.fire(
      SYSTEM_PRINCIPAL,
      "size-cron",
      { scheduledFor: "2026-11-14T09:00:00Z", repos: ["org/a"] },
      "default",
    );
  }

  it("system cron fire accepts a description at the limit", async () => {
    const result = await fireCron(text(LIMIT));
    expect(result.taskIds).toHaveLength(1);
  });

  it("system cron fire rejects an oversized rendered description and claims no slot", async () => {
    await expect(fireCron(text(LIMIT + 1))).rejects.toThrow(
      PayloadTooLargeError,
    );
    expect(await prisma.task.count()).toBe(0);
    expect(await prisma.systemCronTrigger.count()).toBe(0);
  });

  // ─── Already-oversized tasks ───────────────────────────────────────────────

  it("an oversized task can be blocked, unblocked and closed", async () => {
    await seedOversized("old");
    const blocked = await send("PATCH", "/tasks/old", {
      status: "blocked",
      blockedReason: "why",
    });
    expect(blocked.status).toBe(200);
    expect((await send("POST", "/tasks/old/unblock", {})).status).toBe(200);
    expect(
      (await send("POST", "/tasks/old/claim", { claimedBy: "a" })).status,
    ).toBe(200);
    expect(
      (await send("POST", "/tasks/old/fail", { reason: "r" })).status,
    ).toBe(200);
    expect((await send("POST", "/tasks/old/unblock", {})).status).toBe(200);
    expect((await send("PATCH", "/tasks/old", { status: "done" })).status).toBe(
      200,
    );
    const stored = await row("old");
    expect(stored?.status).toBe("done");
    expect(stored?.description).toHaveLength(LIMIT * 2);
  });

  it("PATCH /tasks/by-pr moves an oversized task (it writes no text)", async () => {
    await seedOversized("merged", { status: "merged", repo: "org/a", pr: 7 });
    const res = await send("PATCH", "/tasks/by-pr", {
      repo: "org/a",
      prNumbers: [7],
      status: "deployed",
    });
    expect(res.status).toBe(200);
    expect((await row("merged"))?.status).toBe("deployed");
  });
});
