/**
 * admin/src/coding/dev-task-adherence-own-account.unit.test.ts
 * An own-account caller never receives another account's runs, through every
 * public adherence entry point (service report, summary, trend, compare,
 * skipped steps, item runs). The cron-run source honours the account where
 * clause the service builds and records every row it serves, so a leak shows
 * up whether or not it reaches the output; the task-store fetchers record the
 * scope each read carried.
 */

import { describe, expect, it } from "bun:test";
import {
  type AccountScope,
  ALL_ACCOUNTS,
  accountScope,
  scopeAccountId,
} from "./account-scope.ts";
import {
  adherenceCompare,
  adherenceItemRuns,
  adherenceSkippedSteps,
  adherenceSummary,
  adherenceTrend,
  DevTaskAdherenceService,
  REQUIRED_STEPS,
} from "./dev-task-adherence.ts";

const FROM = "2026-12-01T00:00:00.000Z";
const TO = "2026-12-08T00:00:00.000Z";
const BASELINE_FROM = "2026-11-24T00:00:00.000Z";
const MINE = "acct-mine";
const OTHER = "acct-other";
const SHARED_ITEM = "T-shared";

interface Row {
  id: string;
  accountId: string;
  itemId: string;
  phase: "dev-task" | "review" | "patch";
  skipped: boolean;
  startedAt: Date;
}

const at = (iso: string, min: number) =>
  new Date(Date.parse(iso) + min * 60_000);

/** Both accounts run every command, in both periods, on the shared item id too. */
function seedRows(): Row[] {
  const rows: Row[] = [];
  for (const accountId of [MINE, OTHER]) {
    for (const phase of ["dev-task", "review", "patch"] as const) {
      for (const [period, start] of [
        ["cur", FROM],
        ["base", BASELINE_FROM],
      ] as const) {
        for (const [n, itemId] of [
          [1, `${accountId}-${phase}-item`],
          [2, SHARED_ITEM],
        ] as const) {
          rows.push({
            id: `${accountId}:${phase}:${period}:${n}`,
            accountId,
            itemId,
            phase,
            skipped: false,
            startedAt: at(start, 60 * n),
          });
        }
      }
    }
    rows.push({
      id: `${accountId}:skip`,
      accountId,
      itemId: SHARED_ITEM,
      phase: "dev-task",
      skipped: true,
      startedAt: at(FROM, 300),
    });
  }
  return rows;
}

function harness() {
  const rows = seedRows();
  const accountOf = new Map(rows.map((r) => [r.id, r.accountId]));
  const served: string[] = [];
  const scopes: AccountScope[] = [];
  const prisma = {
    agentCronRun: {
      findMany: async ({
        where,
      }: {
        where: {
          skipped: boolean;
          phaseCron?: { name: string };
          itemId?: { in: string[] };
          startedAt?: { gte?: Date; lt?: Date };
          cron?: { agent?: { accountId?: string } };
        };
      }) => {
        const acct = where.cron?.agent?.accountId;
        const ids = where.itemId?.in;
        const out = rows
          .filter((r) => r.skipped === where.skipped)
          .filter((r) => `shipwright-${r.phase}` === where.phaseCron?.name)
          .filter((r) => !ids || ids.includes(r.itemId))
          .filter((r) => !acct || r.accountId === acct)
          .filter(
            (r) =>
              (!where.startedAt?.gte || r.startedAt >= where.startedAt.gte) &&
              (!where.startedAt?.lt || r.startedAt < where.startedAt.lt),
          )
          .map((r) => ({
            id: r.id,
            agentId: `agent-${r.accountId}`,
            itemId: r.itemId,
            sessionId: null,
            skipReason: r.skipped ? "no-ready-task" : null,
            contextFingerprint: null,
            commandVariant: null,
            pluginVersion: null,
            startedAt: r.startedAt,
            completedAt: new Date(r.startedAt.getTime() + 300_000),
            turns: null,
            baselineContextTokens: null,
            skillUsage: [],
            modelBreakdown: [],
          }));
        served.push(...out.map((r) => r.id));
        return out;
      },
    },
  };
  const spy =
    <A extends unknown[], R>(result: R) =>
    async (...args: A) => {
      scopes.push(args[args.length - 1] as AccountScope);
      return result;
    };
  const fetchers = {
    getTask: spy(null),
    getPrByNumber: spy(null),
    getVerificationChecks: spy([]),
    getTaskEvents: spy([]),
    getPrById: spy(null),
    getPrEvents: spy([]),
    getReviewPasses: spy([]),
    getAdherenceFacts: spy({ tasks: [], prs: [], checks: [], gateEvents: [] }),
  };
  const service = new DevTaskAdherenceService(
    prisma as never,
    REQUIRED_STEPS,
    fetchers as never,
  );
  const leaked = () => served.filter((id) => accountOf.get(id) !== MINE);
  return { service, served, scopes, leaked };
}

