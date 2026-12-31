/**
 * task-store/src/token-service.unit.test.ts
 * Field handling of TaskTokenService.create() and update().
 */

import { describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { BadRequestError } from "./errors.ts";
import { fakeTokenPrisma } from "./fake-token-prisma.ts";
import { TaskTokenService } from "./token-service.ts";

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
