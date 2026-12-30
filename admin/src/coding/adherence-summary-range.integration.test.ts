/**
 * admin/src/coding/adherence-summary-range.integration.test.ts
 * The adherence summary over long ranges (30 and 90 days) with several
 * thousand recorded runs: it answers, and its database and task-store reads
 * do not grow with the run count. Counting doubles for both reads.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import {
  AgentCronJobService,
  createAdminPrismaClient,
  FixedClock,
} from "@app-vitals/agent-admin/services";
import { ALL_ACCOUNTS, accountScope } from "./account-scope.ts";
import { adherenceFactsResponse } from "./adherence-facts-double.ts";
import {
  type AdherenceCommand,
  adherenceSummary,
  AdherenceService,
} from "./adherence.ts";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "org/shared";
const DAY = 86_400_000;
const TO = new Date("2026-04-01T00:00:00.000Z");
const iso = (daysBefore: number) =>
  new Date(TO.getTime() - daysBefore * DAY).toISOString();

type Row = Record<string, unknown>;

/** In-memory task store answering the bulk facts reads; records requests. */
function taskStoreDouble(data: { tasks: Row[]; prs: Row[]; checks: Row[] }) {
  const requests: URL[] = [];
  const page = (url: URL, key: string, rows: Row[]) => {
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const start = Number(url.searchParams.get("cursor") ?? "0");
    return Response.json({
      [key]: rows.slice(start, start + limit),
      nextCursor: start + limit < rows.length ? String(start + limit) : null,
    });
  };
  const fetch = async (input: string): Promise<Response> => {
    const url = new URL(input);
    requests.push(url);
    if (url.pathname === "/adherence-facts") {
      return adherenceFactsResponse(url, data);
    }
    if (url.pathname === "/tasks") return page(url, "tasks", data.tasks);
    if (url.pathname === "/prs") return page(url, "prs", data.prs);
    if (url.pathname === "/verification-checks") {
      return page(url, "checks", data.checks);
    }
    return new Response("{}", { status: 404 });
  };
  const fetchers = createTaskStoreFetchers({
    url: "http://task-store.test",
    adminToken: "tok",
    fetch,
  });
  return { requests, fetchers };
}

/** Counts every top-level model call (findMany, count, ...) on the client. */
function countingPrisma(prisma: PrismaClient) {
  const calls: string[] = [];
  const wrapModel = (model: string, target: object) =>
    new Proxy(target, {
      get(t, op: string) {
        const v = Reflect.get(t, op);
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          calls.push(`${model}.${op}`);
          return v.apply(t, args);
        };
      },
    });
  const client = new Proxy(prisma, {
    get(t, prop: string) {
      const v = Reflect.get(t, prop);
      if (typeof v === "object" && v !== null && !prop.startsWith("$")) {
        return wrapModel(prop, v);
      }
      if (typeof v === "function" && prop.startsWith("$")) {
        return (...args: unknown[]) => {
          calls.push(prop);
          return v.apply(t, args);
        };
      }
      return v;
    },
  }) as PrismaClient;
  return { client, calls };
}

