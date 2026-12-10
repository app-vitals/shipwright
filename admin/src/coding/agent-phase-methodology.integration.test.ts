/**
 * agent/src/agent-phase-methodology.integration.test.ts
 * Integration tests for AgentPhaseMethodologyService against a real
 * PostgreSQL DB.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BadRequestError } from "@app-vitals/agent-admin/errors";
import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import { createAdminPrismaClient } from "@app-vitals/agent-admin/prisma-client";
import {
  AgentPhaseMethodologyService,
  normalizeSubagentList,
} from "./agent-phase-methodology.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createAdminPrismaClient(TEST_DB as string);
}

async function createAgent(
  prisma: PrismaClient,
  name = "Test Agent",
): Promise<string> {
  const agent = await prisma.agent.create({
    data: { name, account: { create: { name: "Test Account" } } },
  });
  return agent.id;
}

describeOrSkip("AgentPhaseMethodologyService (integration)", () => {
  let prisma: PrismaClient;
  let service: AgentPhaseMethodologyService;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.agentPhaseMethodology.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agent.deleteMany();
    service = new AgentPhaseMethodologyService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("list() returns an empty array for an agent with no overrides", async () => {
    const agentId = await createAgent(prisma);
    const rows = await service.list(agentId);
    expect(rows).toEqual([]);
  });

  it("upsert() creates a new phase-methodology override", async () => {
    const agentId = await createAgent(prisma);
    const row = await service.upsert(
      agentId,
      "review",
      "shipwright:code-reviewer",
    );
    expect(row.agentId).toBe(agentId);
    expect(row.phase).toBe("review");
    expect(row.subagentType).toBe("shipwright:code-reviewer");
  });

  it("upsert() updates the subagentType for an existing phase (idempotent on [agentId, phase])", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, "review", "shipwright:code-reviewer");
    const updated = await service.upsert(agentId, "review", "claude");
    expect(updated.subagentType).toBe("claude");

    const rows = await service.list(agentId);
    expect(rows).toHaveLength(1);
  });

  it("upsert() with subagentType: null clears a previously set override", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, "deploy", "shipwright:code-reviewer");
    const cleared = await service.upsert(agentId, "deploy", null);
    expect(cleared.subagentType).toBeNull();
  });

  it("list() returns all overrides for a given agent ordered by phase, scoped to that agent", async () => {
    const agentId1 = await createAgent(prisma, "Agent 1");
    const agentId2 = await createAgent(prisma, "Agent 2");
    await service.upsert(agentId1, "review", "reviewer-a");
    await service.upsert(agentId1, "deploy", "deployer-a");
    await service.upsert(agentId2, "review", "reviewer-b");

    const rows1 = await service.list(agentId1);
    expect(rows1).toHaveLength(2);
    expect(rows1.map((r) => r.phase)).toEqual(["deploy", "review"]);

    const rows2 = await service.list(agentId2);
    expect(rows2).toHaveLength(1);
    expect(rows2[0]?.subagentType).toBe("reviewer-b");
  });

  it("upsert() allows the same phase for two different agents independently", async () => {
    const agentId1 = await createAgent(prisma, "Agent 1");
    const agentId2 = await createAgent(prisma, "Agent 2");
    await service.upsert(agentId1, "patch", "patcher-a");
    await service.upsert(agentId2, "patch", "patcher-b");

    const rows1 = await service.list(agentId1);
    const rows2 = await service.list(agentId2);
    expect(rows1).toHaveLength(1);
    expect(rows1[0]?.subagentType).toBe("patcher-a");
    expect(rows2).toHaveLength(1);
    expect(rows2[0]?.subagentType).toBe("patcher-b");
  });

  it("upsert() stores a trimmed, de-duplicated comma-separated list for review", async () => {
    const agentId = await createAgent(prisma);
    const row = await service.upsert(agentId, "review", " a , b,a ");
    expect(row.subagentType).toBe("a,b");
  });

  it("upsert() rejects a multi-value list for every non-review phase and persists nothing", async () => {
    const agentId = await createAgent(prisma);
    for (const phase of [
      "dev-task",
      "patch",
      "plan-session",
      "prd",
      "deploy",
    ]) {
      await expect(
        service.upsert(agentId, phase, "a,b"),
      ).rejects.toBeInstanceOf(BadRequestError);
    }
    expect(await service.list(agentId)).toEqual([]);
  });

  it("upsert() rejects empty entries and more than 5 entries for review", async () => {
    const agentId = await createAgent(prisma);
    for (const value of ["a,,b", "a,", "a,b,c,d,e,f"]) {
      await expect(
        service.upsert(agentId, "review", value),
      ).rejects.toBeInstanceOf(BadRequestError);
    }
    const ok = await service.upsert(agentId, "review", "a,b,c,d,e");
    expect(ok.subagentType).toBe("a,b,c,d,e");
  });
});

describe("normalizeSubagentList", () => {
  it("passes null through and keeps single values", () => {
    expect(normalizeSubagentList("deploy", null)).toBeNull();
    expect(normalizeSubagentList("deploy", "solo")).toBe("solo");
    expect(normalizeSubagentList("review", "solo")).toBe("solo");
  });

  it("normalizes lists for review and rejects them elsewhere", () => {
    expect(normalizeSubagentList("review", "b, a ,b")).toBe("b,a");
    expect(() => normalizeSubagentList("patch", "a,b")).toThrow(
      BadRequestError,
    );
    expect(() => normalizeSubagentList("review", "a,,b")).toThrow(
      BadRequestError,
    );
    expect(() => normalizeSubagentList("review", "a,b,c,d,e,f")).toThrow(
      BadRequestError,
    );
  });

  it("accepts and normalizes @model suffixes for review", () => {
    expect(normalizeSubagentList("review", " a , b@opus ")).toBe("a,b@opus");
    expect(normalizeSubagentList("review", "a@haiku")).toBe("a@haiku");
    expect(normalizeSubagentList("review", " a @ sonnet ")).toBe("a@sonnet");
  });

  it("rejects unknown models, naming the accepted values", () => {
    expect(() => normalizeSubagentList("review", "a@gpt")).toThrow(
      /haiku, sonnet, opus/,
    );
    expect(() => normalizeSubagentList("review", "a@")).toThrow(
      BadRequestError,
    );
    expect(() => normalizeSubagentList("review", "@opus")).toThrow(
      BadRequestError,
    );
  });

  it("detects duplicates by type: identical collapse, differing models rejected", () => {
    expect(normalizeSubagentList("review", "a@opus,b,a@opus")).toBe("a@opus,b");
    expect(() => normalizeSubagentList("review", "a,a@opus")).toThrow(/\ba\b/);
    expect(() => normalizeSubagentList("review", "a@haiku,a@opus")).toThrow(
      BadRequestError,
    );
  });

  it("caps at five entries with or without suffixes", () => {
    expect(normalizeSubagentList("review", "a@opus,b,c@haiku,d,e")).toBe(
      "a@opus,b,c@haiku,d,e",
    );
    expect(() =>
      normalizeSubagentList("review", "a@opus,b,c@haiku,d,e,f"),
    ).toThrow(BadRequestError);
  });

  it("rejects an @model suffix on non-review phases", () => {
    for (const phase of [
      "patch",
      "dev-task",
      "deploy",
      "prd",
      "plan-session",
    ]) {
      expect(() => normalizeSubagentList(phase, "a@opus")).toThrow(
        BadRequestError,
      );
    }
  });
});
