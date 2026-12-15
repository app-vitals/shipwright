/**
 * admin/src/coding/dev-task-adherence-item-runs.integration.test.ts
 * Per-item run rows on the detailed adherence report (adherence-reasons 3.1).
 * Real DevTaskAdherenceService with an in-memory cron-run source (honouring
 * the where clause the service builds) and injected task-store fetchers.
 */

import { describe, expect, it } from "bun:test";
import {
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
  skillUsage: { kind: string; name: string; invocations: number }[];
}

const T0 = Date.parse("2026-12-01T00:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000);

const row = (
  id: string,
  itemId: string | null,
  min: number,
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
  skillUsage: [],
  ...o,
});

function makeService(rows: Row[], fetchers: object = {}) {
  const prisma = {
    agentCronRun: {
      findMany: async ({
        where,
        orderBy,
      }: {
        where: {
          skipped: boolean;
          itemId?: { in: string[] };
          cron?: { agent?: { accountId?: string } };
        };
        orderBy?: unknown;
      }) => {
        void orderBy;
        const ids: string[] | undefined = where.itemId?.in;
        const acct: string | undefined = where.cron?.agent?.accountId;
        return rows
          .filter((r) => r.skipped === where.skipped)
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
    phase: "dev-task",
    outcome,
    missing: [],
    mode: "report",
    ...extra,
  }),
});

describe("per-item run rows", () => {
  it("returns only that item's runs, oldest first, with skipped steps and 'not recorded'", async () => {
    const svc = makeService([
      row("r-late", "T-1", 60),
      row("r-other", "T-2", 10),
      row("r-early", "T-1", 5),
    ]);
    const report = await svc.report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      {
        itemId: "T-1",
      },
    );
    expect(report.runs.map((r) => r.itemId)).toEqual(["T-1"]);
    const rows = report.itemRuns ?? [];
    expect(rows.map((r) => r.state)).toEqual(["counted"]);
    // Same item twice merges into one logical run (existing rule); it is T-1 only.
    expect(rows.every((r) => r.command === "dev-task")).toBe(true);
    const skipped = rows[0].steps.filter((s) => s.status === "skipped");
    expect(skipped.length).toBeGreaterThan(0);
    for (const s of skipped) expect(s.reason).toBe("not recorded");
    expect(rows[0].startedAt).toBe(at(5).toISOString());
  });

  it("lists did-nothing runs uncounted; rates are identical without them", async () => {
    const base = [row("r1", "T-1", 5, { skillUsage: [] })];
    const withExtra = [
      ...base,
      row("r0", "T-1", 1, { skipped: true, skipReason: "no-ready-task" }),
    ];
    const fetchers = {
      getTaskEvents: async () => [
        gate("exempt", { reason: "silent", runId: "r1" }),
      ],
    };
    const a = await makeService(base, fetchers).report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { itemId: "T-1" },
    );
    const b = await makeService(withExtra, fetchers).report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { itemId: "T-1" },
    );
    expect(b.overall).toEqual(a.overall);
    expect(b.counts).toEqual(a.counts);
    expect(b.itemRuns?.map((r) => [r.runId, r.state, r.reason])).toEqual([
      ["r0", "did nothing", "no-ready-task"],
      ["r1", "exempt", "silent"],
    ]);
    expect(b.itemRuns?.[1].gateMatch).toBe("runId");
  });

  it("keeps an exempt run's steps and counts it in the rates as before", async () => {
    const rows = [row("r1", "T-1", 5)];
    const opts = { itemId: "T-1" };
    const plain = await makeService(rows).report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      opts,
    );
    const exempt = await makeService(rows, {
      getTaskEvents: async () => [
        gate("exempt", { reason: "silent", runId: "r1" }),
      ],
    }).report(undefined, undefined, undefined, "dev-task", opts);
    // Labelling a run exempt never moves a rate: same counts, same rates.
    expect(exempt.counts).toEqual(plain.counts);
    expect(exempt.overall).toEqual(plain.overall);
    expect(exempt.runs).toHaveLength(1);
    const r = exempt.itemRuns?.[0];
    expect(r?.state).toBe("exempt");
    // The row shows the steps the rates counted.
    expect(r?.steps.length).toBeGreaterThan(0);
    expect(r?.steps.map((s) => [s.stepNumber, s.status])).toEqual(
      exempt.runs[0].steps.map((s) => [s.stepNumber, s.status]),
    );
    expect(r?.steps).toEqual(plain.itemRuns?.[0].steps ?? []);
  });

  it("review: reads the gate from the PR record's events, not the run itemId", async () => {
    const seen: string[] = [];
    const svc = makeService([row("r1", "o/r#7", 1)], {
      getPrById: async (id: string) =>
        id === "pr-rec-7" ? { repo: "o/r", prNumber: 7 } : null,
      getPrByNumber: async () => ({ id: "pr-rec-7", commitsCiFix: null }),
      getPrEvents: async (id: string) => {
        seen.push(id);
        return id === "pr-rec-7"
          ? [gate("exempt", { phase: "review", reason: "draft", runId: "r1" })]
          : [];
      },
    });
    const report = await svc.report(undefined, undefined, undefined, "review", {
      itemId: "pr-rec-7",
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((id) => id === "pr-rec-7")).toBe(true);
    expect(report.itemRuns?.[0]).toMatchObject({
      runId: "r1",
      state: "exempt",
      reason: "draft",
      gateMatch: "runId",
    });
  });

  it("falls back to item+time for gate records without a runId", async () => {
    const fetchers = {
      getTaskEvents: async () => [
        gate("exempt", { reason: "old" }, 2), // inside run window
        gate("exempt", { reason: "stray" }, 600), // far outside
      ],
    };
    const report = await makeService([row("r1", "T-1", 1)], fetchers).report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { itemId: "T-1" },
    );
    expect(report.itemRuns?.[0]).toMatchObject({
      state: "exempt",
      reason: "old",
      gateMatch: "time",
    });
  });

  it("resolves a PR record id and reports the PR worked on", async () => {
    const svc = makeService([row("r1", "o/r#7", 1), row("r2", "o/r#8", 2)], {
      getPrById: async (id: string) =>
        id === "pr-rec-7" ? { repo: "o/r", prNumber: 7 } : null,
    });
    const report = await svc.report(undefined, undefined, undefined, "review", {
      itemId: "pr-rec-7",
    });
    expect(report.itemRuns?.map((r) => r.runId)).toEqual(["r1"]);
    expect(report.itemRuns?.[0].pr).toEqual({ repo: "o/r", number: 7 });
  });

  it("returns no rows for an item of another account when account-scoped", async () => {
    const svc = makeService([row("r1", "T-1", 1, { accountId: "acct-2" })]);
    const report = await svc.report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      {
        itemId: "T-1",
        accountId: "acct-1",
      },
    );
    expect(report.itemRuns).toEqual([]);
    expect(report.runs).toEqual([]);
  });

  it("without itemId the report has no itemRuns field", async () => {
    const report = await makeService([row("r1", "T-1", 1)]).report();
    expect("itemRuns" in report).toBe(false);
  });

  it("allItemRuns builds rows for every item in the window", async () => {
    const report = await makeService([
      row("r1", "T-1", 5),
      row("r2", "T-2", 10),
    ]).report(undefined, undefined, undefined, "dev-task", {
      allItemRuns: true,
    });
    expect(report.runs.map((r) => r.itemId)).toEqual(["T-1", "T-2"]);
    expect((report.itemRuns ?? []).map((r) => r.startedAt)).toEqual([
      at(5).toISOString(),
      at(10).toISOString(),
    ]);
  });
});

