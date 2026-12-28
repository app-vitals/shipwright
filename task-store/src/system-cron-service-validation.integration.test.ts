/**
 * task-store/src/system-cron-service-validation.integration.test.ts
 * The service is the single validator of system-cron input: every rule the
 * admin form used to duplicate (id format, built-in and taken ids, required
 * fields, schedule syntax, scope) is enforced here with a specific message,
 * and the built-in delete rejection lives here too. Runs the real
 * SystemCronService against an injected Prisma double (no database needed:
 * validation runs before any write).
 */

import { describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import type { PrismaClient } from "./prisma-client.ts";
import {
  DEFAULT_SYSTEM_CRONS,
  SystemCronService,
} from "./system-cron-service.ts";

const ACCOUNT = "acct-v";
const BUILT_IN_ID = DEFAULT_SYSTEM_CRONS[0]?.id as string;

const GOOD = {
  id: "weekly-audit",
  name: "Weekly audit",
  schedule: "0 9 * * 1",
  titleTemplate: "Audit: {repo}",
  descriptionTemplate: "Audit {repo}.",
};

interface Double {
  service: SystemCronService;
  created: unknown[];
  deleted: unknown[];
}

/** Prisma double: `stored` custom ids exist; create of one throws P2002. */
function make(stored: string[] = []): Double {
  const created: unknown[] = [];
  const deleted: unknown[] = [];
  const row = (id: string) => ({
    id,
    accountId: ACCOUNT,
    name: "Stored",
    schedule: "0 9 * * 1",
    timezone: "UTC",
    enabled: false,
    enabledAt: null,
    titleTemplate: "t",
    descriptionTemplate: "d",
    repoScope: "all",
    repos: [],
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
  const prisma = {
    systemCronDefinition: {
      create: async ({ data }: { data: { id: string } }) => {
        if (stored.includes(data.id)) {
          throw Object.assign(new Error("unique"), { code: "P2002" });
        }
        created.push(data);
        return { ...row(data.id), ...data };
      },
      findUnique: async ({
        where,
      }: {
        where: { accountId_id: { id: string } };
      }) =>
        stored.includes(where.accountId_id.id)
          ? row(where.accountId_id.id)
          : null,
      update: async ({ data }: { data: object }) => ({
        ...row(stored[0] as string),
        ...data,
      }),
      delete: async () => {
        deleted.push(1);
      },
    },
    systemCronTrigger: { deleteMany: async () => ({ count: 0 }) },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  } as unknown as PrismaClient;
  return {
    service: new SystemCronService(prisma),
    created,
    deleted,
  };
}

const create = (d: Double, over: Record<string, unknown>) =>
  d.service.create(SYSTEM_PRINCIPAL, { ...GOOD, ...over }, ACCOUNT);

/** Resolves the rejection of `p` as { status, message }. */
async function refusal(p: Promise<unknown>) {
  const err = (await p.then(
    () => null,
    (e: unknown) => e,
  )) as { statusCode?: number; message?: string } | null;
  expect(err).not.toBeNull();
  return { status: err?.statusCode, message: err?.message ?? "" };
}

describe("create: valid input is unchanged", () => {
  it("stores the submitted values as a UTC definition", async () => {
    const d = make();
    const out = await create(d, { repoScope: "selected", repos: ["a/b"] });
    expect(out).toMatchObject({
      id: "weekly-audit",
      name: "Weekly audit",
      schedule: "0 9 * * 1",
      timezone: "UTC",
      enabled: true,
      repoScope: "selected",
      repos: ["a/b"],
      builtIn: false,
    });
  });
});

describe("create: 422 messages for field rules", () => {
  it.each([["Bad Id"], ["-lead"], ["UPPER"], ["a_b"], [""], ["x".repeat(64)]])(
    "rejects id %j as a lowercase-slug violation",
    async (id) => {
      const d = make();
      const r = await refusal(create(d, { id }));
      expect(r.status).toBe(422);
      expect(r.message).toContain("Id must be a lowercase slug");
      expect(d.created).toHaveLength(0);
    },
  );

  it("accepts a 63-character id", async () => {
    expect((await create(make(), { id: "x".repeat(63) })).id).toHaveLength(63);
  });

  it.each([
    ["name", "Name is required."],
    ["titleTemplate", "Title template is required."],
    ["descriptionTemplate", "Description template is required."],
    ["schedule", "Schedule is required: a 5-field cron expression."],
  ])("requires %s", async (field, message) => {
    for (const bad of ["", "   ", undefined, 5]) {
      const d = make();
      const r = await refusal(create(d, { [field]: bad }));
      expect(r.status).toBe(422);
      expect(r.message).toBe(message);
      expect(d.created).toHaveLength(0);
    }
  });

  it.each([
    "99 * * * *",
    "* * * *",
    "* * * * * *",
    "a b c d e",
    "*/0 * * * *",
    "5-1 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * * 13 *",
    "* * * * 8",
  ])("rejects schedule %j the scheduler could not run", async (schedule) => {
    const d = make();
    const r = await refusal(create(d, { schedule }));
    expect(r.status).toBe(422);
    expect(r.message).toMatch(/^Invalid schedule: /);
    expect(d.created).toHaveLength(0);
  });

  it.each([
    "0 9 * * 1",
    "*/15 * * * *",
    "0 9 1,15 JAN-MAR MON-FRI",
    "30 6 * * 7",
    "5/10 * * * *",
  ])("accepts schedule %j", async (schedule) => {
    expect((await create(make(), { schedule })).schedule).toBe(schedule);
  });

  it("rejects a non-UTC timezone", async () => {
    const r = await refusal(create(make(), { timezone: "Europe/Paris" }));
    expect(r.status).toBe(422);
    expect(r.message).toContain("UTC");
  });

  it.each([
    [{ repoScope: "some" }, "Repository scope must be all or selected."],
    [
      { repoScope: "selected" },
      "Select at least one repository, or choose All repositories.",
    ],
    [
      { repoScope: "selected", repos: [] },
      "Select at least one repository, or choose All repositories.",
    ],
    [
      { repoScope: "selected", repos: ["nope", "a/b/c"] },
      "Not an org/repo name: nope, a/b/c.",
    ],
    [
      { repoScope: "selected", repos: ["a-b/c", "a/b-c"] },
      "repos 'a-b/c' and 'a/b-c' map to the same task id",
    ],
  ])("rejects scope %j", async (scope, message) => {
    const d = make();
    const r = await refusal(create(d, scope));
    expect(r.status).toBe(422);
    expect(r.message).toBe(message);
    expect(d.created).toHaveLength(0);
  });

  it("caps a selected scope at 500 repositories", async () => {
    const repos = Array.from({ length: 501 }, (_, i) => `a/r${i}`);
    const r = await refusal(create(make(), { repoScope: "selected", repos }));
    expect(r.status).toBe(422);
    expect(r.message).toBe("Select at most 500 repositories.");
  });

  it("reports every problem in one 422", async () => {
    const r = await refusal(
      create(make(), { id: "Bad", name: "", schedule: "nope" }),
    );
    expect(r.status).toBe(422);
    expect(r.message).toContain("Id must be a lowercase slug");
    expect(r.message).toContain("Name is required.");
    expect(r.message).toContain("Invalid schedule");
  });
});

describe("create: id collisions stay 409", () => {
  it("refuses a built-in id", async () => {
    const d = make();
    const r = await refusal(create(d, { id: BUILT_IN_ID }));
    expect(r.status).toBe(409);
    expect(r.message).toBe(
      `Id '${BUILT_IN_ID}' belongs to a built-in cron; choose another.`,
    );
    expect(d.created).toHaveLength(0);
  });

  it("refuses an id already used in the account", async () => {
    const r = await refusal(create(make(["weekly-audit"]), {}));
    expect(r.status).toBe(409);
    expect(r.message).toBe(
      "Id 'weekly-audit' is already used in this account.",
    );
  });
});

describe("update: the same field rules", () => {
  const upd = (d: Double, patch: Record<string, unknown>) =>
    d.service.update(SYSTEM_PRINCIPAL, "weekly-audit", patch, ACCOUNT);

  it("accepts a valid patch", async () => {
    expect(
      (await upd(make(["weekly-audit"]), { schedule: "30 6 * * *" })).schedule,
    ).toBe("30 6 * * *");
  });

  it.each([
    [{ name: " " }, "Name is required."],
    [{ titleTemplate: "" }, "Title template is required."],
    [{ descriptionTemplate: "" }, "Description template is required."],
    [{ repoScope: "selected", repos: [] }, "Select at least one repository"],
    [{ repoScope: "x" }, "Repository scope must be all or selected."],
  ])("rejects %j", async (patch, message) => {
    const r = await refusal(upd(make(["weekly-audit"]), patch));
    expect(r.status).toBe(422);
    expect(r.message).toContain(message);
  });

  it("rejects a bad schedule and lists every problem", async () => {
    const r = await refusal(
      upd(make(["weekly-audit"]), { schedule: "nope", titleTemplate: "" }),
    );
    expect(r.status).toBe(422);
    expect(r.message).toContain("Invalid schedule");
    expect(r.message).toContain("Title template is required.");
  });
});

describe("delete: built-in rejection is enforced by the service", () => {
  it("409s a built-in id without touching the store", async () => {
    const d = make();
    const r = await refusal(
      d.service.delete(SYSTEM_PRINCIPAL, BUILT_IN_ID, ACCOUNT),
    );
    expect(r.status).toBe(409);
    expect(r.message).toContain("built-in and cannot be deleted");
    expect(d.deleted).toHaveLength(0);
  });

  it("deletes a custom cron and 404s an unknown id", async () => {
    const d = make(["weekly-audit"]);
    await d.service.delete(SYSTEM_PRINCIPAL, "weekly-audit", ACCOUNT);
    expect(d.deleted).toHaveLength(1);
    expect(
      (await refusal(d.service.delete(SYSTEM_PRINCIPAL, "nope", ACCOUNT)))
        .status,
    ).toBe(404);
  });
});
