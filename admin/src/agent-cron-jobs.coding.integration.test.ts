/**
 * admin/src/agent-cron-jobs.coding.integration.test.ts
 * Golden-row-set tests for the "coding" specialty's system crons, against a
 * real PostgreSQL DB. They resolve the real coding code defaults
 * (coding/coding-specialty-defaults.ts), so they stay with that specialty and are excluded from the platform extraction (the
 * generic reconcile behaviour is covered in agent-cron-jobs.integration.test.ts).
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import {
  AgentCronJobService,
  createAdminPrismaClient,
  SystemClock,
} from "@app-vitals/agent-admin/services";
import { codingSpecialtyDefaults } from "./coding/coding-specialty-defaults.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createAdminPrismaClient(TEST_DB as string);
}

async function createAgent(
  prisma: PrismaClient,
  name: string,
  specialty: string,
): Promise<string> {
  const agent = await prisma.agent.create({
    data: { name, specialty, account: { create: { name: "Test Account" } } },
  });
  return agent.id;
}

/**
 * Golden expected row set for a specialty="coding" agent, hardcoded here (per
 * ATS-3.2 acceptance criterion 1) rather than derived from the code defaults at
 * runtime — so this test catches a regression in EITHER the defaults
 * OR the reconcile logic that maps them into rows. This is the exact set that
 * the deleted admin/src/system-crons.ts SYSTEM_CRONS array produced.
 */
interface GoldenCron {
  name: string;
  schedule: string;
  prompt: string;
  silent: boolean;
  preCheck: string | null;
  enabled: boolean;
  parentCron: string | null;
}

const GOLDEN_CODING_CRONS: GoldenCron[] = [
  {
    name: "shipwright-plan",
    schedule: "* * * * *",
    prompt: "/shipwright:plan-session",
    silent: true,
    preCheck: null,
    enabled: false,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-dev-task",
    schedule: "* * * * *",
    prompt: "/shipwright:dev-task",
    silent: true,
    preCheck: null,
    enabled: true,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-patch",
    schedule: "* * * * *",
    prompt: "/shipwright:patch",
    silent: true,
    preCheck: null,
    enabled: true,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-review",
    schedule: "* * * * *",
    prompt: "/shipwright:review",
    silent: true,
    preCheck: null,
    enabled: true,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-merge",
    schedule: "* * * * *",
    prompt: "/shipwright:merge",
    silent: true,
    preCheck: null,
    enabled: false,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-command",
    schedule: "* * * * *",
    prompt: "/shipwright:dev-command",
    silent: true,
    preCheck: null,
    enabled: true,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-loop",
    schedule: "* * * * *",
    prompt:
      "internal: dispatched via handleLoopCronRequest, not run through Claude",
    silent: true,
    preCheck: null,
    enabled: false,
    parentCron: null,
  },
  {
    name: "learn-dream",
    schedule: "0 3 * * 0",
    prompt: "/shipwright:learn-dream --since 14d",
    silent: true,
    preCheck: "shipwright:check-learn-dream.ts",
    enabled: false,
    parentCron: null,
  },
  {
    name: "leak-patrol",
    schedule: "0 2 * * *",
    prompt: "/shipwright:leak-scan --cron leak-patrol",
    silent: true,
    preCheck: null,
    enabled: false,
    parentCron: null,
  },
];

