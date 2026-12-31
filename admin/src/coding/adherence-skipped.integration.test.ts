/**
 * admin/src/coding/adherence-skipped.integration.test.ts
 * The skipped-step rows and the per-item runs (readonly-mcp-server 6.3) over
 * recorded runs in Postgres: the rows match what the row builder makes of the
 * per-run reads, and the repo, command, agent, account and paging
 * options narrow them. The task store is an in-memory double behind the real
 * fetchers.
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
  skippedStepCsvCells,
  skippedStepRows,
} from "./adherence-skipped-rows.ts";
import {
  type AdherenceCommand,
  adherenceItemRuns,
  adherenceSkippedSteps,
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
  id: string;
  accountId: string;
  [k: string]: unknown;
}

/** In-memory task store: tasks by id (with their PR number), nothing else. */
function taskStoreDouble(tasks: Row[]) {
  const fetch = async (input: string): Promise<Response> => {
    const url = new URL(input);
    const acct = url.searchParams.get("accountId");
    const inAcct = (r: Row) => !acct || r.accountId === acct;
    if (url.pathname === "/adherence-facts") {
      // The patch run on A#1: a review-path run that pushed a commit.
      const at = "2026-01-07T09:30:00.000Z";
      return adherenceFactsResponse(url, {
        tasks,
        prs: [{ repo: REPO_A, prNumber: 1, accountId: tasks[0]?.accountId }],
        prRunFacts: [
          {
            repo: REPO_A,
            prNumber: 1,
            lifecycleEvents: [{ method: "patch", at, commitChanged: true }],
            resolvedFindings: [{ at }],
          },
        ],
      });
    }
    const byId = url.pathname.match(/^\/tasks\/([^/]+)$/);
    if (byId) {
      const t = tasks.find((r) => r.id === byId[1] && inAcct(r));
      return t ? Response.json(t) : new Response("{}", { status: 404 });
    }
    if (url.pathname === "/tasks") {
      return Response.json({ tasks: tasks.filter(inAcct), nextCursor: null });
    }
    if (url.pathname === "/prs") {
      return Response.json({ prs: [], nextCursor: null });
    }
    if (url.pathname === "/verification-checks") {
      return Response.json({ checks: [], nextCursor: null });
    }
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

describeOrSkip("adherence skipped steps and item runs (integration)", () => {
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
    return run.id;
  }

  /**
   * Agent x (account A): dev-task T-1 (repo A, PR 11) followed every
   * dispatch; T-2 (repo B, PR 22) skipped them all; a patch run on A#1 that
   * dispatched nothing. Agent y (account A): a second run of T-2 later on.
   * Account B: a dev-task run that skipped everything.
   */
  async function seed() {
    const x = await seedAgent(acctA, "agent-x");
    const y = await seedAgent(acctA, "agent-y");
    const z = await seedAgent(acctB, "agent-z");
    await seedRun(x, "dev-task", "T-1", 5, GOOD);
    const t2 = await seedRun(x, "dev-task", "T-2", 6, []);
    await seedRun(y, "dev-task", "T-2", 8, []);
    await seedRun(x, "patch", `${REPO_A}#1`, 7, []);
    await seedRun(z, "dev-task", "T-9", 5, []);
    const task = (
      id: string,
      repo: string,
      pr: number,
      accountId: string,
    ): Row => ({
      id,
      accountId,
      repo,
      startedAt: null,
      pr,
      prCreatedAt: null,
      ciFixAttempts: null,
      simplifyTotal: null,
    });
    const store = taskStoreDouble([
      task("T-1", REPO_A, 11, acctA),
      task("T-2", REPO_B, 22, acctA),
      task("T-9", REPO_A, 99, acctB),
    ]);
    return {
      x,
      y,
      t2,
      service: new AdherenceService(prisma, undefined, store),
    };
  }

  const win = () => ({ from: FROM, to: TO, scope: ALL_ACCOUNTS });

  it("returns the rows the CSV builder makes from the same per-run reads", async () => {
    const { service } = await seed();
    const page = await adherenceSkippedSteps(service, {
      ...win(),
      scope: scopeFromAccountId(acctA),
      limit: 1000,
    });
    expect(page.total).toBeGreaterThan(0);
    expect(page.nextOffset).toBeNull();
    // The CSV: per command, the per-run rows through the shared builder.
    const csv: (string | number)[][] = [];
    for (const command of ["dev-task", "review", "patch"] as const) {
      const report = await service.report(FROM, TO, undefined, command, {
        allItemRuns: true,
        scope: scopeFromAccountId(acctA),
      });
      for (const r of skippedStepRows(report.itemRuns ?? [])) {
        csv.push(skippedStepCsvCells(r));
      }
    }
    expect(page.rows.map(skippedStepCsvCells)).toEqual(csv);
    // The skipping dev-task runs are in, with their repo and PR.
    const t2 = page.rows.filter((r) => r.repo === REPO_B);
    expect(t2.length).toBeGreaterThan(0);
    expect(t2.every((r) => r.prNumber === 22 && r.command === "dev-task")).toBe(
      true,
    );
    expect(page.rows.some((r) => r.repo === REPO_A && r.prNumber === 11)).toBe(
      false,
    );
    expect(page.rows.every((r) => r.status === "skipped")).toBe(true);
  });

  it("narrows by repo, command and agent, and holds to the account", async () => {
    const { service, y } = await seed();
    const base = { ...win(), scope: accountScope(acctA), limit: 1000 };
    const all = await adherenceSkippedSteps(service, base);
    const byRepo = await adherenceSkippedSteps(service, {
      ...base,
      repo: REPO_A,
    });
    expect(byRepo.rows.length).toBeGreaterThan(0);
    expect(byRepo.rows.every((r) => r.repo === REPO_A)).toBe(true);
    expect(byRepo.total).toBeLessThan(all.total);
    const patch = await adherenceSkippedSteps(service, {
      ...base,
      command: "patch",
    });
    expect(patch.rows.length).toBeGreaterThan(0);
    expect(patch.rows.every((r) => r.command === "patch")).toBe(true);
    const byAgent = await adherenceSkippedSteps(service, {
      ...base,
      agent: y.id,
    });
    expect(byAgent.rows.length).toBeGreaterThan(0);
    expect(byAgent.rows.every((r) => r.runId.length > 0)).toBe(true);
    expect(byAgent.total).toBeLessThan(all.total);
    // Account B's run does not leak into account A.
    const b = await adherenceSkippedSteps(service, {
      ...win(),
      scope: scopeFromAccountId(acctB),
      limit: 1000,
    });
    expect(b.rows.every((r) => r.repo === REPO_A && r.prNumber === 99)).toBe(
      true,
    );
    expect(b.total).toBeGreaterThan(0);
    const every = await adherenceSkippedSteps(service, {
      ...win(),
      limit: 1000,
    });
    expect(every.total).toBe(all.total + b.total);
  });

  it("pages with limit and offset", async () => {
    const { service } = await seed();
    const base = { ...win(), scope: accountScope(acctA) };
    const full = await adherenceSkippedSteps(service, {
      ...base,
      limit: 1000,
    });
    const first = await adherenceSkippedSteps(service, {
      ...base,
      limit: 2,
    });
    expect(first.rows).toEqual(full.rows.slice(0, 2));
    expect(first.total).toBe(full.total);
    expect(first.nextOffset).toBe(2);
    const second = await adherenceSkippedSteps(service, {
      ...base,
      limit: 2,
      offset: 2,
    });
    expect(second.rows).toEqual(full.rows.slice(2, 4));
    const last = await adherenceSkippedSteps(service, {
      ...base,
      limit: 2,
      offset: full.total - 1,
    });
    expect(last.rows).toHaveLength(1);
    expect(last.nextOffset).toBeNull();
    const past = await adherenceSkippedSteps(service, {
      ...base,
      offset: full.total + 10,
    });
    expect(past.rows).toEqual([]);
    expect(past.nextOffset).toBeNull();
  });

  it("returns every run on one task with each step's result and reason", async () => {
    const { service, t2 } = await seed();
    const res = await adherenceItemRuns(service, {
      itemId: "T-2",
      ...win(),
      scope: scopeFromAccountId(acctA),
    });
    expect(res.itemId).toBe("T-2");
    expect(res.runs).toHaveLength(2);
    expect(res.runs.map((r) => r.startedAt)).toEqual([
      "2026-01-06T09:00:00.000Z",
      "2026-01-08T09:00:00.000Z",
    ]);
    expect(res.runs[0].runId).toBe(t2);
    expect(res.runs.every((r) => r.command === "dev-task")).toBe(true);
    expect(res.runs[0].pr).toEqual({ repo: REPO_B, number: 22 });
    const skipped = res.runs[0].steps.filter((s) => s.status === "skipped");
    expect(skipped.length).toBeGreaterThan(0);
    expect(skipped.every((s) => typeof s.reason === "string")).toBe(true);
  });

  it("returns a PR's patch runs and holds an item to its account", async () => {
    const { service } = await seed();
    const patch = await adherenceItemRuns(service, {
      itemId: `${REPO_A}#1`,
      ...win(),
      scope: scopeFromAccountId(acctA),
    });
    expect(patch.runs.map((r) => r.command)).toEqual(["patch"]);
    const other = await adherenceItemRuns(service, {
      itemId: "T-9",
      ...win(),
      scope: scopeFromAccountId(acctA),
    });
    expect(other.runs).toEqual([]);
    const unknown = await adherenceItemRuns(service, {
      scope: ALL_ACCOUNTS,
      itemId: "T-404",
    });
    expect(unknown.runs).toEqual([]);
  });
});
