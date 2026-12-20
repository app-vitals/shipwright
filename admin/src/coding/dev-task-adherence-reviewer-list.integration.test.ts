/**
 * admin/src/coding/dev-task-adherence-reviewer-list.integration.test.ts
 * Review step 7 judged against the reviewer list in force when the review ran
 * (adherence-reasons 3.5): detailed report, per-item rows and the bulk path,
 * over an in-memory cron-run source and injected task-store fetchers.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS } from "./account-scope.ts";
import {
  type AdherenceReportOptions,
  adherenceSummary,
  DevTaskAdherenceService,
  REQUIRED_STEPS,
} from "./dev-task-adherence.ts";

interface Row {
  id: string;
  agentId: string;
  accountId: string;
  itemId: string | null;
  skipped: boolean;
  skipReason: string | null;
  startedAt: Date;
  completedAt: Date | null;
  sessionId?: string | null;
  skillUsage: { kind: string; name: string; invocations: number }[];
}

const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000);
const CODE = "shipwright:code-reviewer";
const SEC = "x:security-reviewer";
const NEW = "x:new-reviewer";
const agent = (name: string) => ({ kind: "agent", name, invocations: 1 });
const ITEM = "o/r#7";

const row = (
  id: string,
  itemId: string | null,
  min: number,
  skillUsage: Row["skillUsage"],
  o: Partial<Row> = {},
): Row => ({
  id,
  agentId: "agent-a",
  accountId: "acct-1",
  itemId,
  skipped: false,
  skipReason: null,
  startedAt: at(min),
  completedAt: at(min + 5),
  skillUsage,
  ...o,
});

function makeService(rows: Row[], fetchers: object = {}) {
  const prisma = {
    agentCronRun: {
      findMany: async ({
        where,
      }: {
        where: {
          skipped: boolean;
          phaseCron?: { name: string };
          itemId?: { in: string[] };
          cron?: { agent?: { accountId?: string } };
        };
      }) => {
        const ids = where.itemId?.in;
        const acct = where.cron?.agent?.accountId;
        // Every row here is a review run.
        return rows
          .filter((r) => r.skipped === where.skipped)
          .filter(
            (r) =>
              !where.phaseCron || where.phaseCron.name === "shipwright-review",
          )
          .filter((r) => !ids || (r.itemId !== null && ids.includes(r.itemId)))
          .filter((r) => !acct || r.accountId === acct)
          .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
      },
    },
  };
  return new DevTaskAdherenceService(prisma as never, REQUIRED_STEPS, fetchers);
}

const gate = (outcome: string, extra: object = {}, atMin = 3) => ({
  field: "gate",
  method: "recordGate",
  at: at(atMin).toISOString(),
  newValue: JSON.stringify({
    phase: "review",
    outcome,
    missing: [],
    mode: "report",
    ...extra,
  }),
});

/** A completed review on the PR record, so step 11b reads ran. */
const PR = {
  id: "pr-rec-7",
  reviewState: "approved",
  reviewedCommitSha: "abc",
  agentId: "agent-a",
};

/** Fetchers serving the same gate events to the detailed and the bulk reads. */
function fetchersFor(
  events: ReturnType<typeof gate>[],
  configured: string,
  counter?: { gateEventReads: number; factReads: number },
) {
  return {
    getReviewSubagentType: async () => configured,
    getPrByNumber: async () => PR,
    getPrById: async (id: string) =>
      id === "pr-rec-7" ? { repo: "o/r", prNumber: 7 } : null,
    getPrEvents: async () => events,
    getAdherenceFacts: async () => {
      if (counter) counter.factReads++;
      return {
        tasks: [],
        prs: [{ ...PR, repo: "o/r", prNumber: 7 }],
        checks: [],
        gateEvents: events.map((e) => ({ ...e, repo: "o/r", prNumber: 7 })),
      };
    },
  };
}

const step7 = (r: { steps: { stepNumber: string; status: string }[] }) =>
  r.steps.find((s) => s.stepNumber === "7")?.status;

const review = (
  svc: DevTaskAdherenceService,
  opts: Partial<AdherenceReportOptions> = {},
) =>
  svc.report(undefined, undefined, undefined, "review", {
    scope: ALL_ACCOUNTS,
    ...opts,
  });

