/**
 * task-store/src/token-service.unit.test.ts
 * Field handling of TaskTokenService.create() and update(), and the last-used
 * time recorded by validate().
 */

import { describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { BadRequestError } from "./errors.ts";
import { fakeTokenPrisma } from "./fake-token-prisma.ts";
import { type TaskToken, TaskTokenService } from "./token-service.ts";

function setup() {
  const { prisma, rows } = fakeTokenPrisma([
    { label: "old-label", agentId: "agent-1" },
  ]);
  return { service: new TaskTokenService(prisma), rows };
}

const INVALID_AGENT_IDS: unknown[] = [null, "", "   ", 5];

describe("TaskTokenService.update()", () => {
  it("leaves agentId unchanged when only label is given", async () => {
    const { service, rows } = setup();
    await service.update(SYSTEM_PRINCIPAL, "tok-1", {
      label: "new-label",
      agentId: undefined,
    });
    expect(rows[0]).toMatchObject({ label: "new-label", agentId: "agent-1" });
  });

  it("leaves label unchanged when only agentId is given", async () => {
    const { service, rows } = setup();
    await service.update(SYSTEM_PRINCIPAL, "tok-1", {
      label: undefined,
      agentId: "agent-2",
    });
    expect(rows[0]).toMatchObject({ label: "old-label", agentId: "agent-2" });
  });

  it("changes nothing when no field is given", async () => {
    const { service, rows } = setup();
    await service.update(SYSTEM_PRINCIPAL, "tok-1", {});
    expect(rows[0]).toMatchObject({ label: "old-label", agentId: "agent-1" });
  });

  for (const agentId of INVALID_AGENT_IDS) {
    it(`rejects agentId ${JSON.stringify(agentId)} without writing`, async () => {
      const { service, rows } = setup();
      await expect(
        service.update(SYSTEM_PRINCIPAL, "tok-1", {
          label: "new-label",
          agentId: agentId as string,
        }),
      ).rejects.toBeInstanceOf(BadRequestError);
      expect(rows[0]).toMatchObject({ label: "old-label", agentId: "agent-1" });
    });
  }
});

describe("TaskTokenService.create()", () => {
  it("creates an admin token when agentId is omitted", async () => {
    const { service } = setup();
    const { token } = await service.create(SYSTEM_PRINCIPAL);
    expect(token.agentId).toBeNull();
  });

  for (const agentId of INVALID_AGENT_IDS) {
    it(`rejects agentId ${JSON.stringify(agentId)} without writing`, async () => {
      const { service, rows } = setup();
      await expect(
        service.create(SYSTEM_PRINCIPAL, "x", agentId as string),
      ).rejects.toBeInstanceOf(BadRequestError);
      expect(rows).toHaveLength(1);
    });
  }
});

describe("TaskTokenService.validate() last-used time", () => {
  const RAW = "made-up-raw-token";
  const HASH = createHash("sha256").update(RAW).digest("hex");
  const START = new Date("2030-01-01T12:00:00.000Z");
  const MINUTE = 60_000;

  function setupUsed(row: Partial<TaskToken> = {}) {
    const { prisma, rows } = fakeTokenPrisma([{ token: HASH, ...row }]);
    let now = START;
    const writes = spyOn(prisma.taskToken, "updateMany");
    const service = new TaskTokenService(prisma, { now: () => now });
    async function use(raw = RAW, minutesLater = 0) {
      now = new Date(START.getTime() + minutesLater * MINUTE);
      const result = await service.validate(raw);
      await service.flushLastUsed();
      return result;
    }
    return { service, rows, writes, use };
  }

  it("sets the time on first use", async () => {
    const { rows, use } = setupUsed();
    await use();
    expect(rows[0].lastUsedAt).toEqual(START);
  });

  it("does not write again within the hour, then writes after it", async () => {
    const { rows, writes, use } = setupUsed();
    await use();
    await use(RAW, 59);
    await use(RAW, 60);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(rows[0].lastUsedAt).toEqual(START);

    await use(RAW, 61);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(rows[0].lastUsedAt).toEqual(new Date("2030-01-01T13:01:00.000Z"));
  });

  it("does not write for an unknown token", async () => {
    const { writes, use } = setupUsed();
    expect(await use("some-other-token")).toBeNull();
    expect(writes).not.toHaveBeenCalled();
  });

  it("does not write for a revoked token", async () => {
    const { rows, writes, use } = setupUsed({ revokedAt: START });
    expect(await use()).toBeNull();
    expect(writes).not.toHaveBeenCalled();
    expect(rows[0].lastUsedAt).toBeNull();
  });

  it("does not wait for the write", async () => {
    const { service, writes } = setupUsed();
    writes.mockImplementation((() => new Promise(() => {})) as never);
    expect(await service.validate(RAW)).toMatchObject({ id: "tok-1" });
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it("succeeds when the write fails, logging no token or hash", async () => {
    const { writes, use } = setupUsed();
    writes.mockImplementation((() =>
      Promise.reject(
        Object.assign(new Error(`bad args: ${RAW} ${HASH}`), {
          code: "P1001",
        }),
      )) as never);
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await use()).toMatchObject({ id: "tok-1" });
      expect(logged).toHaveBeenCalledTimes(1);
      const line = logged.mock.calls[0].map((a) => String(a)).join(" ");
      expect(line).toContain("tok-1");
      expect(line).toContain("P1001");
      expect(line).not.toContain(RAW);
      expect(line).not.toContain(HASH);
    } finally {
      logged.mockRestore();
    }
  });
});