describeOrSkip("adherence summary over long ranges (integration)", () => {
  let prisma: PrismaClient;
  let accountId: string;
  let phases: Record<AdherenceCommand, string>;
  let agentId: string;
  let loopId: string;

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
    accountId = (await prisma.account.create({ data: { name: "A" } })).id;
    const jobs = new AgentCronJobService(
      prisma,
      FixedClock(new Date("2026-03-01T00:00:00Z")),
    );
    const agent = await prisma.agent.create({
      data: { name: "agent", accountId },
    });
    agentId = agent.id;
    const mk = async (name: string) =>
      (
        await jobs.create(agent.id, {
          schedule: "0 9 * * *",
          prompt: "p",
          silent: true,
          name,
        })
      ).id;
    loopId = await mk("shipwright-loop");
    phases = {
      "dev-task": await mk("shipwright-dev-task"),
      patch: await mk("shipwright-patch"),
      merge: await mk("shipwright-merge"),
      review: await mk("shipwright-review"),
    };
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  /** `n` task-bearing runs per command spread over `days` days. */
  async function seed(n: number, days: number) {
    const runs: Record<string, unknown>[] = [];
    const usage: Record<string, unknown>[] = [];
    const models: Record<string, unknown>[] = [];
    const tasks: Row[] = [];
    const prs: Row[] = [];
    const checks: Row[] = [];
    for (let i = 1; i <= n; i++) {
      tasks.push({
        id: `T-${i}`,
        accountId,
        repo: REPO,
        startedAt: iso(days),
        pr: 1000 + i,
        prCreatedAt: iso(days),
        ciFixAttempts: 0,
        simplifyTotal: 2,
      });
      checks.push({ taskId: `T-${i}`, accountId, status: "ran_passed" });
      prs.push({
        id: `pr-${i}`,
        accountId,
        repo: REPO,
        prNumber: 1000 + i,
        patchCycles: 1,
        reviewCycles: 1,
        commitSha: "abc",
        reviewState: "approved",
        reviewedCommitSha: "abc",
      });
      for (const command of ["dev-task", "patch", "review"] as const) {
        const id = `${command}-${i}`;
        runs.push({
          id,
          cronId: loopId,
          agentId,
          phaseId: phases[command],
          startedAt: new Date(TO.getTime() - ((i % days) + 0.5) * DAY),
          skipped: false,
          itemId: command === "dev-task" ? `T-${i}` : `${REPO}#${1000 + i}`,
          turns: 10,
        });
        for (const name of [
          "general-purpose",
          "shipwright:spec-compliance-reviewer",
          "shipwright:docs-refresher",
          // Without it a review run's step 7 is unmeasured and it is not judged.
          ...(command === "review" ? ["shipwright:code-reviewer"] : []),
        ]) {
          usage.push({ cronRunId: id, kind: "agent", name, invocations: 1 });
        }
        models.push({
          cronRunId: id,
          model: "m",
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0.1,
        });
      }
    }
    await prisma.agentCronRun.createMany({ data: runs as never });
    await prisma.agentCronRunSkillUsage.createMany({ data: usage as never });
    await prisma.agentCronRunModelBreakdown.createMany({
      data: models as never,
    });
    return { tasks, prs, checks };
  }

  const window = (days: number) => ({
    from: iso(days),
    to: TO.toISOString(),
    scope: accountScope(accountId),
  });

  async function measure(n: number, days: number) {
    const facts = await seed(n, days);
    const store = taskStoreDouble(facts);
    const db = countingPrisma(prisma);
    const svc = new AdherenceService(db.client, undefined, store.fetchers);
    const started = performance.now();
    const summary = await adherenceSummary(svc, window(days));
    const ms = performance.now() - started;
    return { summary, db: db.calls, store: store.requests.length, ms };
  }

  it("answers a 30-day window of several thousand runs in one pass, reading each fact once", async () => {
    const r = await measure(3000, 30);
    expect(r.summary.commands.map((c) => c.runs)).toEqual([3000, 3000, 3000]);
    expect(r.summary.commands[0]?.adherentRuns).toBe(3000);
    // The three commands share one facts walk: 3 task pages then 3 PR pages
    // at 1000 rows a page, once - not once per command.
    expect(r.store).toBe(6);
    expect(r.ms).toBeLessThan(10_000);
  }, 120_000);

  it("answers the 90-day range over the same recorded data", async () => {
    const facts = await seed(3000, 30);
    const store = taskStoreDouble(facts);
    const svc = new AdherenceService(prisma, undefined, store.fetchers);
    const wide = await adherenceSummary(svc, window(90));
    expect(wide.commands.map((c) => c.runs)).toEqual([3000, 3000, 3000]);
    expect(wide.truncated).toBeUndefined();
    expect(new Date(wide.from as string).getTime()).toBe(
      TO.getTime() - 90 * DAY,
    );
  }, 120_000);

  it("database and task-store reads do not grow with the number of runs", async () => {
    const small = await measure(10, 30);
    await reset();
    const large = await measure(3000, 30);
    // One run query per command (each with a bounded relation read), however
    // many runs: no per-run query.
    expect(large.db).toEqual(small.db);
    expect(large.db.length).toBe(3);
    // One facts walk: a tasks page then a PRs page; larger data adds pages
    // of 1000 rows, never per-run reads.
    expect(small.store).toBe(2);
    expect(large.store).toBeLessThanOrEqual(8);
  }, 240_000);

  it("the detailed report (no options) still carries cost and per-run rows", async () => {
    await seed(5, 30);
    const svc = new AdherenceService(prisma, undefined, {});
    const report = await svc.report(
      iso(30),
      TO.toISOString(),
      undefined,
      undefined,
      { scope: ALL_ACCOUNTS },
    );
    expect(report.runs).toHaveLength(5);
    expect(report.overall.cost.totalCostUsd).toBeGreaterThan(0);
    expect(report.gate).toBeDefined();
  });

  async function reset() {
    await prisma.agentCronRunSkillUsage.deleteMany();
    await prisma.agentCronRunModelBreakdown.deleteMany();
    await prisma.agentCronRun.deleteMany();
  }
});
