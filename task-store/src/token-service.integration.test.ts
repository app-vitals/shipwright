/**
 * task-store/src/token-service.integration.test.ts
 *
 * Integration tests for TaskTokenService.seed() — the bootstrap admin token seeder.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; the suite skips otherwise.
 *
 * Covers:
 *   - seed() with a raw token creates an admin token (agentId: null)
 *   - seed() is idempotent — a second call with the same token is a no-op
 *   - the seeded token passes validate() as an admin token
 *   - seed() without env var: calling it with undefined is a no-op (no error)
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createPrismaClient(TEST_DB as string);
}

describeOrSkip("TaskTokenService.seed() (integration)", () => {
  let prisma: PrismaClient;
  let tokenService: TaskTokenService;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.taskToken.deleteMany();
    tokenService = new TaskTokenService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("creates an admin token (agentId: null) from the raw token", async () => {
    await tokenService.seed("dev-task-store-admin-token");

    const tokens = await prisma.taskToken.findMany();
    expect(tokens).toHaveLength(1);
    expect(tokens[0].agentId).toBeNull();
    expect(tokens[0].revokedAt).toBeNull();
    expect(tokens[0].label).toBe("seed");
  });

  it("is idempotent — second call with same token creates no duplicate", async () => {
    await tokenService.seed("dev-task-store-admin-token");
    await tokenService.seed("dev-task-store-admin-token");

    const tokens = await prisma.taskToken.findMany();
    expect(tokens).toHaveLength(1);
  });

  it("seeded token passes validate() as admin (agentId: null)", async () => {
    await tokenService.seed("dev-task-store-admin-token");

    const result = await tokenService.validate("dev-task-store-admin-token");
    expect(result).not.toBeNull();
    expect(result?.agentId).toBeNull();
  });

  it("does nothing when called with empty string", async () => {
    await tokenService.seed("");

    const tokens = await prisma.taskToken.findMany();
    expect(tokens).toHaveLength(0);
  });

  it("rotation revokes the previous seed and returns the count", async () => {
    expect(await tokenService.seed("seed-a")).toBe(0);
    expect(await tokenService.seed("seed-b")).toBe(1);

    expect(await tokenService.validate("seed-a")).toBeNull();
    expect((await tokenService.validate("seed-b"))?.agentId).toBeNull();
  });

  it("rotating back clears revokedAt so the earlier seed works again", async () => {
    await tokenService.seed("seed-a");
    await tokenService.seed("seed-b");
    expect(await tokenService.seed("seed-a")).toBe(1);

    expect(await tokenService.validate("seed-a")).not.toBeNull();
    expect(await tokenService.validate("seed-b")).toBeNull();
  });

  it("an unset seed revokes nothing", async () => {
    await tokenService.seed("seed-a");
    expect(await tokenService.seed("")).toBe(0);
    expect(await tokenService.validate("seed-a")).not.toBeNull();
  });

  it("leaves other labels and already-revoked rows untouched", async () => {
    const other = await tokenService.create(SYSTEM_PRINCIPAL, "ci");
    const old = await tokenService.create(SYSTEM_PRINCIPAL, "seed");
    const revokedAt = new Date("2026-01-01T00:00:00Z");
    await prisma.taskToken.update({
      where: { id: old.token.id },
      data: { revokedAt },
    });

    expect(await tokenService.seed("seed-a")).toBe(0);

    expect(await tokenService.validate(other.rawToken)).not.toBeNull();
    const row = await prisma.taskToken.findUnique({
      where: { id: old.token.id },
    });
    expect(row?.revokedAt?.getTime()).toBe(revokedAt.getTime());
  });
});

describeOrSkip("TaskTokenService readOnly scope (integration)", () => {
  let prisma: PrismaClient;
  let tokenService: TaskTokenService;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.taskToken.deleteMany();
    tokenService = new TaskTokenService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("persists readOnly: true and validate() reports it", async () => {
    const { rawToken, token } = await tokenService.create(
      SYSTEM_PRINCIPAL,
      "ro",
      undefined,
      true,
    );
    expect(token.readOnly).toBe(true);
    expect((await tokenService.validate(rawToken))?.readOnly).toBe(true);
  });

  it("defaults to writable when readOnly is not given", async () => {
    const { rawToken, token } = await tokenService.create(
      SYSTEM_PRINCIPAL,
      "rw",
    );
    expect(token.readOnly).toBe(false);
    expect((await tokenService.validate(rawToken))?.readOnly).toBe(false);
  });
});

describeOrSkip("TaskTokenService.seedReadOnly() (integration)", () => {
  let prisma: PrismaClient;
  let tokenService: TaskTokenService;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.taskToken.deleteMany();
    tokenService = new TaskTokenService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("creates an all-accounts read-only token with its own label", async () => {
    await tokenService.seedReadOnly("ro-seed-a");

    const rows = await prisma.taskToken.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe("seed-readonly");
    expect(rows[0].agentId).toBeNull();
    expect(rows[0].readOnly).toBe(true);
    expect((await tokenService.validate("ro-seed-a"))?.readOnly).toBe(true);
  });

  it("does nothing when called with empty string", async () => {
    expect(await tokenService.seedReadOnly("")).toBe(0);
    expect(await prisma.taskToken.findMany()).toHaveLength(0);
  });

  it("rotating the read-only seed revokes the previous one, not the admin seed", async () => {
    await tokenService.seed("admin-seed");
    await tokenService.seedReadOnly("ro-seed-a");

    expect(await tokenService.seedReadOnly("ro-seed-b")).toBe(1);

    expect(await tokenService.validate("ro-seed-a")).toBeNull();
    expect(await tokenService.validate("ro-seed-b")).not.toBeNull();
    expect(await tokenService.validate("admin-seed")).not.toBeNull();
  });

  it("rotating the admin seed revokes the previous one, not the read-only seed", async () => {
    await tokenService.seed("admin-seed-a");
    await tokenService.seedReadOnly("ro-seed-a");

    expect(await tokenService.seed("admin-seed-b")).toBe(1);

    expect(await tokenService.validate("admin-seed-a")).toBeNull();
    expect(await tokenService.validate("admin-seed-b")).not.toBeNull();
    expect(await tokenService.validate("ro-seed-a")).not.toBeNull();
  });

  it("rotating back revives the earlier read-only seed", async () => {
    await tokenService.seedReadOnly("ro-seed-a");
    await tokenService.seedReadOnly("ro-seed-b");
    expect(await tokenService.seedReadOnly("ro-seed-a")).toBe(1);
    expect(await tokenService.validate("ro-seed-a")).not.toBeNull();
    expect(await tokenService.validate("ro-seed-b")).toBeNull();
  });

  it("throws when the read-only seed matches the existing admin seed", async () => {
    await tokenService.seed("shared-seed");

    await expect(tokenService.seedReadOnly("shared-seed")).rejects.toThrow(
      /existing token with label "seed"/,
    );

    const rows = await prisma.taskToken.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe("seed");
    expect(rows[0].readOnly).toBe(false);
  });

  it("throws when the admin seed matches the existing read-only seed", async () => {
    await tokenService.seedReadOnly("shared-seed");

    await expect(tokenService.seed("shared-seed")).rejects.toThrow(
      /existing token with label "seed-readonly"/,
    );
    expect((await tokenService.validate("shared-seed"))?.readOnly).toBe(true);
  });

  it("throws when the seed matches a token with another label", async () => {
    const { rawToken } = await tokenService.create(SYSTEM_PRINCIPAL, "ci");

    await expect(tokenService.seedReadOnly(rawToken)).rejects.toThrow(
      /existing token with label "ci"/,
    );
    expect((await tokenService.validate(rawToken))?.readOnly).toBe(false);
  });
});