describe("stored skip reasons (adherence-reasons 4.1)", () => {
  const opts = { itemId: "T-1" };
  const run = (svc: ReturnType<typeof makeService>) =>
    svc.report(undefined, undefined, undefined, "dev-task", opts);

  it("attaches the verification category and gate-missing types to the matching steps", async () => {
    const svc = makeService([row("r1", "T-1", 5)], {
      getTask: async () => ({
        repo: "o/r",
        startedAt: at(5).toISOString(),
        pr: null,
        prCreatedAt: null,
      }),
      getVerificationChecks: async () => [
        { status: "skipped", reasonCategory: "sandbox_limit" },
      ],
      getTaskEvents: async () => [
        gate("miss", {
          runId: "r1",
          missing: ["shipwright:docs-refresher"],
        }),
      ],
    });
    const steps = (await run(svc)).itemRuns?.[0].steps ?? [];
    const s8 = steps.find((s) => s.stepNumber === "8");
    expect(s8?.status).toBe("skipped");
    expect(s8?.reason).toBe("sandbox_limit");
    expect(s8?.reasonSource).toBe("verification-check");
    const s85 = steps.find((s) => s.stepNumber === "8.5");
    expect(s85?.reason).toBe("missing shipwright:docs-refresher");
    expect(s85?.reasonSource).toBe("gate");
    // A skipped step with nothing stored stays "not recorded".
    const s65 = steps.find((s) => s.stepNumber === "6.5");
    expect(s65?.reason).toBe("not recorded");
    expect(s65?.reasonSource).toBeUndefined();
  });

  it("step 5 lists missing types except the auxiliary reviewers", async () => {
    const svc = makeService([row("r1", "T-1", 5)], {
      getTaskEvents: async () => [
        gate("miss", {
          runId: "r1",
          missing: ["shipwright:code-reviewer", "shipwright:docs-refresher"],
        }),
      ],
    });
    const steps = (await run(svc)).itemRuns?.[0].steps ?? [];
    const s5 = steps.find((s) => s.stepNumber === "5");
    expect(s5?.status).toBe("skipped");
    expect(s5?.reason).toBe("missing shipwright:code-reviewer");
    expect(s5?.reasonSource).toBe("gate");
    const s85 = steps.find((s) => s.stepNumber === "8.5");
    expect(s85?.reason).toBe("missing shipwright:docs-refresher");
  });

  it("step 6.5 takes only the spec reviewer; step 5 drops it", async () => {
    const svc = makeService([row("r1", "T-1", 5)], {
      getTaskEvents: async () => [
        gate("miss", {
          runId: "r1",
          missing: [
            "shipwright:code-reviewer",
            "shipwright:spec-compliance-reviewer",
          ],
        }),
      ],
    });
    const steps = (await run(svc)).itemRuns?.[0].steps ?? [];
    const s65 = steps.find((s) => s.stepNumber === "6.5");
    expect(s65?.status).toBe("skipped");
    expect(s65?.reason).toBe("missing shipwright:spec-compliance-reviewer");
    expect(s65?.reasonSource).toBe("gate");
    const s5 = steps.find((s) => s.stepNumber === "5");
    expect(s5?.status).toBe("skipped");
    expect(s5?.reason).toBe("missing shipwright:code-reviewer");
    expect(s5?.reasonSource).toBe("gate");
  });

  it("falls back to the task's blocked reason and code with no checks or gate", async () => {
    const svc = makeService([row("r1", "T-1", 5)], {
      getTask: async () => ({
        repo: "o/r",
        startedAt: at(5).toISOString(),
        pr: null,
        prCreatedAt: null,
        blockedReason: "ci_max_retries_exhausted",
        blockedReasonCode: "ci",
      }),
    });
    const steps = (await run(svc)).itemRuns?.[0].steps ?? [];
    const skipped = steps.filter((s) => s.status === "skipped");
    expect(skipped.length).toBeGreaterThan(0);
    for (const s of skipped) {
      expect(s.reason).toBe("blocked: ci_max_retries_exhausted [ci]");
      expect(s.reasonSource).toBe("task-blocked");
    }
  });

  it("review step 7 lists every gate-missing type", async () => {
    const svc = makeService([row("r1", "o/r#7", 1)], {
      getPrById: async (id: string) =>
        id === "pr-rec-7" ? { repo: "o/r", prNumber: 7 } : null,
      getPrByNumber: async () => ({ id: "pr-rec-7", commitsCiFix: null }),
      getPrEvents: async (id: string) =>
        id === "pr-rec-7"
          ? [
              gate("miss", {
                phase: "review",
                runId: "r1",
                missing: [
                  "shipwright:code-reviewer",
                  "shipwright:docs-refresher",
                ],
              }),
            ]
          : [],
    });
    const report = await svc.report(undefined, undefined, undefined, "review", {
      itemId: "pr-rec-7",
    });
    const s7 = report.itemRuns?.[0].steps.find((s) => s.stepNumber === "7");
    expect(s7?.status).toBe("skipped");
    expect(s7?.reason).toBe(
      "missing shipwright:code-reviewer, shipwright:docs-refresher",
    );
    expect(s7?.reasonSource).toBe("gate");
  });

  it("did-nothing run adds the item's last skip reason; exempt run returns the gate reason", async () => {
    const svc = makeService(
      [
        row("r1", "T-1", 5),
        row("r0", "T-1", 1, { skipped: true, skipReason: "deferred" }),
      ],
      {
        getTask: async () => ({
          repo: "o/r",
          startedAt: null,
          pr: null,
          prCreatedAt: null,
          lastSkipReason: "dependency-unsatisfied",
        }),
        getTaskEvents: async () => [
          gate("exempt", { reason: "silent", runId: "r1" }),
        ],
      },
    );
    const rows = (await run(svc)).itemRuns ?? [];
    expect(rows[0].reason).toBe(
      "deferred (item last skip: dependency-unsatisfied)",
    );
    expect(rows[0].reasonSource).toBe("run-skip");
    expect(rows[1].reason).toBe("silent");
    expect(rows[1].reasonSource).toBe("gate");
  });

  it("performs no write: only read fetchers are ever called", async () => {
    const calls: string[] = [];
    const fetchers = new Proxy(
      {},
      {
        get: (_t, name: string) => {
          if (!name.startsWith("get")) {
            throw new Error(`non-read fetcher used: ${name}`);
          }
          return async () => {
            calls.push(name);
            return name === "getVerificationChecks" || name === "getTaskEvents"
              ? []
              : null;
          };
        },
      },
    );
    await run(makeService([row("r1", "T-1", 5)], fetchers));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.startsWith("get"))).toBe(true);
  });
});
