/**
 * admin/src/coding/runs-summary.integration.test.ts
 * RunsSummaryService against the admin data layer (real Postgres): per-command
 * runs, cost, tokens and duration for a window, honouring the window and the
 * account filter. Skipped runs are not runs.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import {
  AgentCronJobService,
  AgentCronRunService,
  createAdminPrismaClient,
  FixedClock,
} from "@app-vitals/agent-admin/services";
import { RunsSummaryService } from "./runs-summary.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("RunsSummaryService (integration)", () => {
  let prisma: PrismaClient;
  let cronJobService: AgentCronJobService;
  let runService: AgentCronRunService;
  let acctA: string;
  let acctB: string;
  let service: RunsSummaryService;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.agentCronRunSkillUsage.deleteMany();
    await prisma.agentCronRunModelBreakdown.deleteMany();
    await prisma.agentCronRun.deleteMany();
    await prisma.agentToken.deleteMany();
    await prisma.agentCronJob.deleteMany();
    await prisma.agentTool.deleteMany();
    await prisma.agentEnv.deleteMany();
    await prisma.agent.deleteMany();
    cronJobService = new AgentCronJobService(
      prisma,
      FixedClock(new Date("2026-01-15T12:00:00Z")),
    );
    runService = new AgentCronRunService(prisma);
    acctA = (await prisma.account.create({ data: { name: "Account A" } })).id;
    acctB = (await prisma.account.create({ data: { name: "Account B" } })).id;
    service = new RunsSummaryService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  async function seedAgent(accountId: string, name: string) {
    const agent = await prisma.agent.create({ data: { name, accountId } });
    const mk = (cron: string) =>
      cronJobService.create(agent.id, {
        schedule: "0 9 * * *",
        prompt: "p",
        silent: true,
        name: cron,
      });
    const loop = await mk("shipwright-loop");
    const phases = {
      "dev-task": (await mk("shipwright-dev-task")).id,
      review: (await mk("shipwright-review")).id,
    };
    return { id: agent.id, loopId: loop.id, phases };
  }

  async function seedRun(
    agent: Awaited<ReturnType<typeof seedAgent>>,
    command: "dev-task" | "review",
    day: number,
    opts: {
      minutes?: number;
      cost?: number;
      tokens?: number;
      skipped?: boolean;
    } = {},
  ) {
    const startedAt = new Date(Date.UTC(2026, 0, day, 9));
    const run = await runService.create(agent.loopId, agent.id, {
      startedAt,
      skipped: opts.skipped ?? false,
      phaseId: agent.phases[command],
    });
    if (opts.minutes !== undefined) {
      await prisma.agentCronRun.update({
        where: { id: run.id },
        data: {
          completedAt: new Date(startedAt.getTime() + opts.minutes * 60_000),
        },
      });
    }
    if (opts.tokens !== undefined) {
      await prisma.agentCronRunModelBreakdown.create({
        data: {
          cronRunId: run.id,
          model: "m1",
          inputTokens: opts.tokens,
          outputTokens: opts.tokens,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          costUsd: opts.cost ?? 0,
        },
      });
    }
  }

  it("returns per-command runs, cost, tokens and duration for the window", async () => {
    const a = await seedAgent(acctA, "agent-a");
    await seedRun(a, "dev-task", 2, { minutes: 10, cost: 1.5, tokens: 100 });
    await seedRun(a, "dev-task", 3, { minutes: 20, cost: 0.5, tokens: 50 });
    await seedRun(a, "review", 3, { minutes: 5, cost: 0.25, tokens: 10 });

    const s = await service.summary({
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
    });

    const dev = s.byCommand.find((g) => g.command === "shipwright-dev-task");
    expect(dev?.runs).toBe(2);
    expect(dev?.costUsd).toBeCloseTo(2);
    expect(dev?.tokens.input).toBe(150);
    expect(dev?.tokens.total).toBe(300);
    expect(dev?.durationMs).toBe(30 * 60_000);
    const review = s.byCommand.find((g) => g.command === "shipwright-review");
    expect(review?.runs).toBe(1);
    expect(review?.durationMs).toBe(5 * 60_000);
    expect(s.totals.runs).toBe(3);
    expect(s.byAgent).toHaveLength(1);
    expect(s.byDay.map((d) => [d.day, d.runs])).toEqual([
      ["2026-01-02", 1],
      ["2026-01-03", 2],
    ]);
  });

  it("honours accountId", async () => {
    const a = await seedAgent(acctA, "agent-a");
    const b = await seedAgent(acctB, "agent-b");
    await seedRun(a, "dev-task", 2, { minutes: 10, cost: 1, tokens: 10 });
    await seedRun(b, "dev-task", 2, { minutes: 10, cost: 9, tokens: 90 });
    await seedRun(b, "review", 2, { minutes: 10, cost: 9, tokens: 90 });

    const onlyA = await service.summary({ accountId: acctA });
    expect(onlyA.accountId).toBe(acctA);
    expect(onlyA.totals.runs).toBe(1);
    expect(onlyA.totals.costUsd).toBeCloseTo(1);
    expect(onlyA.byAgent.map((g) => g.agentId)).toEqual([a.id]);

    const all = await service.summary({});
    expect(all.accountId).toBeNull();
    expect(all.totals.runs).toBe(3);
  });

  it("bounds runs by startedAt (from inclusive, to exclusive) and leaves skipped ticks out", async () => {
    const a = await seedAgent(acctA, "agent-a");
    await seedRun(a, "dev-task", 1, { minutes: 1 });
    await seedRun(a, "dev-task", 5, { minutes: 1 });
    await seedRun(a, "dev-task", 10, { minutes: 1 });
    await seedRun(a, "dev-task", 6, { skipped: true });

    const s = await service.summary({
      from: "2026-01-05T00:00:00.000Z",
      to: "2026-01-10T00:00:00.000Z",
    });
    expect(s.totals.runs).toBe(1);
    expect(s.byDay.map((d) => d.day)).toEqual(["2026-01-05"]);
  });
});
