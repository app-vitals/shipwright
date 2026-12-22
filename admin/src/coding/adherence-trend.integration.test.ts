/**
 * admin/src/coding/adherence-trend.integration.test.ts
 * The adherence trend (readonly-mcp-server 6.1) over recorded runs: weekly
 * buckets with the right rates, and the repo, command, agent and account
 * filters narrowing the counts. The task store is an in-memory double behind
 * the real fetchers (it carries the dev-task repo).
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
  adherenceTrend,
  AdherenceService,
} from "./adherence.ts";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const FROM = "2026-01-01T00:00:00.000Z";
const TO = "2026-02-01T00:00:00.000Z";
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

describeOrSkip("adherenceTrend (integration)", () => {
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
  ) {
    const run = await runService.create(agent.loopId, agent.id, {
      startedAt: new Date(Date.UTC(2026, 0, day, 9)),
      skipped: false,
      phaseId: agent.phases[command],
      itemId,
    });
    await prisma.agentCronRun.update({
      where: { id: run.id },
      data: { completedAt: new Date(Date.UTC(2026, 0, day, 10)) },
    });
    for (const name of usage) {
      await prisma.agentCronRunSkillUsage.create({
        data: { cronRunId: run.id, kind: "agent", name, invocations: 1 },
      });
    }
  }

  /**
   * Week 1 (Mon 2026-01-05): three adherent dev-task runs (two by `x`, one by
   * `y`). Week 2 (Mon 2026-01-12): `x` has one adherent run and one that
   * skipped every dispatch (repo B). Plus one patch run in each repo, and an
   * account-B run that must not leak into account A.
   */
  async function seed() {
    const x = await seedAgent(acctA, "agent-x");
    const y = await seedAgent(acctA, "agent-y");
    const z = await seedAgent(acctB, "agent-z");
    await seedRun(x, "dev-task", "T-1", 5, GOOD);
    await seedRun(x, "dev-task", "T-2", 6, GOOD);
    await seedRun(y, "dev-task", "T-3", 7, GOOD);
    await seedRun(x, "dev-task", "T-4", 13, GOOD);
    await seedRun(x, "dev-task", "T-5", 14, []);
    await seedRun(x, "patch", `${REPO_A}#1`, 6, ["fixer"]);
    await seedRun(x, "patch", `${REPO_B}#2`, 13, ["fixer"]);
    await seedRun(z, "dev-task", "T-9", 5, []);
    const task = (id: string, repo: string, accountId: string): Row => ({
      id,
      accountId,
      repo,
      startedAt: null,
      pr: null,
      prCreatedAt: null,
      ciFixAttempts: null,
      simplifyTotal: null,
    });
    const store = taskStoreDouble({
      tasks: [
        task("T-1", REPO_A, acctA),
        task("T-2", REPO_A, acctA),
        task("T-3", REPO_A, acctA),
        task("T-4", REPO_A, acctA),
        task("T-5", REPO_B, acctA),
        task("T-9", REPO_A, acctB),
      ],
    });
    return {
      x,
      y,
      service: new AdherenceService(prisma, undefined, store),
    };
  }

  const devTask = (t: Awaited<ReturnType<typeof adherenceTrend>>) =>
    t.commands.find((c) => c.command === "dev-task");

  it("returns two weekly buckets, week 2 with the lower dev-task rate", async () => {
    const { service } = await seed();
    const t = await adherenceTrend(service, {
      from: FROM,
      to: TO,
      scope: scopeFromAccountId(acctA),
    });
    expect(t.commands.map((c) => c.command)).toEqual([
      "dev-task",
      "review",
      "patch",
    ]);
    expect(
      devTask(t)?.buckets.map((b) => [
        b.bucketStart,
        b.runs,
        b.adherentRuns,
        b.rate,
      ]),
    ).toEqual([
      ["2026-01-05", 3, 3, 1],
      ["2026-01-12", 2, 1, 0.5],
    ]);
    const week2 = devTask(t)?.buckets[1];
    const skipped = week2?.steps.filter((s) => s.skipped > 0) ?? [];
    expect(skipped.length).toBeGreaterThan(0);
    for (const s of week2?.steps ?? []) {
      expect(s.followed + s.skipped + s.unmeasured).toBe(2);
    }
    expect(t.commands.find((c) => c.command === "review")?.buckets).toEqual([]);
  });

  it("buckets by day", async () => {
    const { service } = await seed();
    const t = await adherenceTrend(service, {
      from: FROM,
      to: TO,
      scope: scopeFromAccountId(acctA),
      bucket: "day",
      command: "dev-task",
    });
    expect(devTask(t)?.buckets.map((b) => b.bucketStart)).toEqual([
      "2026-01-05",
      "2026-01-06",
      "2026-01-07",
      "2026-01-13",
      "2026-01-14",
    ]);
  });

  it("narrows by repo", async () => {
    const { service } = await seed();
    const win = { from: FROM, to: TO, scope: accountScope(acctA) };
    const b = await adherenceTrend(service, {
      ...win,
      repo: REPO_B,
    });
    expect(
      devTask(b)?.buckets.map((x) => [x.bucketStart, x.runs, x.rate]),
    ).toEqual([["2026-01-12", 1, 0]]);
    // Patch runs carry their repo in the PR ref.
    expect(
      b.commands
        .find((c) => c.command === "patch")
        ?.buckets.map((x) => x.bucketStart),
    ).toEqual(["2026-01-12"]);
    const a = await adherenceTrend(service, {
      ...win,
      repo: REPO_A,
    });
    expect(devTask(a)?.buckets.map((x) => [x.runs, x.rate])).toEqual([
      [3, 1],
      [1, 1],
    ]);
    expect(
      a.commands
        .find((c) => c.command === "patch")
        ?.buckets.map((x) => x.bucketStart),
    ).toEqual(["2026-01-05"]);
  });

  it("narrows by command and by agent", async () => {
    const { service, y } = await seed();
    const win = { from: FROM, to: TO, scope: accountScope(acctA) };
    const only = await adherenceTrend(service, {
      ...win,
      command: "patch",
    });
    expect(only.commands.map((c) => c.command)).toEqual(["patch"]);
    expect(only.commands[0].buckets.map((b) => b.runs)).toEqual([1, 1]);
    const byAgent = await adherenceTrend(service, {
      ...win,
      agent: y.id,
    });
    expect(
      devTask(byAgent)?.buckets.map((b) => [b.bucketStart, b.runs]),
    ).toEqual([["2026-01-05", 1]]);
    expect(
      byAgent.commands.find((c) => c.command === "patch")?.buckets,
    ).toEqual([]);
  });

  it("holds the read to the account, and omitting it reads every account", async () => {
    const { service } = await seed();
    const win = { from: FROM, to: TO, scope: ALL_ACCOUNTS };
    const b = await adherenceTrend(service, {
      ...win,
      scope: scopeFromAccountId(acctB),
    });
    expect(devTask(b)?.buckets.map((x) => [x.runs, x.adherentRuns])).toEqual([
      [1, 0],
    ]);
    const all = await adherenceTrend(service, win);
    expect(devTask(all)?.buckets[0].runs).toBe(4);
  });
});
