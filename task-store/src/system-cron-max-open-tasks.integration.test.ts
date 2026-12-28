/**
 * task-store/src/system-cron-max-open-tasks.integration.test.ts
 *
 * The per-cron max-open-tasks setting (real Postgres): the migration default,
 * the value each account reads, PATCH/create through the service and the HTTP
 * routes, and validation. The patrol fix skills apply it; the store only holds it.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import type { SessionServiceLike } from "./session-service.ts";
import {
  DEFAULT_SYSTEM_CRONS,
  SystemCronService,
} from "./system-cron-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const A = "acct-cap-a";
const B = "acct-cap-b";
const BUILT_IN = "security-patrol";
const CUSTOM = "cap-it-audit";
const INT4_MAX = 2147483647;

const CUSTOM_INPUT = {
  id: CUSTOM,
  name: "Weekly audit",
  schedule: "0 9 * * 1",
  titleTemplate: "Audit: {repo}",
  descriptionTemplate: "Audit {repo}.",
};

/** Every value PATCH and POST must refuse, as it can arrive in a JSON body. */
const INVALID: [string, unknown][] = [
  ["zero", 0],
  ["negative", -1],
  ["a fraction", 3.5],
  ["a numeric string", "3"],
  ["an empty string", ""],
  ["a word", "abc"],
  ["null", null],
  ["a boolean", true],
  ["an array", [3]],
  ["an object", { value: 3 }],
  ["past int4", INT4_MAX + 1],
  ["a huge number", 1e300],
];

const SQL_PATH = join(
  import.meta.dir,
  "..",
  "prisma",
  "migrations",
  "20261228000000_add_system_cron_max_open_tasks",
  "migration.sql",
);

