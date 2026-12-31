/**
 * admin/src/coding/adherence.integration.test.ts
 * Integration test for AdherenceService against the admin data layer.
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
import { ALL_ACCOUNTS } from "./account-scope.ts";
import { AdherenceService } from "./adherence.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("AdherenceService (integration)", () => {
  let prisma: PrismaClient;
  let cronJobService: AgentCronJobService;
  let runService: AgentCronRunService;
  let service: AdherenceService;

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
    service = new AdherenceService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  async function seedRun(
    agentId: string,
    cronId: string,
    phaseId: string,
    opts: {
      itemId: string | null;
      sessionId?: string;
      commandVariant?: string;
      startedAt: string;
      skipped?: boolean;
      usage: { name: string; invocations: number }[];
      completedAt?: string;
      turns?: number;
      baselineContextTokens?: number;
    },
  ): Promise<void> {
    const run = await runService.create(cronId, agentId, {
      startedAt: new Date(opts.startedAt),
      skipped: opts.skipped ?? false,
      phaseId,
      itemId: opts.itemId,
      commandVariant: opts.commandVariant,
    });
    await prisma.agentCronRun.update({
      where: { id: run.id },
      data: {
        completedAt: new Date(opts.completedAt ?? opts.startedAt),
        turns: opts.turns ?? null,
        baselineContextTokens: opts.baselineContextTokens ?? null,
        sessionId: opts.sessionId ?? null,
      },
    });
    for (const u of opts.usage) {
      await prisma.agentCronRunSkillUsage.create({
        data: {
          cronRunId: run.id,
          kind: "agent",
          name: u.name,
          invocations: u.invocations,
        },
      });
    }
  }

  it("flags skipped-dispatch runs, passes adherent runs, ignores other phases and skipped runs", async () => {
    const agent = await prisma.agent.create({
      data: { name: "A", account: { create: { name: "Test Account" } } },
    });
    const mk = (name: string) =>
      cronJobService.create(agent.id, {
        schedule: "0 9 * * *",
        prompt: "p",
        silent: true,
        name,
      });
    const loop = await mk("shipwright-loop");
    const devTask = await mk("shipwright-dev-task");
    const review = await mk("shipwright-review");

    await seedRun(agent.id, loop.id, devTask.id, {
      itemId: "VRW-1.1",
      startedAt: "2026-01-10T09:00:00Z",
      usage: [{ name: "shipwright:researcher", invocations: 1 }],
    });
    await seedRun(agent.id, loop.id, devTask.id, {
      itemId: "OK-1.1",
      startedAt: "2026-01-11T09:00:00Z",
      usage: [
        { name: "general-purpose", invocations: 2 },
        { name: "shipwright:docs-refresher", invocations: 1 },
      ],
    });
    // Excluded: wrong phase, skipped tick, outside window.
    await seedRun(agent.id, loop.id, review.id, {
      itemId: "R-1",
      startedAt: "2026-01-11T10:00:00Z",
      usage: [],
    });
    await seedRun(agent.id, loop.id, devTask.id, {
      itemId: "SK-1",
      startedAt: "2026-01-11T11:00:00Z",
      skipped: true,
      usage: [],
    });
    await seedRun(agent.id, loop.id, devTask.id, {
      itemId: "OLD-1",
      startedAt: "2025-12-01T09:00:00Z",
      usage: [],
    });

    // Silent tick: non-skipped, no work item. Excluded from rates.
    await seedRun(agent.id, loop.id, devTask.id, {
      itemId: null,
      commandVariant: "alternate",
      startedAt: "2026-01-12T09:00:00Z",
      usage: [],
    });

    const report = await service.report(
      "2026-01-01T00:00:00Z",
      "2026-02-01T00:00:00Z",
      undefined,
      undefined,
      { scope: ALL_ACCOUNTS },
    );

    expect(report.runs.map((r) => r.itemId)).toEqual([
      "VRW-1.1",
      "OK-1.1",
      null,
    ]);
    expect(report.counts).toEqual({
      totalRuns: 3,
      taskBearingRuns: 2,
      silentTicks: 1,
      mixedTasks: 0,
      notJudgedRuns: 0,
    });
    const [bad, good] = report.runs;
    expect(bad?.adherent).toBe(false);
    expect(bad?.missingSteps).toEqual(expect.arrayContaining(["5", "6.5"]));
    expect(good?.adherent).toBe(true);
    expect(report.overall.runs).toBe(2);
    expect(report.overall.adherentRuns).toBe(1);
    expect(report.overall.steps.find((s) => s.stepNumber === "5")?.rate).toBe(
      0.5,
    );
    expect(report.disclaimer).toContain("started, not that it was done well");
  });

  it("counts a stalled-then-resumed item once with combined dispatches (SPL-2.8)", async () => {
    const agent = await prisma.agent.create({
      data: { name: "A", account: { create: { name: "Test Account" } } },
    });
    const cron = await cronJobService.create(agent.id, {
      schedule: "0 9 * * *",
      prompt: "p",
      silent: true,
      name: "shipwright-dev-task",
    });
    await seedRun(agent.id, cron.id, cron.id, {
      itemId: "SPL-2.8",
      startedAt: "2026-01-10T09:00:00Z",
      usage: [{ name: "shipwright:researcher", invocations: 1 }],
    });
    await seedRun(agent.id, cron.id, cron.id, {
      itemId: "SPL-2.8",
      startedAt: "2026-01-10T11:00:00Z",
      usage: [{ name: "general-purpose", invocations: 2 }],
    });
    const report = await service.report(
      undefined,
      undefined,
      undefined,
      undefined,
      { scope: ALL_ACCOUNTS },
    );
    expect(report.counts.taskBearingRuns).toBe(1);
    expect(
      report.runs[0]?.steps.find((s) => s.stepNumber === "5")?.status,
    ).toBe("ran");
  });
  it("scores patch runs by phase: shipwright-patch cron only, grouped by commandVariant (DTA-9.2)", async () => {
    const agent = await prisma.agent.create({
      data: { name: "A", account: { create: { name: "Test Account" } } },
    });
    const mk = (name: string) =>
      cronJobService.create(agent.id, {
        schedule: "0 9 * * *",
        prompt: "p",
        silent: true,
        name,
      });
    const loop = await mk("shipwright-loop");
    const patch = await mk("shipwright-patch");
    const devTask = await mk("shipwright-dev-task");

    // 20 task-bearing patch runs, one with a fix dispatch (5%).
    for (let i = 0; i < 20; i++) {
      await seedRun(agent.id, loop.id, patch.id, {
        itemId: `o/r#${i + 1}`,
        commandVariant: i % 2 ? "alternate" : "default",
        startedAt: `2026-01-10T${String(i).padStart(2, "0")}:00:00Z`,
        usage: i === 4 ? [{ name: "general-purpose", invocations: 1 }] : [],
      });
    }
    // Resumed run: dispatch lives on the earlier row, the push on the later;
    // counted once. The shared session is what makes them one patch run: rows
    // of different (or no) sessions are scored apart, so this 5b would read
    // skipped for the later row, never ran on the earlier row's dispatch.
    await seedRun(agent.id, loop.id, patch.id, {
      itemId: "o/r#21",
      sessionId: "s21",
      startedAt: "2026-01-11T01:00:00Z",
      usage: [{ name: "general-purpose", invocations: 1 }],
    });
    await seedRun(agent.id, loop.id, patch.id, {
      itemId: "o/r#21",
      sessionId: "s21",
      startedAt: "2026-01-11T02:00:00Z",
      usage: [],
    });
    // Silent tick, other phase, skipped: excluded from rates / the query.
    await seedRun(agent.id, loop.id, patch.id, {
      itemId: null,
      startedAt: "2026-01-11T03:00:00Z",
      usage: [],
    });
    await seedRun(agent.id, loop.id, devTask.id, {
      itemId: "DT-1",
      startedAt: "2026-01-11T04:00:00Z",
      usage: [{ name: "general-purpose", invocations: 1 }],
    });
    await seedRun(agent.id, loop.id, patch.id, {
      itemId: "o/r#99",
      skipped: true,
      startedAt: "2026-01-11T05:00:00Z",
      usage: [],
    });

    // Every PR's run was on the review path and pushed a commit.
    const pushed = (prNumber: number, at: string) => ({
      repo: "o/r",
      prNumber,
      lifecycleEvents: [
        {
          method: "patch" as const,
          at,
          claimPhase: null,
          commitChanged: true,
          ciFailureChanged: false,
        },
      ],
      resolvedFindings: [{ at }],
    });
    const facts = [
      ...Array.from({ length: 20 }, (_, i) =>
        pushed(i + 1, `2026-01-10T${String(i).padStart(2, "0")}:00:00Z`),
      ),
      pushed(21, "2026-01-11T02:00:00Z"),
    ];
    const patchService = new AdherenceService(prisma, undefined, {
      getAdherenceFacts: async ({ prRefs }) => ({
        tasks: [],
        prs: [],
        checks: [],
        prRunFacts: facts.filter((f) =>
          prRefs?.includes(`${f.repo}#${f.prNumber}`),
        ),
      }),
    });
    const report = await patchService.report(
      "2026-01-01T00:00:00Z",
      "2026-02-01T00:00:00Z",
      undefined,
      "patch",
      { scope: ALL_ACCOUNTS },
    );
    expect(report.command).toBe("patch");
    expect(report.counts).toEqual({
      totalRuns: 22,
      taskBearingRuns: 21,
      silentTicks: 1,
      mixedTasks: 0,
      mixedPrs: 0,
      notJudgedRuns: 0,
    });
    const five = (s: {
      steps: { stepNumber: string; ran: number; skipped: number }[];
    }) => s.steps.find((x) => x.stepNumber === "5b");
    expect(five(report.overall)).toMatchObject({ ran: 2, skipped: 19 });
    expect(report.byCommandVariant.map((c) => c.commandVariant)).toEqual([
      "alternate",
      "default",
      null,
    ]);
    // Default selector is still dev-task, unchanged.
    const dev = await service.report(
      undefined,
      undefined,
      undefined,
      undefined,
      { scope: ALL_ACCOUNTS },
    );
    expect("command" in dev).toBe(false);
    expect(dev.runs.map((r) => r.itemId)).toEqual(["DT-1"]);
  });

  it("scores review runs by phase: shipwright-review cron only, grouped by commandVariant (DTA-10.2)", async () => {
    const agent = await prisma.agent.create({
      data: { name: "A", account: { create: { name: "Test Account" } } },
    });
    const mk = (name: string) =>
      cronJobService.create(agent.id, {
        schedule: "0 9 * * *",
        prompt: "p",
        silent: true,
        name,
      });
    const loop = await mk("shipwright-loop");
    const review = await mk("shipwright-review");
    const patch = await mk("shipwright-patch");

    // 20 review runs, 2 with a reviewer dispatch (10%).
    for (let i = 0; i < 20; i++) {
      await seedRun(agent.id, loop.id, review.id, {
        itemId: `o/r#${i + 1}`,
        commandVariant: i % 2 ? "alternate" : "default",
        startedAt: `2026-01-10T${String(i).padStart(2, "0")}:00:00Z`,
        usage:
          i === 3 || i === 8
            ? [{ name: "shipwright:code-reviewer", invocations: 1 }]
            : [],
      });
    }
    await seedRun(agent.id, loop.id, review.id, {
      itemId: null,
      startedAt: "2026-01-11T03:00:00Z",
      usage: [],
    });
    await seedRun(agent.id, loop.id, patch.id, {
      itemId: "o/r#50",
      startedAt: "2026-01-11T04:00:00Z",
      usage: [{ name: "general-purpose", invocations: 1 }],
    });

    const report = await service.report(
      "2026-01-01T00:00:00Z",
      "2026-02-01T00:00:00Z",
      undefined,
      "review",
      { scope: ALL_ACCOUNTS },
    );
    expect(report.command).toBe("review");
    expect(report.counts).toMatchObject({
      totalRuns: 21,
      taskBearingRuns: 20,
      silentTicks: 1,
    });
    expect(
      report.overall.steps.find((x) => x.stepNumber === "7"),
    ).toMatchObject({ ran: 2, skipped: 18 });
    expect(report.byCommandVariant.map((c) => c.commandVariant)).toEqual([
      "alternate",
      "default",
    ]);
  });

  it("reports mean turns, duration and context per arm across the three commands (PAE-3.1)", async () => {
    const agent = await prisma.agent.create({
      data: { name: "A", account: { create: { name: "Test Account" } } },
    });
    const mk = (name: string) =>
      cronJobService.create(agent.id, {
        schedule: "0 9 * * *",
        prompt: "p",
        silent: true,
        name,
      });
    const loop = await mk("shipwright-loop");
    const phases = {
      "dev-task": await mk("shipwright-dev-task"),
      patch: await mk("shipwright-patch"),
      review: await mk("shipwright-review"),
    };
    for (const [command, phase] of Object.entries(phases)) {
      await seedRun(agent.id, loop.id, phase.id, {
        itemId: `${command}-1`,
        commandVariant: "default",
        startedAt: "2026-01-10T00:00:00Z",
        completedAt: "2026-01-10T00:10:00Z",
        turns: 10,
        baselineContextTokens: 1000,
        usage: [],
      });
      // Stalled then resumed: turns/duration sum, baseline stays the first row's.
      await seedRun(agent.id, loop.id, phase.id, {
        itemId: `${command}-2`,
        commandVariant: "alternate",
        startedAt: "2026-01-10T01:00:00Z",
        completedAt: "2026-01-10T01:05:00Z",
        turns: 4,
        baselineContextTokens: 800,
        usage: [],
      });
      await seedRun(agent.id, loop.id, phase.id, {
        itemId: `${command}-2`,
        commandVariant: "alternate",
        startedAt: "2026-01-10T02:00:00Z",
        completedAt: "2026-01-10T02:15:00Z",
        turns: 6,
        usage: [],
      });
    }
    for (const command of ["dev-task", "patch", "review"] as const) {
      const report = await service.report(
        "2026-01-01T00:00:00Z",
        "2026-02-01T00:00:00Z",
        undefined,
        command,
        { scope: ALL_ACCOUNTS },
      );
      const arm = (v: string) =>
        report.byCommandVariant.find((c) => c.commandVariant === v)?.effort;
      expect(arm("default")).toEqual({
        turns: { n: 1, missing: 0, mean: 10 },
        durationMs: { n: 1, missing: 0, mean: 600_000 },
        contextTokens: { n: 1, missing: 0, mean: 1000 },
      });
      expect(arm("alternate")).toEqual({
        turns: { n: 1, missing: 0, mean: 10 },
        durationMs: { n: 1, missing: 0, mean: 1_200_000 },
        contextTokens: { n: 1, missing: 0, mean: 800 },
      });
      expect(report.overall.effort.turns).toEqual({
        n: 2,
        missing: 0,
        mean: 10,
      });
    }
  });
  it("reports an A/B verdict over a seeded two-arm trial for every command", async () => {
    const agent = await prisma.agent.create({
      data: { name: "A", account: { create: { name: "Test Account" } } },
    });
    const mk = (name: string) =>
      cronJobService.create(agent.id, {
        schedule: "0 9 * * *",
        prompt: "p",
        silent: true,
        name,
      });
    const loop = await mk("shipwright-loop");
    const phases = {
      "dev-task": await mk("shipwright-dev-task"),
      patch: await mk("shipwright-patch"),
      review: await mk("shipwright-review"),
    };
    // default: 20 runs; alternate: 19 (one short of the gate) then 20.
    const seed = async (
      command: keyof typeof phases,
      arm: "default" | "alternate",
      count: number,
      from = 0,
    ) => {
      for (let i = from; i < from + count; i++) {
        await seedRun(agent.id, loop.id, phases[command].id, {
          itemId: `${command}-${arm}-${i}`,
          commandVariant: arm,
          startedAt: "2026-01-10T00:00:00Z",
          completedAt: "2026-01-10T00:10:00Z",
          turns: 10 + (i % 3),
          baselineContextTokens: 1000 + i,
          usage: [],
        });
      }
    };
    for (const command of ["dev-task", "patch", "review"] as const) {
      await seed(command, "default", 20);
      await seed(command, "alternate", 19);
    }
    const run = (command: "dev-task" | "patch" | "review") =>
      service.report(
        "2026-01-01T00:00:00Z",
        "2026-02-01T00:00:00Z",
        undefined,
        command,
        { scope: ALL_ACCOUNTS },
      );
    for (const command of ["dev-task", "patch", "review"] as const) {
      const v = (await run(command)).abVerdict;
      expect(v.defaultRuns).toBe(20);
      expect(v.alternateRuns).toBe(19);
      for (const m of Object.values(v.metrics)) {
        expect(m.verdict).toBe("insufficient-data");
      }
    }
    for (const command of ["dev-task", "patch", "review"] as const) {
      await seed(command, "alternate", 1, 19);
      const v = (await run(command)).abVerdict;
      expect(v.alternateRuns).toBe(20);
      expect(v.metrics.turns.verdict).toBe("no-regression-detected-within-MDE");
      expect(v.metrics.turns.mde).not.toBeNull();
      expect(v.metrics.turns.summary).not.toContain("unchanged");
    }
  });
});