describeOrSkip("AgentCronJobService coding golden set (integration)", () => {
  let prisma: PrismaClient;
  let service: AgentCronJobService;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agent.deleteMany();
    // The coding extension's code defaults, as startAdmin() wires them.
    service = new AgentCronJobService(
      prisma,
      SystemClock(),
      undefined,
      codingSpecialtyDefaults,
    );
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  // ─── Golden equivalence (ATS-3.2) ─────────────────────────────────────────
  //
  // t10 — critical boot path. Reconcile for a specialty="coding" agent must
  // produce the EXACT row set that the (now-deleted) SYSTEM_CRONS array
  // produced: names, schedules, prompts, preChecks, silent flags, enabled
  // defaults, and parentCron links. Expected values are hardcoded in
  // GOLDEN_CODING_CRONS above (NOT derived from the code defaults at runtime), so a
  // regression in either the defaults or the defaults→row mapping is
  // caught here rather than silently accepted.

  it("reconcileSystemCrons() for a coding agent produces the exact golden row set", async () => {
    const agentId = await createAgent(prisma, "Coding Agent", "coding");
    await service.reconcileSystemCrons(agentId);

    const jobs = await service.list(agentId);
    const systemJobs = jobs.filter((j) => j.system);

    // Exactly the golden count — no extra, no missing.
    expect(systemJobs.length).toBe(GOLDEN_CODING_CRONS.length);

    // Resolve name → id so we can assert parentCron links by name.
    const idByName = new Map<string, string>();
    for (const j of systemJobs) {
      if (j.name) idByName.set(j.name, j.id);
    }

    for (const golden of GOLDEN_CODING_CRONS) {
      const row = systemJobs.find((j) => j.name === golden.name);
      expect(row, `missing golden cron ${golden.name}`).toBeDefined();
      if (!row) continue;

      expect(row.schedule).toBe(golden.schedule);
      expect(row.prompt).toBe(golden.prompt);
      expect(row.silent).toBe(golden.silent);
      expect(row.preCheck).toBe(golden.preCheck);
      expect(row.enabled).toBe(golden.enabled);
      expect(row.system).toBe(true);
      expect(row.channel).toBeNull();
      expect(row.user).toBeNull();

      const expectedParentId = golden.parentCron
        ? (idByName.get(golden.parentCron) ?? null)
        : null;
      expect(row.parentCronId).toBe(expectedParentId as string | null);
    }
  });

  it("reconcileSystemCrons() for a coding agent is idempotent — a second reconcile reproduces the same golden set with no orphans", async () => {
    const agentId = await createAgent(prisma, "Coding Agent", "coding");
    await service.reconcileSystemCrons(agentId);
    const second = await service.reconcileSystemCrons(agentId);

    // Second pass updates every row in place; creates and deletes nothing.
    expect(second.created).toBe(0);
    expect(second.deleted).toBe(0);
    expect(second.updated).toBe(GOLDEN_CODING_CRONS.length);

    const jobs = await service.list(agentId);
    const systemJobs = jobs.filter((j) => j.system);
    expect(systemJobs.length).toBe(GOLDEN_CODING_CRONS.length);
  });

  // The command cron now ships enabled for new agents, but reconcile must not
  // flip the enabled state of an existing row: an agent whose shipwright-command
  // row was turned off stays off after a re-reconcile (and its schedule/prompt
  // are still re-synced).
  it("reconcileSystemCrons() leaves an existing shipwright-command row disabled", async () => {
    const agentId = await createAgent(prisma, "Coding Agent", "coding");
    await service.reconcileSystemCrons(agentId);
    const command = (await service.list(agentId)).find(
      (j) => j.name === "shipwright-command",
    );
    expect(command).toBeDefined();
    if (!command) return;
    await prisma.agentCronJob.update({
      where: { id: command.id },
      data: { enabled: false },
    });

    const result = await service.reconcileSystemCrons(agentId);

    expect(result.created).toBe(0);
    expect(result.updated).toBe(GOLDEN_CODING_CRONS.length);
    const after = (await service.list(agentId)).find(
      (j) => j.name === "shipwright-command",
    );
    expect(after?.enabled).toBe(false);
    expect(after?.prompt).toBe("/shipwright:dev-command");
  });

  // MPD-3.2: the deploy phase is gone from the defaults; reconcile's orphan
  // pass must delete a pre-existing shipwright-deploy child row (and keep the
  // rest of the golden set intact).
  it("reconcileSystemCrons() deletes a pre-existing shipwright-deploy child row", async () => {
    const agentId = await createAgent(prisma, "Coding Agent", "coding");
    await service.reconcileSystemCrons(agentId);
    const loop = (await service.list(agentId)).find(
      (j) => j.name === "shipwright-loop",
    );
    expect(loop).toBeDefined();
    await prisma.agentCronJob.create({
      data: {
        agentId,
        name: "shipwright-deploy",
        system: true,
        schedule: "* * * * *",
        prompt: "/shipwright:deploy",
        silent: true,
        enabled: false,
        parentCronId: loop?.id ?? null,
      },
    });

    const result = await service.reconcileSystemCrons(agentId);

    expect(result.deleted).toBe(1);
    const systemJobs = (await service.list(agentId)).filter((j) => j.system);
    expect(
      systemJobs.find((j) => j.name === "shipwright-deploy"),
    ).toBeUndefined();
    expect(systemJobs.length).toBe(GOLDEN_CODING_CRONS.length);
  });

  // SCR-1.5: these two moved to admin-run system crons; reconcile's orphan
  // pass must delete rows already seeded on existing coding agents.
  it("reconcileSystemCrons() deletes pre-seeded shipwright-test-readiness and shipwright-docs-freshness rows", async () => {
    const agentId = await createAgent(prisma, "Coding Agent", "coding");
    await service.reconcileSystemCrons(agentId);
    for (const [name, prompt, preCheck] of [
      [
        "shipwright-test-readiness",
        "/shipwright:test-readiness --full --publish",
        "shipwright:check-test-readiness.ts",
      ],
      [
        "shipwright-docs-freshness",
        "/shipwright:research-docs --auto",
        "shipwright:check-docs-freshness.ts",
      ],
    ]) {
      await prisma.agentCronJob.create({
        data: {
          agentId,
          name,
          system: true,
          schedule: "0 6 * * *",
          prompt,
          preCheck,
          silent: true,
          enabled: false,
        },
      });
    }

    const result = await service.reconcileSystemCrons(agentId);

    expect(result.deleted).toBe(2);
    const systemJobs = (await service.list(agentId)).filter((j) => j.system);
    const names = systemJobs.map((j) => j.name);
    expect(names).not.toContain("shipwright-test-readiness");
    expect(names).not.toContain("shipwright-docs-freshness");
    expect(systemJobs.length).toBe(GOLDEN_CODING_CRONS.length);
  });

  // PCR-6.1: the four patrols moved to admin-run system crons; reconcile's
  // orphan pass must delete rows already seeded on existing coding agents.
  it("reconcileSystemCrons() deletes the four legacy patrol rows and leaves other crons untouched", async () => {
    const agentId = await createAgent(prisma, "Coding Agent", "coding");
    await service.reconcileSystemCrons(agentId);
    // Real legacy row names: the fourth is the pre-rename duplication patrol
    // (built from parts, as in coding-specialty-defaults.unit.test.ts).
    const legacy = ["entropy", "error", "security", "consolidation"].map(
      (n) => `${n}-patrol-maintenance`,
    );
    for (const name of legacy) {
      await prisma.agentCronJob.create({
        data: {
          agentId,
          name,
          system: true,
          schedule: "0 4 * * 1",
          prompt: `/shipwright:${name}`,
          preCheck: "shipwright:check-patrol-scope.ts",
          silent: true,
          enabled: false,
        },
      });
    }

    const result = await service.reconcileSystemCrons(agentId);

    expect(result.deleted).toBe(4);
    const systemJobs = (await service.list(agentId)).filter((j) => j.system);
    const names = systemJobs.map((j) => j.name);
    for (const name of legacy) expect(names).not.toContain(name);
    expect(names).not.toContain("prompt-audit-maintenance");
    expect(names).toContain("learn-dream");
    expect(systemJobs.length).toBe(GOLDEN_CODING_CRONS.length);
  });
});
