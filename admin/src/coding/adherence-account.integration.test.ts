/**
 * admin/src/coding/adherence-account.integration.test.ts
 * Account filter and bulk enrichment for AdherenceService
 * (metrics-quality-tab 4.4), against the admin data layer.
 *
 * Two accounts each run dev-task, patch and review against the same item ids.
 * The task store is a counting double: the real task-store fetchers driven
 * through an injected fetch that answers from in-memory rows (narrowed by
 * `?accountId=` the way the task store narrows admin reads) and records every
 * request. No module mocks, no global overrides.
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
import { ALL_ACCOUNTS, scopeFromAccountId } from "./account-scope.ts";
import { adherenceFactsResponse } from "./adherence-facts-double.ts";
import {
  type AdherenceCommand,
  type AdherenceFetchers,
  adherenceSummary,
  AdherenceService,
} from "./adherence.ts";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const FROM = "2026-01-01T00:00:00.000Z";
const TO = "2026-02-01T00:00:00.000Z";
const REPO = "org/shared";

interface Row {
  accountId: string;
  [k: string]: unknown;
}

/** In-memory task store answering the reads the adherence report makes. */
function taskStoreDouble(data: { tasks: Row[]; prs: Row[]; checks: Row[] }) {
  const requests: URL[] = [];
  const inAccount = (url: URL) => (r: Row) => {
    const a = url.searchParams.get("accountId");
    return !a || r.accountId === a;
  };
  const page = (url: URL, key: string, rows: Row[]) => {
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const start = Number(url.searchParams.get("cursor") ?? "0");
    const more = start + limit < rows.length;
    return Response.json({
      [key]: rows.slice(start, start + limit),
      nextCursor: more ? String(start + limit) : null,
    });
  };
  const fetch = async (input: string): Promise<Response> => {
    const url = new URL(input);
    requests.push(url);
    const q = url.searchParams;
    const scoped = inAccount(url);
    const path = decodeURIComponent(url.pathname);
    if (path === "/adherence-facts") return adherenceFactsResponse(url, data);
    const events = path.match(/^\/(tasks|prs)\/(.+)\/events$/);
    if (events) return Response.json({ events: [], nextCursor: null });
    const byId = path.match(/^\/tasks\/(.+)$/);
    if (byId) {
      const t = data.tasks.find((r) => r.id === byId[1] && scoped(r));
      return t ? Response.json(t) : new Response("{}", { status: 404 });
    }
    if (path === "/tasks") {
      return page(url, "tasks", data.tasks.filter(scoped));
    }
    if (path === "/prs") {
      const prs = data.prs.filter(
        (r) =>
          scoped(r) &&
          (!q.get("repo") || r.repo === q.get("repo")) &&
          (!q.get("prNumber") || r.prNumber === Number(q.get("prNumber"))),
      );
      return page(url, "prs", prs);
    }
    if (path === "/verification-checks") {
      const checks = data.checks.filter(
        (r) => scoped(r) && (!q.get("taskId") || r.taskId === q.get("taskId")),
      );
      return page(url, "checks", checks);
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

describeOrSkip(
  "AdherenceService account filter and bulk enrichment (integration)",
  () => {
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

    /** An agent in `accountId` with a loop cron and the three phase crons. */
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
      // Completed: a run with no completedAt and no usage is a lost record.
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

    const devTaskUsage = [
      "general-purpose",
      "shipwright:spec-compliance-reviewer",
      "shipwright:docs-refresher",
    ];

    /**
     * Task-store rows for `n` dev-task items in each account. Account A's tasks
     * carry full proof; account B's same ids carry none, so leaked enrichment
     * would flip step outcomes.
     */
    function storeRows(n: number) {
      const tasks: Row[] = [];
      const prs: Row[] = [];
      const checks: Row[] = [];
      for (let i = 1; i <= n; i++) {
        const id = `T-${i}`;
        tasks.push({
          id,
          accountId: acctA,
          repo: REPO,
          startedAt: "2026-01-02T00:00:00.000Z",
          pr: 100 + i,
          prCreatedAt: "2026-01-03T00:00:00.000Z",
          ciFixAttempts: 0,
          simplifyTotal: 2,
        });
        tasks.push({
          id,
          accountId: acctB,
          repo: REPO,
          startedAt: null,
          pr: null,
          prCreatedAt: null,
          ciFixAttempts: null,
          simplifyTotal: null,
        });
        checks.push({ taskId: id, accountId: acctA, status: "ran_passed" });
        prs.push({
          id: `pr-a-${i}`,
          accountId: acctA,
          repo: REPO,
          prNumber: 100 + i,
          commitsCiFix: 0,
          patchCycles: 1,
          reviewCycles: 1,
          commitSha: "abc",
          reviewState: "approved",
          reviewedCommitSha: "abc",
          agentId: "agent-x",
          consecutiveCiFailureCount: 0,
        });
        prs.push({
          id: `pr-b-${i}`,
          accountId: acctB,
          repo: REPO,
          prNumber: 100 + i,
          commitsCiFix: null,
          patchCycles: 0,
          reviewCycles: 0,
          commitSha: null,
          reviewState: "pending",
          reviewedCommitSha: null,
          agentId: null,
          consecutiveCiFailureCount: null,
        });
      }
      return { tasks, prs, checks };
    }

    /**
     * Runs for `n` items in each account. Same item ids in both accounts by
     * default (so leaked enrichment would show); `distinct` offsets account
     * B's ids so the two accounts' runs never merge into one logical run.
     */
    async function seedBothAccounts(n: number, distinct = false) {
      const a = await seedAgent(acctA, "agent-a");
      const b = await seedAgent(acctB, "agent-b");
      for (let i = 1; i <= n; i++) {
        for (const agent of [a, b]) {
          const k = distinct && agent === b ? i + 50 : i;
          await seedRun(
            agent,
            "dev-task",
            `T-${k}`,
            2 + (i % 20),
            devTaskUsage,
          );
          await seedRun(agent, "patch", `${REPO}#${100 + k}`, 3, ["fixer"]);
          await seedRun(agent, "review", `${REPO}#${100 + k}`, 4, [
            "shipwright:code-reviewer",
          ]);
        }
      }
      return { a, b };
    }

    const service = (fetchers: AdherenceFetchers) =>
      new AdherenceService(prisma, undefined, fetchers);

    it("an account filter keeps another account's runs out of the run query, for every command", async () => {
      const { a, b } = await seedBothAccounts(2, true);
      const svc = service({});
      for (const command of ["dev-task", "patch", "review"] as const) {
        const scoped = await svc.report(FROM, TO, undefined, command, {
          scope: scopeFromAccountId(acctA),
        });
        expect(scoped.runs.map((r) => r.agentId)).toEqual([a.id, a.id]);
        const other = await svc.report(FROM, TO, undefined, command, {
          scope: scopeFromAccountId(acctB),
        });
        expect(other.runs.map((r) => r.agentId)).toEqual([b.id, b.id]);
        // No filter: both accounts, as before.
        const all = await svc.report(FROM, TO, undefined, command, {
          scope: ALL_ACCOUNTS,
        });
        expect(all.runs).toHaveLength(4);
      }
      // An account with no agents reports nothing.
      const empty = await prisma.account.create({ data: { name: "Empty" } });
      const none = await svc.report(FROM, TO, undefined, "dev-task", {
        scope: scopeFromAccountId(empty.id),
      });
      expect(none.counts.totalRuns).toBe(0);
    });

    it("an account filter narrows every per-run task-store read to the account", async () => {
      await seedBothAccounts(2);
      const store = taskStoreDouble(storeRows(2));
      const report = await service(store.fetchers).report(
        FROM,
        TO,
        undefined,
        "dev-task",
        { scope: scopeFromAccountId(acctA) },
      );
      expect(store.requests.length).toBeGreaterThan(0);
      for (const url of store.requests) {
        expect(url.searchParams.get("accountId")).toBe(acctA);
      }
      // Account A's proof, not account B's: every enrichment step ran.
      expect(report.overall.adherentRuns).toBe(2);
      for (const step of ["6", "8", "9", "9b"]) {
        const s = report.overall.steps.find((x) => x.stepNumber === step);
        expect([step, s?.ran, s?.skipped]).toEqual([step, 2, 0]);
      }
    });

    it("without an account filter the per-run reads carry no accountId (unchanged default)", async () => {
      await seedBothAccounts(1);
      const store = taskStoreDouble(storeRows(1));
      await service(store.fetchers).report(FROM, TO, undefined, undefined, {
        scope: ALL_ACCOUNTS,
      });
      expect(store.requests.length).toBeGreaterThan(0);
      for (const url of store.requests) {
        expect(url.searchParams.has("accountId")).toBe(false);
      }
    });

    it("bulk enrichment makes the same task-store requests for 1 run as for 12 (counting double)", async () => {
      const counts: Record<string, number[]> = {};
      for (const n of [1, 12]) {
        await prisma.agentCronRunSkillUsage.deleteMany();
        await prisma.agentCronRun.deleteMany();
        await prisma.agentCronJob.deleteMany();
        await prisma.agent.deleteMany();
        await seedBothAccounts(n);
        for (const command of ["dev-task", "patch", "review"] as const) {
          const store = taskStoreDouble(storeRows(n));
          const report = await service(store.fetchers).report(
            FROM,
            TO,
            undefined,
            command,
            { scope: scopeFromAccountId(acctA), bulk: true },
          );
          expect(report.counts.taskBearingRuns).toBe(n);
          for (const url of store.requests) {
            expect(url.searchParams.get("accountId")).toBe(acctA);
          }
          counts[command] = [...(counts[command] ?? []), store.requests.length];
        }
      }
      for (const command of ["dev-task", "patch", "review"]) {
        const [one, twelve] = counts[command] as number[];
        expect([command, twelve]).toEqual([command, one]);
        // One facts walk: a tasks page then a PRs page.
        expect(one).toBe(2);
      }
    });

    it("per-run enrichment grows with run count where bulk does not (contrast)", async () => {
      await seedBothAccounts(12);
      const perRun = taskStoreDouble(storeRows(12));
      await service(perRun.fetchers).report(FROM, TO, undefined, "dev-task", {
        scope: scopeFromAccountId(acctA),
      });
      expect(perRun.requests.length).toBeGreaterThan(12);
    });

    it("bulk enrichment scores every step the same as per-run enrichment", async () => {
      await seedBothAccounts(3);
      for (const command of ["dev-task", "patch", "review"] as const) {
        for (const accountId of [acctA, acctB, undefined]) {
          const perRun = await service(
            taskStoreDouble(storeRows(3)).fetchers,
          ).report(FROM, TO, undefined, command, {
            scope: scopeFromAccountId(accountId),
          });
          const bulk = await service(
            taskStoreDouble(storeRows(3)).fetchers,
          ).report(FROM, TO, undefined, command, {
            scope: scopeFromAccountId(accountId),
            bulk: true,
          });
          const strip = (r: typeof perRun) => ({
            counts: r.counts,
            runs: r.runs.map((x) => ({
              runId: x.runId,
              // Bulk reads also keep the reason text (for the period
              // comparison); the scoring is what must match.
              steps: x.steps.map(({ reason: _reason, ...s }) => s),
              adherent: x.adherent,
              missingSteps: x.missingSteps,
            })),
            overall: r.overall,
            byVariant: r.byVariant,
            byCommandVariant: r.byCommandVariant,
          });
          expect(strip(bulk)).toEqual(strip(perRun));
        }
      }
    });

    it("bulk mode skips the per-run gate and review-pass reads and omits those sections", async () => {
      await seedBothAccounts(2);
      const store = taskStoreDouble(storeRows(2));
      let posted = 0;
      const svc = service({
        ...store.fetchers,
        getReviewPasses: async () => {
          posted++;
          return [];
        },
      });
      const devTask = await svc.report(FROM, TO, undefined, "dev-task", {
        scope: scopeFromAccountId(acctA),
        bulk: true,
      });
      const review = await svc.report(FROM, TO, undefined, "review", {
        scope: scopeFromAccountId(acctA),
        bulk: true,
      });
      expect(devTask.gate).toBeUndefined();
      expect(review.gate).toBeUndefined();
      expect(review.postedComments).toBeUndefined();
      expect(posted).toBe(0);
      expect(store.requests.some((u) => u.pathname.endsWith("/events"))).toBe(
        false,
      );
    });

    it("bulk mode degrades to unmeasured enrichment when the facts read fails", async () => {
      await seedBothAccounts(1);
      const report = await service({
        getAdherenceFacts: async () => {
          throw new Error("task-store down");
        },
      }).report(FROM, TO, undefined, "dev-task", {
        scope: scopeFromAccountId(acctA),
        bulk: true,
      });
      const step8 = report.overall.steps.find((s) => s.stepNumber === "8");
      expect(step8?.ran).toBe(0);
      expect(step8?.skipped).toBe(0);
      expect(report.counts.taskBearingRuns).toBe(1);
    });

    it("the summary for one account counts only that account's runs and proof, with no run rows (two accounts)", async () => {
      await seedBothAccounts(2, true);
      const store = taskStoreDouble(storeRows(2));
      const svc = service(store.fetchers);
      const a = await adherenceSummary(svc, {
        from: FROM,
        to: TO,
        scope: scopeFromAccountId(acctA),
      });
      const b = await adherenceSummary(svc, {
        from: FROM,
        to: TO,
        scope: scopeFromAccountId(acctB),
      });
      expect(a.accountId).toBe(acctA);
      expect(a.commands.map((c) => c.command)).toEqual([
        "dev-task",
        "review",
        "patch",
      ]);
      // Each account has two runs per command; neither sees the other's.
      for (const c of [...a.commands, ...b.commands]) expect(c.runs).toBe(2);
      // Account A's tasks carry full proof, account B's none: the enrichment
      // steps are followed for A and not for B.
      const devTask = (s: typeof a) =>
        s.commands.find((c) => c.command === "dev-task");
      for (const step of ["6", "8", "9", "9b"]) {
        const inA = devTask(a)?.steps.find((s) => s.stepNumber === step);
        const inB = devTask(b)?.steps.find((s) => s.stepNumber === step);
        expect([step, inA?.followed]).toEqual([step, 2]);
        expect([step, inB?.followed]).toEqual([step, 0]);
      }
      expect(devTask(a)?.adherentRuns).toBe(2);
      // Counts only: no run id or item id survives.
      expect(JSON.stringify([a, b])).not.toContain("T-1");
      expect(JSON.stringify([a, b])).not.toContain("runId");
      // Every task-store read was narrowed to the requested account.
      for (const url of store.requests) {
        expect([acctA, acctB]).toContain(
          url.searchParams.get("accountId") as string,
        );
      }
      // Both accounts together: the unscoped summary sees all four runs.
      const all = await adherenceSummary(service({}), {
        scope: ALL_ACCOUNTS,
        from: FROM,
        to: TO,
      });
      expect(all.accountId).toBeNull();
      for (const c of all.commands) expect(c.runs).toBe(4);
    });
  },
);
