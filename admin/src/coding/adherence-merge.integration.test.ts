/**
 * admin/src/coding/adherence-merge.integration.test.ts
 * Command adherence report for `command: "merge"`: real AdherenceService with
 * an in-memory cron-run source and injected task-store fetchers. Merge steps
 * are all self-reported on the closing-message event of the PR record.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS } from "./account-scope.ts";
import { AdherenceService, MERGE_REQUIRED_STEPS } from "./adherence.ts";

const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000);

interface Row {
  id: string;
  agentId: string;
  accountId: string;
  itemId: string | null;
  commandVariant: string | null;
  skipped: boolean;
  skipReason: string | null;
  startedAt: Date;
  completedAt: Date | null;
  phase: string;
  skillUsage: { kind: string; name: string; invocations: number }[];
}

const row = (
  id: string,
  itemId: string | null,
  min: number,
  commandVariant: string | null = null,
): Row => ({
  id,
  agentId: "agent-a",
  accountId: "acct-1",
  itemId,
  commandVariant,
  skipped: false,
  skipReason: null,
  startedAt: at(min),
  completedAt: at(min + 5),
  phase: "merge",
  skillUsage: [],
});

function makeService(rows: Row[], fetchers: object = {}) {
  const prisma = {
    agentCronRun: {
      findMany: async ({
        where,
      }: {
        where: { skipped: boolean; phaseCron?: { name: string } };
      }) =>
        rows
          .filter((r) => r.skipped === where.skipped)
          .filter(
            (r) =>
              !where.phaseCron ||
              where.phaseCron.name === `shipwright-${r.phase}`,
          )
          .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime()),
    },
  };
  return new AdherenceService(prisma as never, MERGE_REQUIRED_STEPS, fetchers);
}

const closing = (runId: string, message: string, extra: object = {}) => ({
  field: "closingMessage",
  method: "recordClosingMessage",
  at: at(4).toISOString(),
  newValue: JSON.stringify({ runId, phase: "merge", message, ...extra }),
});

const fetchers = (events: object[]) => ({
  getPrById: async () => ({ repo: "o/r", prNumber: 7 }),
  getPrByNumber: async () => ({ id: "pr-rec-7", commitsCiFix: null }),
  getPrEvents: async () => events,
});

describe("merge command adherence report", () => {
  it("scores per-step ran / skipped / unmeasured with variants and an A/B verdict", async () => {
    const svc = makeService(
      [row("m1", "o/r#7", 1, "default"), row("m2", "o/r#8", 20, "alternate")],
      fetchers([
        closing("m1", "MERGED", {
          stepsRan: [
            { step: "3b", result: "squash merged" },
            { step: "4", result: "CI green" },
          ],
          statedReasons: [{ step: "3c", reason: "task record already merged" }],
        }),
      ]),
    );
    const report = await svc.report(undefined, undefined, undefined, "merge", {
      scope: ALL_ACCOUNTS,
    });
    expect(report.command).toBe("merge");
    expect(report.counts.taskBearingRuns).toBe(2);
    expect(report.overall.steps.map((s) => s.stepNumber)).toEqual(
      MERGE_REQUIRED_STEPS.map((s) => s.stepNumber),
    );
    const step = (n: string) =>
      report.overall.steps.find((s) => s.stepNumber === n);
    // m1 stated 3b and 4; m2 (no closing event) states nothing.
    expect(step("3b")).toMatchObject({ ran: 1, skipped: 0, measured: true });
    expect(step("4")).toMatchObject({ ran: 1, skipped: 0, measured: true });
    // No line anywhere: unmeasured (never skipped), so no rate.
    expect(step("1a")).toMatchObject({ ran: 0, skipped: 0, rate: null });
    expect(report.byCommandVariant.map((c) => c.commandVariant).sort()).toEqual(
      ["alternate", "default"],
    );
    expect(report.byVariant).toBeDefined();
    expect(report.abVerdict).toBeDefined();
  });

  it("only reads the shipwright-merge phase", async () => {
    const other = { ...row("p1", "o/r#9", 3), phase: "patch" };
    const svc = makeService([row("m1", "o/r#7", 1), other], fetchers([]));
    const report = await svc.report(undefined, undefined, undefined, "merge", {
      scope: ALL_ACCOUNTS,
    });
    expect(report.runs.map((r) => r.itemId)).toEqual(["o/r#7"]);
  });

  it("an item-runs read carries the merge closing message", async () => {
    const svc = makeService(
      [row("m1", "o/r#7", 1)],
      fetchers([closing("m1", "merge done")]),
    );
    const r = (
      await svc.report(undefined, undefined, undefined, "merge", {
        scope: ALL_ACCOUNTS,
        itemId: "pr-rec-7",
      })
    ).itemRuns?.[0];
    expect(r?.command).toBe("merge");
    expect(r?.closingMessage).toBe("merge done");
  });
});