function statements(): string[] {
  return readFileSync(SQL_PATH, "utf8")
    .split(";")
    .map((s) =>
      s
        .split("\n")
        .filter((l) => !l.trimStart().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter((s) => s.length > 0);
}

const tokenService = {
  async validate(raw: string) {
    if (raw === "admin-token") return { id: "tok-admin", agentId: null };
    if (raw === "agent-token") return { id: "tok-agent", agentId: "agent-1" };
    return null;
  },
} as unknown as TokenServiceLike;

describeOrSkip("system-cron max open tasks (integration)", () => {
  let prisma: PrismaClient;
  let service: SystemCronService;

  async function clear() {
    await prisma.systemCronTrigger.deleteMany();
    await prisma.systemCronDefinition.deleteMany();
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new SystemCronService(prisma);
    await clear();
  });

  afterEach(async () => {
    await clear();
    await prisma.$disconnect();
  });

  const read = async (accountId: string, id: string) => {
    const crons = await service.list(SYSTEM_PRINCIPAL, { accountId });
    const cron = crons.find((c) => c.id === id);
    if (!cron) throw new Error(`no cron ${id}`);
    return cron;
  };
  const patch = (id: string, body: object, accountId = A) =>
    service.update(SYSTEM_PRINCIPAL, id, body, accountId);
  const stored = (id: string, accountId = A) =>
    prisma.systemCronDefinition.findUnique({
      where: { accountId_id: { accountId, id } },
    });

  const request = (
    method: string,
    path: string,
    body?: unknown,
    token = "admin-token",
  ) =>
    createTaskStoreApp({
      taskService: {} as TaskServiceLike,
      tokenService,
      sessionService: {} as SessionServiceLike,
      systemCronService: service,
      standaloneAccountId: A,
    }).request(path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it("migration gives rows stored before it a value of 3", async () => {
    const rollback = new Error("rollback");
    let value: unknown;
    // Postgres DDL is transactional: rebuild the pre-migration table, run the
    // shipped SQL, read, then roll everything back.
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `ALTER TABLE "SystemCronDefinition" DROP COLUMN "maxOpenTasks"`,
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO "SystemCronDefinition" ("id", "accountId", "name", "schedule", "titleTemplate", "descriptionTemplate", "updatedAt")
           VALUES ('old-row', '${A}', 'Old', '0 9 * * 1', 't', 'd', now())`,
        );
        for (const s of statements()) await tx.$executeRawUnsafe(s);
        const rows = await tx.$queryRawUnsafe<Array<{ maxOpenTasks: number }>>(
          `SELECT "maxOpenTasks" FROM "SystemCronDefinition" WHERE "id" = 'old-row'`,
        );
        value = rows[0]?.maxOpenTasks;
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(value).toBe(3);
  });

  it("reports 3 for every built-in an account has no row for", async () => {
    const crons = await service.list(SYSTEM_PRINCIPAL, { accountId: A });
    expect(crons).toHaveLength(DEFAULT_SYSTEM_CRONS.length);
    for (const c of crons) expect(c.maxOpenTasks).toBe(3);
  });

  it("defaults to 3 on enable and on a custom create that omits it", async () => {
    await service.setEnabled(SYSTEM_PRINCIPAL, BUILT_IN, true, A);
    const created = await service.create(SYSTEM_PRINCIPAL, CUSTOM_INPUT, A);
    expect(created.maxOpenTasks).toBe(3);
    expect((await stored(BUILT_IN))?.maxOpenTasks).toBe(3);
    expect((await stored(CUSTOM))?.maxOpenTasks).toBe(3);
  });

  it("stores a value submitted on create", async () => {
    const created = await service.create(
      SYSTEM_PRINCIPAL,
      { ...CUSTOM_INPUT, maxOpenTasks: 9 },
      A,
    );
    expect(created.maxOpenTasks).toBe(9);
    expect((await read(A, CUSTOM)).maxOpenTasks).toBe(9);
  });

  it("PATCH of only the cap on an untouched built-in creates its row and changes nothing else", async () => {
    const out = await patch(BUILT_IN, { maxOpenTasks: 5 });
    expect(out).toMatchObject({
      builtIn: true,
      maxOpenTasks: 5,
      enabled: false,
      enabledAt: null,
      repoScope: "all",
      repos: [],
    });
    expect(await stored(BUILT_IN)).toMatchObject({
      maxOpenTasks: 5,
      enabled: false,
      enabledAt: null,
      repoScope: "all",
    });
  });

  it("is stored per account", async () => {
    await patch(BUILT_IN, { maxOpenTasks: 5 }, A);
    expect((await read(A, BUILT_IN)).maxOpenTasks).toBe(5);
    expect((await read(B, BUILT_IN)).maxOpenTasks).toBe(3);
    expect(await stored(BUILT_IN, B)).toBeNull();
  });

  it("keeps enabled state and scope on a cap PATCH, and the cap on every other write", async () => {
    await patch(BUILT_IN, { repoScope: "selected", repos: ["acme/widgets"] });
    const on = await service.setEnabled(SYSTEM_PRINCIPAL, BUILT_IN, true, A);
    const capped = await patch(BUILT_IN, { maxOpenTasks: 7 });
    expect(capped).toMatchObject({
      enabled: true,
      enabledAt: on.enabledAt,
      repoScope: "selected",
      repos: ["acme/widgets"],
      maxOpenTasks: 7,
    });
    await patch(BUILT_IN, { repoScope: "all" });
    await patch(BUILT_IN, {});
    await service.setEnabled(SYSTEM_PRINCIPAL, BUILT_IN, false, A);
    await service.setEnabled(SYSTEM_PRINCIPAL, BUILT_IN, true, A);
    expect((await read(A, BUILT_IN)).maxOpenTasks).toBe(7);
  });

  it("updates a custom cron, and leaves the cap alone when omitted", async () => {
    await service.create(SYSTEM_PRINCIPAL, CUSTOM_INPUT, A);
    expect((await patch(CUSTOM, { maxOpenTasks: 1 })).maxOpenTasks).toBe(1);
    expect((await patch(CUSTOM, { name: "Renamed" })).maxOpenTasks).toBe(1);
  });

  it("accepts the largest int4", async () => {
    const out = await patch(BUILT_IN, { maxOpenTasks: INT4_MAX });
    expect(out.maxOpenTasks).toBe(INT4_MAX);
  });

  it.each(INVALID)("PATCH with %s is 422 and writes nothing", async (_, v) => {
    const res = await request(
      "PATCH",
      `/system-crons/${BUILT_IN}?accountId=${A}`,
      { maxOpenTasks: v, repoScope: "selected", repos: ["acme/widgets"] },
    );
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toContain(
      "Max open tasks must be a whole number",
    );
    expect(await stored(BUILT_IN)).toBeNull();
  });

  it.each(INVALID)("POST with %s is 422 and creates nothing", async (_, v) => {
    const res = await request("POST", `/system-crons?accountId=${A}`, {
      ...CUSTOM_INPUT,
      maxOpenTasks: v,
    });
    expect(res.status).toBe(422);
    expect(await stored(CUSTOM)).toBeNull();
  });

  it("round-trips through POST, PATCH and GET over HTTP", async () => {
    const post = await request("POST", `/system-crons?accountId=${A}`, {
      ...CUSTOM_INPUT,
      maxOpenTasks: 4,
    });
    expect(post.status).toBe(201);
    expect(await post.json()).toMatchObject({ maxOpenTasks: 4 });
    for (const id of [CUSTOM, BUILT_IN]) {
      const res = await request("PATCH", `/system-crons/${id}?accountId=${A}`, {
        maxOpenTasks: 6,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id, maxOpenTasks: 6 });
    }
    const list = await request("GET", `/system-crons?accountId=${A}`);
    const { systemCrons } = (await list.json()) as {
      systemCrons: { id: string; maxOpenTasks: number }[];
    };
    const byId = new Map(systemCrons.map((c) => [c.id, c.maxOpenTasks]));
    expect(byId.get(CUSTOM)).toBe(6);
    expect(byId.get(BUILT_IN)).toBe(6);
    expect(byId.get("docs-freshness")).toBe(3);
  });

  it("403s an agent token and changes nothing", async () => {
    const res = await request(
      "PATCH",
      `/system-crons/${BUILT_IN}`,
      { maxOpenTasks: 10 },
      "agent-token",
    );
    expect(res.status).toBe(403);
    expect(await stored(BUILT_IN)).toBeNull();
  });
});
