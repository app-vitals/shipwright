/**
 * admin/src/coding/adherence-compare.integration.test.ts
 * The adherence period comparison (readonly-mcp-server 6.2) over recorded
 * runs: the step with the largest change first with its reasons by source,
 * the drop showing only in its repo's split, and the minimum-runs guard. The
 * task store is an in-memory double behind the real fetchers (it carries the
 * dev-task repo and the stored skip reasons).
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
import {
  ALL_ACCOUNTS,
  accountScope,
  scopeFromAccountId,
} from "./account-scope.ts";
import { adherenceFactsResponse } from "./adherence-facts-double.ts";
import {
  type AdherenceCommand,
  adherenceCompare,
  AdherenceService,
} from "./adherence.ts";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

/** The period compared; its default baseline is 2026-01-01 to 2026-01-15. */
const FROM = "2026-01-15T00:00:00.000Z";
const TO = "2026-01-29T00:00:00.000Z";
const REPO_A = "org/a";
const REPO_B = "org/b";

interface Row {
  accountId: string;
  [k: string]: unknown;
}

/** In-memory task store answering the bulk facts reads. */
function taskStoreDouble(data: { tasks: Row[] }) {
  const fetch = async (input: string): Promise<Response> => {
    const url = new URL(input);
    const acct = url.searchParams.get("accountId");
    const inAcct = (r: Row) => !acct || r.accountId === acct;
    const page = (key: string, rows: Row[]) =>
      Response.json({ [key]: rows, nextCursor: null });
    if (url.pathname === "/adherence-facts") {
      return adherenceFactsResponse(url, data);
    }
    if (url.pathname === "/tasks") {
      return page("tasks", data.tasks.filter(inAcct));
    }
    if (url.pathname === "/prs") return page("prs", []);
    if (url.pathname === "/verification-checks") return page("checks", []);
    return new Response("{}", { status: 404 });
  };
  return createTaskStoreFetchers({
    url: "http://task-store.test",
    adminToken: "tok",
    fetch,
  });
}

const GOOD = [
  "general-purpose",
  "shipwright:spec-compliance-reviewer",
  "shipwright:docs-refresher",
];