const mine = accountScope(MINE);
const ownScope = (scopes: AccountScope[]) =>
  scopes.every((s) => scopeAccountId(s) === MINE);

describe("own-account scope never reads another account's runs", () => {
  it("detailed report (per-run enrichment)", async () => {
    const h = harness();
    for (const command of ["dev-task", "review", "patch"] as const) {
      const report = await h.service.report(FROM, TO, undefined, command, {
        scope: mine,
      });
      expect(report.runs.length).toBeGreaterThan(0);
      expect(report.runs.some((r) => r.itemId?.startsWith(OTHER))).toBe(false);
    }
    expect(h.served.length).toBeGreaterThan(0);
    expect(h.leaked()).toEqual([]);
    expect(h.scopes.length).toBeGreaterThan(0);
    expect(ownScope(h.scopes)).toBe(true);
  });

  it("detailed report with an item id, and with every item's runs", async () => {
    const h = harness();
    const one = await h.service.report(FROM, TO, undefined, "dev-task", {
      scope: mine,
      itemId: SHARED_ITEM,
    });
    const all = await h.service.report(FROM, TO, undefined, "dev-task", {
      scope: mine,
      allItemRuns: true,
    });
    for (const r of [...(one.itemRuns ?? []), ...(all.itemRuns ?? [])]) {
      expect(r.runId.startsWith(MINE)).toBe(true);
    }
    expect((one.itemRuns ?? []).length).toBeGreaterThan(0);
    expect((all.itemRuns ?? []).length).toBeGreaterThan(0);
    expect(h.leaked()).toEqual([]);
    expect(ownScope(h.scopes)).toBe(true);
  });

  it("bulk report", async () => {
    const h = harness();
    const report = await h.service.report(FROM, TO, undefined, "dev-task", {
      scope: mine,
      bulk: true,
    });
    expect(report.runs.length).toBeGreaterThan(0);
    expect(h.leaked()).toEqual([]);
    expect(ownScope(h.scopes)).toBe(true);
  });

  it("adherenceSummary", async () => {
    const h = harness();
    const out = await adherenceSummary(h.service, {
      from: FROM,
      to: TO,
      scope: mine,
    });
    expect(out.accountId).toBe(MINE);
    expect(h.served.length).toBeGreaterThan(0);
    expect(h.leaked()).toEqual([]);
    expect(ownScope(h.scopes)).toBe(true);
  });

  it("adherenceTrend", async () => {
    const h = harness();
    const out = await adherenceTrend(h.service, {
      from: FROM,
      to: TO,
      scope: mine,
      bucket: "day",
    });
    expect(out.accountId).toBe(MINE);
    expect(h.served.length).toBeGreaterThan(0);
    expect(h.leaked()).toEqual([]);
    expect(ownScope(h.scopes)).toBe(true);
  });

  it("adherenceCompare", async () => {
    const h = harness();
    const out = await adherenceCompare(h.service, {
      from: FROM,
      to: TO,
      baselineFrom: BASELINE_FROM,
      baselineTo: FROM,
      scope: mine,
      minRuns: 1,
    });
    expect(out.accountId).toBe(MINE);
    expect(h.served.length).toBeGreaterThan(0);
    expect(h.leaked()).toEqual([]);
    expect(ownScope(h.scopes)).toBe(true);
  });

  it("adherenceSkippedSteps", async () => {
    const h = harness();
    const out = await adherenceSkippedSteps(h.service, {
      from: FROM,
      to: TO,
      scope: mine,
      limit: 1000,
    });
    expect(out.accountId).toBe(MINE);
    for (const row of out.rows) expect(row.runId.startsWith(MINE)).toBe(true);
    expect(h.served.length).toBeGreaterThan(0);
    expect(h.leaked()).toEqual([]);
    expect(ownScope(h.scopes)).toBe(true);
  });

  it("adherenceItemRuns, for an item id both accounts ran", async () => {
    const h = harness();
    const out = await adherenceItemRuns(h.service, {
      itemId: SHARED_ITEM,
      from: FROM,
      to: TO,
      scope: mine,
    });
    expect(out.accountId).toBe(MINE);
    expect(out.runs.length).toBeGreaterThan(0);
    for (const run of out.runs) expect(run.runId.startsWith(MINE)).toBe(true);
    expect(h.leaked()).toEqual([]);
    expect(ownScope(h.scopes)).toBe(true);
  });

  it("control: ALL_ACCOUNTS does read the other account's runs", async () => {
    const h = harness();
    await adherenceItemRuns(h.service, {
      itemId: SHARED_ITEM,
      from: FROM,
      to: TO,
      scope: ALL_ACCOUNTS,
    });
    await adherenceSummary(h.service, {
      from: FROM,
      to: TO,
      scope: ALL_ACCOUNTS,
    });
    expect(h.leaked().length).toBeGreaterThan(0);
    expect(h.scopes.every((s) => s.kind === "all")).toBe(true);
  });
});