describe("review against the list in force when it ran", () => {
  it("a recorded pass still reads ran after a type is added to the list", async () => {
    const svc = makeService(
      [row("r1", ITEM, 0, [agent(CODE)])],
      fetchersFor([gate("pass", { runId: "r1" })], `${CODE},${NEW}`),
    );
    const report = await review(svc);
    expect(step7(report.runs[0])).toBe("ran");
    expect(report.counts.notJudgedRuns).toBe(0);
    expect(report.overall.adherentRuns).toBe(1);
  });

  it("a recorded miss reads skipped with exactly the recorded types", async () => {
    const svc = makeService(
      [row("r1", ITEM, 0, [agent(CODE)])],
      fetchersFor(
        [gate("miss", { runId: "r1", missing: [SEC] })],
        `${CODE},${NEW},x:other`,
      ),
    );
    const report = await review(svc);
    expect(step7(report.runs[0])).toBe("skipped");
    expect(report.runs[0].missingReviewerTypes).toEqual([SEC]);
  });

  it("two passes of one PR: a type missing on one and dispatched in the other reads ran", async () => {
    const svc = makeService(
      [
        row("r1", ITEM, 0, [agent(CODE)], { sessionId: "s1" }),
        row("r2", ITEM, 30, [agent(CODE), agent(SEC)], { sessionId: "s2" }),
      ],
      fetchersFor(
        [
          gate("miss", { runId: "r1", missing: [SEC] }),
          gate("pass", { runId: "r2" }, 33),
        ],
        `${CODE},${SEC},${NEW}`,
      ),
    );
    const report = await review(svc);
    expect(report.runs).toHaveLength(1);
    expect(step7(report.runs[0])).toBe("ran");
  });

  it("an event with another run's id is not matched to this run", async () => {
    const svc = makeService(
      [row("r1", ITEM, 0, [agent(CODE)])],
      fetchersFor([gate("pass", { runId: "other" })], `${CODE},${NEW}`),
    );
    const report = await review(svc);
    expect(step7(report.runs[0])).toBe("unmeasured");
  });

  it("no record: all current types ran, none dispatched skipped, some unmeasured and not judged", async () => {
    const run = async (usage: Row["skillUsage"]) =>
      review(
        makeService(
          [row("r1", ITEM, 0, usage)],
          fetchersFor([], `${CODE},${NEW}`),
        ),
      );
    const all = await run([agent(CODE), agent(NEW)]);
    expect(step7(all.runs[0])).toBe("ran");
    const noneRan = await run([{ kind: "skill", name: "x", invocations: 1 }]);
    expect(step7(noneRan.runs[0])).toBe("skipped");
    const some = await run([agent(CODE)]);
    expect(step7(some.runs[0])).toBe("unmeasured");
    expect(some.counts.notJudgedRuns).toBe(1);
    expect(some.overall.runs).toBe(0);
    expect(some.overall.adherentRuns).toBe(0);
  });

  it("a failed gate read falls back to the no-record rule", async () => {
    const svc = makeService([row("r1", ITEM, 0, [agent(CODE)])], {
      ...fetchersFor([], `${CODE},${NEW}`),
      getPrEvents: async () => {
        throw new Error("down");
      },
    });
    expect(step7((await review(svc)).runs[0])).toBe("unmeasured");
  });

  it("per-item rows judge each run on its own and show the reason when unmeasured", async () => {
    const svc = makeService(
      [
        row("r1", ITEM, 0, [agent(CODE)], { sessionId: "s1" }),
        row("r2", ITEM, 30, [agent(CODE)], { sessionId: "s2" }),
      ],
      fetchersFor([gate("pass", { runId: "r1" })], `${CODE},${NEW}`),
    );
    const report = await review(svc, { itemId: ITEM });
    const [first, second] = report.itemRuns ?? [];
    const s7 = (r: typeof first) => r.steps.find((s) => s.stepNumber === "7");
    expect(first.runId).toBe("r1");
    expect(s7(first)?.status).toBe("ran");
    expect(s7(second)).toMatchObject({
      status: "unmeasured",
      reason: "reviewer list at the time is not known",
    });
  });

  it("leaves dev-task and patch results unchanged", async () => {
    const rows = [row("r1", "T-1", 0, [agent("general-purpose")])];
    const a = makeService(rows, fetchersFor([], CODE));
    const b = makeService(rows, {});
    for (const command of ["dev-task", "patch"] as const) {
      const x = await a.report(undefined, undefined, undefined, command, {
        scope: ALL_ACCOUNTS,
      });
      const y = await b.report(undefined, undefined, undefined, command, {
        scope: ALL_ACCOUNTS,
      });
      expect(x.overall.steps).toEqual(y.overall.steps);
      expect(x.counts).toEqual(y.counts);
    }
  });
});