describeOrSkip("adherenceCompare (integration)", () => {
  let prisma: PrismaClient;
  let cronJobService: AgentCronJobService;
  let runService: AgentCronRunService;
  let acctA: string;
  let acctB: string;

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
    const phases: Record<AdherenceCommand, string> = {
      "dev-task": (await mk("shipwright-dev-task")).id,
      patch: (await mk("shipwright-patch")).id,
      merge: (await mk("shipwright-merge")).id,
      review: (await mk("shipwright-review")).id,
    };
    return { id: agent.id, loopId: loop.id, phases };
  }

  async function seedRun(
    agent: Awaited<ReturnType<typeof seedAgent>>,
    command: AdherenceCommand,
    itemId: string,
    day: number,
    usage: string[],
    pluginVersion: string | null = null,
  ) {
    const run = await runService.create(agent.loopId, agent.id, {
      startedAt: new Date(Date.UTC(2026, 0, day, 9)),
      skipped: false,
      phaseId: agent.phases[command],
      itemId,
    });
    await prisma.agentCronRun.update({
      where: { id: run.id },
      data: {
        completedAt: new Date(Date.UTC(2026, 0, day, 10)),
        pluginVersion,
      },
    });
    for (const name of usage) {
      await prisma.agentCronRunSkillUsage.create({
        data: { cronRunId: run.id, kind: "agent", name, invocations: 1 },
      });
    }
  }

  /**
   * Baseline (2026-01-01 to 2026-01-15): four adherent dev-task runs in each
   * repo, plugin 1.2.0. Current (2026-01-15 to 2026-01-29): five adherent
   * runs in repo A (1.2.0); in repo B (1.3.0) two adherent runs, two that
   * skipped only the docs refresh with a recorded docsSkipReason (still
   * adherent) and two that skipped every dispatch (task blocked). Plus an account-B run that must not leak.
   */
  async function seed() {
    const x = await seedAgent(acctA, "agent-x");
    const y = await seedAgent(acctA, "agent-y");
    const z = await seedAgent(acctB, "agent-z");
    const tasks: Row[] = [];
    let n = 0;
    const add = async (
      agent: Awaited<ReturnType<typeof seedAgent>>,
      day: number,
      repo: string,
      usage: string[],
      pluginVersion: string,
      extra: Partial<Row> = {},
    ) => {
      const id = `T-${++n}`;
      await seedRun(agent, "dev-task", id, day, usage, pluginVersion);
      tasks.push({
        id,
        accountId: agent === z ? acctB : acctA,
        repo,
        startedAt: null,
        pr: null,
        prCreatedAt: null,
        ciFixAttempts: null,
        simplifyTotal: null,
        ...extra,
      });
    };
    for (let d = 2; d < 6; d++) {
      await add(x, d, REPO_A, GOOD, "1.2.0");
      await add(y, d, REPO_B, GOOD, "1.2.0");
    }
    for (let d = 16; d < 21; d++) await add(x, d, REPO_A, GOOD, "1.2.0");
    await add(y, 16, REPO_B, GOOD, "1.3.0");
    await add(y, 17, REPO_B, GOOD, "1.3.0");
    for (const d of [18, 19]) {
      await add(y, d, REPO_B, GOOD.slice(0, 2), "1.3.0", {
        docsSkipReason: "no user-facing change",
      });
    }
    for (const d of [20, 21]) {
      await add(y, d, REPO_B, [], "1.3.0", {
        blockedReason: "waiting on credentials",
      });
    }
    await add(z, 20, REPO_A, [], "1.3.0");
    return {
      x,
      y,
      service: new AdherenceService(
        prisma,
        undefined,
        taskStoreDouble({ tasks }),
      ),
    };
  }

  const win = (accountId: string) => ({
    from: FROM,
    to: TO,
    scope: accountScope(accountId),
    minRuns: 4,
  });

  it("names the step with the largest change first, with its reasons by source", async () => {
    const { service } = await seed();
    const c = await adherenceCompare(service, win(acctA));
    expect(c.enoughData).toBe(true);
    expect([c.current.runs, c.current.adherentRuns]).toEqual([11, 9]);
    expect([c.baseline.runs, c.baseline.rate]).toEqual([8, 1]);
    expect(c.baseline.from).toBe("2026-01-01T00:00:00.000Z");
    expect(c.change.runs).toBe(3);
    expect(c.change.rate).toBeCloseTo(9 / 11 - 1, 10);
    const top = c.steps?.[0];
    expect(top?.stepNumber).toBe("8.5");
    expect(top?.current.skipped).toBe(4);
    expect(top?.contribution).toBeCloseTo(4 / 11, 10);
    const contributions = (c.steps ?? []).map((s) => s.contribution);
    expect(contributions).toEqual([...contributions].sort((a, b) => b - a));
    expect(top?.reasons?.bySource).toEqual([
      {
        source: "docs-skip",
        count: 2,
        reasons: [{ reason: "no user-facing change", count: 2 }],
      },
      {
        source: "task-blocked",
        count: 2,
        reasons: [{ reason: "blocked: waiting on credentials", count: 2 }],
      },
    ]);
    expect(top?.reasons?.noReason).toBe(0);
    expect(top?.reasons?.noReasonShare).toBe(0);
    expect(top?.reasons?.examples.map((e) => e.repo)).toEqual(
      Array(4).fill(REPO_B),
    );
  });

  it("shows the drop in the repo it sits in and not elsewhere", async () => {
    const { service, x, y } = await seed();
    const c = await adherenceCompare(service, win(acctA));
    const byRepo = c.splits?.byRepo ?? [];
    expect(byRepo.map((r) => r.key)).toEqual([REPO_B, REPO_A]);
    expect(byRepo[0].current).toEqual({
      runs: 6,
      adherentRuns: 4,
      rate: 4 / 6,
    });
    expect(byRepo[0].rateChange).toBeCloseTo(-1 / 3, 10);
    expect(byRepo[1].rateChange).toBe(0);
    expect(c.splits?.byAgent.map((r) => [r.key, r.rateChange === 0])).toEqual([
      [y.id, false],
      [x.id, true],
    ]);
    expect(
      c.splits?.byPluginVersion.map((r) => [
        r.key,
        r.current.runs,
        r.baseline.runs,
      ]),
    ).toEqual([
      ["1.2.0", 5, 8],
      ["1.3.0", 6, 0],
    ]);
  });

  it("narrows by repo and agent, and holds the read to the account", async () => {
    const { service, x } = await seed();
    const a = await adherenceCompare(service, {
      ...win(acctA),
      repo: REPO_A,
    });
    expect([a.current.runs, a.baseline.runs, a.change.rate]).toEqual([5, 4, 0]);
    expect(a.steps?.every((s) => s.contribution === 0)).toBe(true);
    const ax = await adherenceCompare(service, {
      ...win(acctA),
      agent: x.id,
    });
    expect([ax.current.runs, ax.baseline.runs]).toEqual([5, 4]);
    const b = await adherenceCompare(service, {
      ...win(acctB),
      minRuns: 1,
    });
    expect([b.current.runs, b.baseline.runs, b.enoughData]).toEqual([
      1,
      0,
      false,
    ]);
  });

  it("returns enoughData false with the counts under the default minimum", async () => {
    const { service } = await seed();
    const c = await adherenceCompare(service, {
      from: FROM,
      to: TO,
      scope: scopeFromAccountId(acctA),
      repo: REPO_A,
    });
    expect(c.minRuns).toBe(20);
    expect(c.enoughData).toBe(false);
    expect([c.current.runs, c.baseline.runs]).toEqual([5, 4]);
    expect(c.steps).toBeUndefined();
    expect(c.splits).toBeUndefined();
  });
});
