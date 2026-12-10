/**
 * agent/src/agent-phase-methodology.integration.test.ts
 * Integration tests for AgentPhaseMethodologyService against a real
 * PostgreSQL DB.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BadRequestError, NotFoundError } from "@app-vitals/agent-admin/errors";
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

  it("upsert() stamps the row custom and enabled", async () => {
    const agentId = await createAgent(prisma);
    const row = await service.upsert(agentId, "deploy", "d");
    expect(row.rowSource).toBe("custom");
    expect(row.enabled).toBe(true);
  });

  it("applyTemplate() creates missing rows as template and reports counts", async () => {
    const agentId = await createAgent(prisma);
    const result = await service.applyTemplate(agentId, [
      { phase: "review", subagentType: "a,b@opus" },
      { phase: "deploy", subagentType: "d" },
    ]);
    expect(result).toEqual({
      created: 2,
      updated: 0,
      adopted: 0,
      deleted: 0,
      conflicts: [],
    });
    const rows = await service.list(agentId);
    expect(rows.map((r) => [r.phase, r.subagentType, r.rowSource])).toEqual([
      ["deploy", "d", "template"],
      ["review", "a,b@opus", "template"],
    ]);
  });

  it("applyTemplate() updates template rows in place and deletes ones the template dropped", async () => {
    const agentId = await createAgent(prisma);
    await service.applyTemplate(agentId, [
      { phase: "review", subagentType: "a" },
      { phase: "deploy", subagentType: "d" },
    ]);
    const result = await service.applyTemplate(agentId, [
      { phase: "review", subagentType: "b" },
    ]);
    expect(result).toMatchObject({ created: 0, updated: 1, deleted: 1 });
    const rows = await service.listAll(agentId);
    expect(rows.map((r) => [r.phase, r.subagentType])).toEqual([
      ["review", "b"],
    ]);
  });

  it("applyTemplate() adopts an equal custom row and reports a conflict for a differing one, which keeps its value", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, "review", "same");
    await service.upsert(agentId, "deploy", "mine");
    const result = await service.applyTemplate(agentId, [
      { phase: "review", subagentType: "same" },
      { phase: "deploy", subagentType: "theirs" },
    ]);
    expect(result).toMatchObject({
      adopted: 1,
      conflicts: ["deploy"],
      created: 0,
    });
    const byPhase = new Map(
      (await service.list(agentId)).map((r) => [r.phase, r]),
    );
    expect(byPhase.get("review")?.rowSource).toBe("template");
    expect(byPhase.get("deploy")?.subagentType).toBe("mine");
    expect(byPhase.get("deploy")?.rowSource).toBe("custom");
  });

  it("remove() tombstones a template row and a later reconcile honors it", async () => {
    const agentId = await createAgent(prisma);
    const desired = [{ phase: "deploy", subagentType: "d" }];
    await service.applyTemplate(agentId, desired);
    await service.remove(agentId, "deploy");
    expect(await service.list(agentId)).toEqual([]);
    const [tomb] = await service.listAll(agentId);
    expect(tomb).toMatchObject({ enabled: false, rowSource: "custom" });
    const result = await service.applyTemplate(agentId, desired);
    expect(result).toMatchObject({ created: 0, updated: 0, conflicts: [] });
    expect(await service.list(agentId)).toEqual([]);
  });

  it("remove() deletes a custom row and 404s when there is none", async () => {
    const agentId = await createAgent(prisma);
    await service.upsert(agentId, "deploy", "d");
    await service.remove(agentId, "deploy");
    expect(await service.listAll(agentId)).toEqual([]);
    await expect(service.remove(agentId, "deploy")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("validate() rejects unknown phases and invalid values with the shared validators", () => {
    expect(() => service.validate("nope", "x")).toThrow(/unknown phase/);
    expect(() => service.validate("deploy", "a,b")).toThrow(BadRequestError);
    expect(() => service.validate("review", "a,b@opus")).not.toThrow();
  });

  it("applyTemplate() rejects an invalid entry before writing anything", async () => {
    const agentId = await createAgent(prisma);
    await expect(
      service.applyTemplate(agentId, [
        { phase: "review", subagentType: "ok" },
        { phase: "deploy", subagentType: "a,b" },
      ]),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(await service.listAll(agentId)).toEqual([]);
  });

  it("resetTemplate() drops custom rows (or only one phase) then re-applies", async () => {
    const agentId = await createAgent(prisma);
    const desired = [
      { phase: "review", subagentType: "t1" },
      { phase: "deploy", subagentType: "t2" },
    ];
    await service.upsert(agentId, "review", "mine");
    await service.upsert(agentId, "deploy", "mine2");
    await service.resetTemplate(agentId, desired, "review");
    let byPhase = new Map(
      (await service.list(agentId)).map((r) => [r.phase, r]),
    );
    expect(byPhase.get("review")).toMatchObject({
      subagentType: "t1",
      rowSource: "template",
    });
    expect(byPhase.get("deploy")?.subagentType).toBe("mine2");
    const result = await service.resetTemplate(agentId, desired);
    expect(result).toMatchObject({ created: 1, conflicts: [] });
    byPhase = new Map((await service.list(agentId)).map((r) => [r.phase, r]));
    expect(byPhase.get("deploy")?.subagentType).toBe("t2");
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