describe("bulk path and summary", () => {
  const fixtures: [string, Row[], ReturnType<typeof gate>[], string][] = [
    [
      "recorded pass",
      [row("r1", ITEM, 0, [agent(CODE)])],
      [gate("pass", { runId: "r1" })],
      `${CODE},${NEW}`,
    ],
    [
      "recorded miss",
      [row("r1", ITEM, 0, [agent(CODE)])],
      [gate("miss", { runId: "r1", missing: [SEC] })],
      `${CODE},${NEW}`,
    ],
    [
      "no record, partial",
      [row("r1", ITEM, 0, [agent(CODE)])],
      [],
      `${CODE},${NEW}`,
    ],
  ];

  for (const [name, rows, events, configured] of fixtures) {
    it(`summary and detailed report agree: ${name}`, async () => {
      const svc = makeService(rows, fetchersFor(events, configured));
      const detailed = await review(svc);
      const bulk = await review(svc, { bulk: true });
      const summary = (
        await adherenceSummary(svc, { scope: ALL_ACCOUNTS })
      ).commands.find((c) => c.command === "review");
      const d = detailed.overall.steps.find((s) => s.stepNumber === "7");
      const b = bulk.overall.steps.find((s) => s.stepNumber === "7");
      expect(b).toEqual(d);
      const s = summary?.steps.find((x) => x.stepNumber === "7");
      expect(s?.followed).toBe(d?.ran ?? 0);
      expect(s?.skipped).toBe(d?.skipped ?? 0);
      expect(summary?.notJudgedRuns).toBe(detailed.counts.notJudgedRuns);
      expect(summary?.runs).toBe(detailed.overall.runs);
      expect(summary?.adherentRuns).toBe(detailed.overall.adherentRuns);
    });
  }

  it("reads the facts once per summary, however many runs", async () => {
    const counter = { gateEventReads: 0, factReads: 0 };
    const many = Array.from({ length: 30 }, (_, i) =>
      row(`r${i}`, `o/r#${i + 100}`, i * 10, [agent(CODE)]),
    );
    const svc = makeService(
      many,
      fetchersFor([gate("pass", { runId: "r1" })], CODE, counter),
    );
    await adherenceSummary(svc, { scope: ALL_ACCOUNTS });
    expect(counter.factReads).toBe(1);
  });

  it("a read without gate events (route missing) uses the no-record rule and flags nothing else", async () => {
    const f = fetchersFor([], `${CODE},${NEW}`);
    const svc = makeService([row("r1", ITEM, 0, [agent(CODE)])], {
      ...f,
      getAdherenceFacts: async () => ({
        tasks: [],
        prs: [],
        checks: [],
      }),
    });
    const summary = await adherenceSummary(svc, { scope: ALL_ACCOUNTS });
    const r = summary.commands.find((c) => c.command === "review");
    expect(r?.notJudgedRuns).toBe(1);
  });

  it("a failed facts read still returns the summary", async () => {
    const svc = makeService([row("r1", ITEM, 0, [agent(CODE)])], {
      ...fetchersFor([], `${CODE},${NEW}`),
      getAdherenceFacts: async () => {
        throw new Error("task store down");
      },
    });
    const summary = await adherenceSummary(svc, { scope: ALL_ACCOUNTS });
    expect(summary.commands).toHaveLength(3);
  });

  it("marks the summary truncated when the facts read was capped", async () => {
    const f = fetchersFor([], CODE);
    const svc = makeService([row("r1", ITEM, 0, [agent(CODE)])], {
      ...f,
      getAdherenceFacts: async () => ({
        tasks: [],
        prs: [],
        checks: [],
        gateEvents: [],
        truncated: true,
      }),
    });
    expect(
      (await adherenceSummary(svc, { scope: ALL_ACCOUNTS })).truncated,
    ).toBe(true);
  });
});
