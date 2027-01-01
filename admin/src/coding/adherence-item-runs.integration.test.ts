/**
 * admin/src/coding/adherence-item-runs.integration.test.ts
 * Per-item run rows on the detailed adherence report (adherence-reasons 3.1).
 * Real AdherenceService with an in-memory cron-run source (honouring
 * the where clause the service builds) and injected task-store fetchers.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS, accountScope } from "./account-scope.ts";
import {
  skippedStepCsvCells,
  skippedStepRows,
} from "./adherence-skipped-rows.ts";
import {
  AdherenceService,
  adherenceSkippedSteps,
  buildAdherenceSummary,
  REQUIRED_STEPS,
} from "./adherence.ts";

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
  phase?: "dev-task" | "review" | "patch";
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
          phaseCron?: { name: string };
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
          .filter(
            (r) =>
              !where.phaseCron ||
              !r.phase ||
              where.phaseCron.name === `shipwright-${r.phase}`,
          )
          .filter((r) => !ids || (r.itemId !== null && ids.includes(r.itemId)))
          .filter((r) => !acct || r.accountId === acct)
          .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
      },
    },
  };
  return new AdherenceService(prisma as never, REQUIRED_STEPS, fetchers);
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
      { scope: ALL_ACCOUNTS, itemId: "T-1" },
    );
    expect(report.runs.map((r) => r.itemId)).toEqual(["T-1"]);
    const rows = report.itemRuns ?? [];
    // Two runs of one item with no session id stay two rows (the rates still
    // merge them into one run); it is T-1 only.
    expect(report.runs).toHaveLength(1);
    expect(rows.map((r) => r.runId)).toEqual(["r-early", "r-late"]);
    expect(rows.every((r) => r.command === "dev-task")).toBe(true);
    const skipped = rows[0].steps.filter((s) => s.status === "skipped");
    expect(skipped.length).toBeGreaterThan(0);
    for (const s of skipped) expect(s.reason).toBe("not recorded");
    expect(rows[0].startedAt).toBe(at(5).toISOString());
    expect(rows[1].startedAt).toBe(at(60).toISOString());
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
      { scope: ALL_ACCOUNTS, itemId: "T-1" },
    );
    const b = await makeService(withExtra, fetchers).report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { scope: ALL_ACCOUNTS, itemId: "T-1" },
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
    const opts = { itemId: "T-1", scope: ALL_ACCOUNTS };
    // Recorded too, so both runs read the same "no reason given".
    const plain = await makeService(rows, {
      getTaskEvents: async () => [gate("pass", { runId: "r1" })],
    }).report(undefined, undefined, undefined, "dev-task", opts);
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
      scope: ALL_ACCOUNTS,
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
      { scope: ALL_ACCOUNTS, itemId: "T-1" },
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
      scope: ALL_ACCOUNTS,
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
        scope: accountScope("acct-1"),
      },
    );
    expect(report.itemRuns).toEqual([]);
    expect(report.runs).toEqual([]);
  });

  it("without itemId the report has no itemRuns field", async () => {
    const report = await makeService([row("r1", "T-1", 1)]).report(
      undefined,
      undefined,
      undefined,
      undefined,
      { scope: ALL_ACCOUNTS },
    );
    expect("itemRuns" in report).toBe(false);
  });

  it("allItemRuns builds rows for every item in the window", async () => {
    const report = await makeService([
      row("r1", "T-1", 5),
      row("r2", "T-2", 10),
    ]).report(undefined, undefined, undefined, "dev-task", {
      scope: ALL_ACCOUNTS,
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
  const opts = { itemId: "T-1", scope: ALL_ACCOUNTS };
  const run = (svc: ReturnType<typeof makeService>) =>
    svc.report(undefined, undefined, undefined, "dev-task", opts);

  it("attaches the verification category and no-reason-given for gate-missed steps", async () => {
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
    expect(s85?.reason).toBe("no reason given");
    expect(s85?.reasonSource).toBeUndefined();
    // The run has a gate record with no line for 6.5: it gave no reason.
    const s65 = steps.find((s) => s.stepNumber === "6.5");
    expect(s65?.reason).toBe("no reason given");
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
    expect(s5?.reason).toBe("no reason given");
    expect(s5?.reasonSource).toBeUndefined();
    const s85 = steps.find((s) => s.stepNumber === "8.5");
    expect(s85?.reason).toBe("no reason given");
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
    expect(s65?.reason).toBe("no reason given");
    expect(s65?.reasonSource).toBeUndefined();
    const s5 = steps.find((s) => s.stepNumber === "5");
    expect(s5?.status).toBe("skipped");
    expect(s5?.reason).toBe("no reason given");
    expect(s5?.reasonSource).toBeUndefined();
  });

  it("labels a stated reason as self-reported, matched by step number or dispatch type", async () => {
    const svc = makeService([row("r1", "T-1", 5)], {
      getTaskEvents: async () => [
        gate("miss", {
          runId: "r1",
          missing: [
            "shipwright:code-reviewer",
            "shipwright:spec-compliance-reviewer",
            "shipwright:docs-refresher",
          ],
          statedReasons: [
            { step: "6.5", reason: "spec was trivial" },
            { step: "shipwright:code-reviewer", reason: "one-line change" },
            { step: "bogus" },
            "junk",
          ],
        }),
      ],
    });
    const steps = (await run(svc)).itemRuns?.[0].steps ?? [];
    const by = (n: string) => steps.find((s) => s.stepNumber === n);
    expect(by("6.5")?.reason).toBe("spec was trivial");
    expect(by("6.5")?.reasonSource).toBe("self-reported");
    expect(by("5")?.reason).toBe("one-line change");
    expect(by("5")?.reasonSource).toBe("self-reported");
    // A miss the run said nothing about reads "no reason given".
    expect(by("8.5")?.reason).toBe("no reason given");
    expect(by("8.5")?.reasonSource).toBeUndefined();
  });

  it("matches stated ids written in other forms, case-insensitively", async () => {
    const svc = makeService([row("r1", "T-1", 5)], {
      getTaskEvents: async () => [
        gate("miss", {
          runId: "r1",
          missing: [
            "shipwright:code-reviewer",
            "shipwright:spec-compliance-reviewer",
            "shipwright:docs-refresher",
          ],
          statedReasons: [
            { step: "Step-5-Dispatch", reason: "inline build" },
            { step: "step-6", reason: "wrong step" },
            { step: "spec-compliance", reason: "trivial" },
            { step: "unknown-thing", reason: "ignored" },
          ],
        }),
      ],
    });
    const steps = (await run(svc)).itemRuns?.[0].steps ?? [];
    const by = (n: string) => steps.find((s) => s.stepNumber === n);
    expect(by("5")).toMatchObject({
      reason: "inline build",
      reasonSource: "self-reported",
    });
    expect(by("6.5")).toMatchObject({
      reason: "trivial",
      reasonSource: "self-reported",
    });
    expect(by("8.5")?.reason).toBe("no reason given");
  });

  it("step 8.5 shows docsSkipReason for a single run, else the stated reason, else not recorded", async () => {
    const task = {
      repo: "o/r",
      startedAt: at(5).toISOString(),
      pr: null,
      prCreatedAt: null,
      docsSkipReason: "no docs affected",
    };
    const events = (stated: object[]) => async () => [
      gate("miss", {
        runId: "r1",
        missing: ["shipwright:docs-refresher"],
        statedReasons: stated,
      }),
    ];
    const s85 = async (svc: ReturnType<typeof makeService>) =>
      ((await run(svc)).itemRuns?.[0].steps ?? []).find(
        (s) => s.stepNumber === "8.5",
      );
    expect(
      await s85(
        makeService([row("r1", "T-1", 5)], {
          getTask: async () => task,
          getTaskEvents: events([]),
        }),
      ),
    ).toMatchObject({ reason: "no docs affected", reasonSource: "docs-skip" });
    // Several runs: the task-level value cannot be attributed to this run.
    expect(
      await s85(
        makeService([row("r1", "T-1", 5), row("r2", "T-1", 40)], {
          getTask: async () => task,
          getTaskEvents: events([{ step: "step-8.5-docs", reason: "stated" }]),
        }),
      ),
    ).toMatchObject({ reason: "stated", reasonSource: "self-reported" });
  });

  it("docsSkipReason reaches step 8.5 only, never another skipped step", async () => {
    const svc = makeService([row("r1", "T-1", 5)], {
      getTask: async () => ({
        repo: "o/r",
        startedAt: at(5).toISOString(),
        pr: null,
        prCreatedAt: null,
        docsSkipReason: "no docs affected",
      }),
      getTaskEvents: async () => [
        gate("miss", {
          runId: "r1",
          missing: ["shipwright:code-reviewer", "shipwright:docs-refresher"],
        }),
      ],
    });
    const steps = (await run(svc)).itemRuns?.[0].steps ?? [];
    const by = (n: string) => steps.find((s) => s.stepNumber === n);
    expect(by("5")?.status).toBe("skipped");
    expect(by("5")?.reason).toBe("no reason given");
    expect(by("5")?.reasonSource).toBeUndefined();
    expect(by("8.5")).toMatchObject({
      reason: "no docs affected",
      reasonSource: "docs-skip",
    });
  });

  it("stated reasons never change the gate outcome or the step status", async () => {
    const mk = (statedReasons: object[]) =>
      makeService([row("r1", "T-1", 5)], {
        getTaskEvents: async () => [
          gate("miss", {
            runId: "r1",
            missing: ["shipwright:docs-refresher"],
            statedReasons,
          }),
        ],
      });
    const a = (await run(mk([]))).itemRuns?.[0];
    const b = (await run(mk([{ step: "8.5", reason: "docs not needed" }])))
      .itemRuns?.[0];
    expect(b?.state).toBe(a?.state);
    expect(b?.steps.map((s) => s.status)).toEqual(
      a?.steps.map((s) => s.status),
    );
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

  it("review step 7 reads no-reason-given for a gate miss with no stated line", async () => {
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
      scope: ALL_ACCOUNTS,
      itemId: "pr-rec-7",
    });
    const s7 = report.itemRuns?.[0].steps.find((s) => s.stepNumber === "7");
    expect(s7?.status).toBe("skipped");
    expect(s7?.reason).toBe("no reason given");
    expect(s7?.reasonSource).toBeUndefined();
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

const agent = (name: string) => ({ kind: "agent", name, invocations: 1 });

describe("one row per run (adherence-reasons 3.3)", () => {
  const prFetchers = {
    getPrById: async (id: string) =>
      id === "pr-rec-7" ? { repo: "o/r", prNumber: 7 } : null,
    getPrByNumber: async () => ({ id: "pr-rec-7", commitsCiFix: null }),
  };

  it("two review runs with different sessions return two rows, own id, start and steps", async () => {
    const svc = makeService(
      [
        row("rv1", "o/r#7", 1, {
          sessionId: "s1",
          phase: "review",
          skillUsage: [agent("shipwright:code-reviewer")],
        }),
        row("rv2", "o/r#7", 30, { sessionId: "s2", phase: "review" }),
      ],
      prFetchers,
    );
    const report = await svc.report(undefined, undefined, undefined, "review", {
      scope: ALL_ACCOUNTS,
      itemId: "pr-rec-7",
    });
    // The rates still count one merged run.
    expect(report.runs).toHaveLength(1);
    const rows = report.itemRuns ?? [];
    expect(rows.map((r) => [r.runId, r.startedAt])).toEqual([
      ["rv1", at(1).toISOString()],
      ["rv2", at(30).toISOString()],
    ]);
    const step7 = (i: number) =>
      rows[i].steps.find((s) => s.stepNumber === "7");
    expect(step7(0)?.status).toBe("ran");
    // Dispatched in the first pass, not the second: skipped on the second row.
    expect(step7(1)?.status).toBe("skipped");
  });

  it("a stalled run and its resume with one session id return one row", async () => {
    const svc = makeService(
      [
        row("rv1", "o/r#7", 1, { sessionId: "s1", phase: "review" }),
        row("rv2", "o/r#7", 10, {
          sessionId: "s1",
          phase: "review",
          skillUsage: [agent("shipwright:code-reviewer")],
        }),
      ],
      prFetchers,
    );
    const report = await svc.report(undefined, undefined, undefined, "review", {
      scope: ALL_ACCOUNTS,
      itemId: "pr-rec-7",
    });
    const rows = report.itemRuns ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0].runId).toBe("rv2");
    expect(rows[0].startedAt).toBe(at(1).toISOString());
    expect(rows[0].steps.find((s) => s.stepNumber === "7")?.status).toBe("ran");
  });

  it("rates, counts and gate totals match whether or not runs share a session", async () => {
    const mk = (s1: string | null, s2: string | null) => [
      row("a", "T-1", 1, { sessionId: s1 }),
      row("b", "T-1", 9, { sessionId: s2 }),
    ];
    const run = (rows: Row[]) =>
      makeService(rows).report(undefined, undefined, undefined, "dev-task", {
        scope: ALL_ACCOUNTS,
        itemId: "T-1",
      });
    const same = await run(mk("s", "s"));
    const diff = await run(mk("s1", "s2"));
    expect(diff.overall).toEqual(same.overall);
    expect(diff.counts).toEqual(same.counts);
    expect(diff.gate).toEqual(same.gate);
    expect(diff.runs).toEqual(same.runs);
    expect(same.itemRuns).toHaveLength(1);
    expect(diff.itemRuns).toHaveLength(2);
  });

  it("a task-wide step is unmeasured, not skipped, on a row of an item with several rows", async () => {
    const fetchers = {
      getTask: async () => ({
        repo: "o/r",
        startedAt: null,
        pr: null,
        prCreatedAt: null,
        simplifyTotal: null,
      }),
      getVerificationChecks: async () => [
        { status: "ran_failed", reasonCategory: null },
      ],
    };
    const one = await makeService([row("a", "T-1", 1)], fetchers).report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { scope: ALL_ACCOUNTS, itemId: "T-1" },
    );
    expect(
      one.itemRuns?.[0].steps.find((s) => s.stepNumber === "8")?.status,
    ).toBe("ran");
    const two = await makeService(
      [
        row("a", "T-1", 1, { sessionId: "s1" }),
        row("b", "T-1", 9, { sessionId: "s2" }),
      ],
      fetchers,
    ).report(undefined, undefined, undefined, "dev-task", {
      scope: ALL_ACCOUNTS,
      itemId: "T-1",
    });
    for (const r of two.itemRuns ?? []) {
      expect(r.steps.find((s) => s.stepNumber === "8")?.status).toBe(
        "unmeasured",
      );
    }
  });

  it("dev-task step 10 is ran from a stored ciGateResult on a lone row, unmeasured without one and on every row of a multi-row item", async () => {
    const taskWith = (ciGateResult: string | null) => ({
      getTask: async () => ({
        repo: "o/r",
        startedAt: null,
        pr: null,
        prCreatedAt: null,
        ciGateResult,
      }),
    });
    const step10 = (r: { steps: { stepNumber: string; status: string }[] }) =>
      r.steps.find((s) => s.stepNumber === "10")?.status;
    const report = (rows: Row[], fetchers: object) =>
      makeService(rows, fetchers).report(
        undefined,
        undefined,
        undefined,
        "dev-task",
        { scope: ALL_ACCOUNTS, itemId: "T-1" },
      );
    const lone = [row("a", "T-1", 1)];
    const pair = [
      row("a", "T-1", 1, { sessionId: "s1" }),
      row("b", "T-1", 9, { sessionId: "s2" }),
    ];
    expect(
      ((await report(lone, taskWith("none"))).itemRuns ?? []).map(step10),
    ).toEqual(["ran"]);
    expect(
      ((await report(lone, taskWith(null))).itemRuns ?? []).map(step10),
    ).toEqual(["unmeasured"]);
    expect(
      ((await report(pair, taskWith("passed"))).itemRuns ?? []).map(step10),
    ).toEqual(["unmeasured", "unmeasured"]);
  });

  it("with itemId and no command, a PR record id lists review and patch runs oldest first", async () => {
    const svc = makeService(
      [
        row("pa1", "o/r#7", 20, { phase: "patch", sessionId: "p1" }),
        row("rv1", "o/r#7", 1, { phase: "review", sessionId: "s1" }),
        row("pa2", "o/r#7", 40, { phase: "patch", sessionId: "p2" }),
        row("rv2", "o/r#7", 30, { phase: "review", sessionId: "s2" }),
        row("dt1", "T-1", 5, { phase: "dev-task" }),
      ],
      prFetchers,
    );
    const report = await svc.report(
      undefined,
      undefined,
      undefined,
      undefined,
      { scope: ALL_ACCOUNTS, itemId: "pr-rec-7" },
    );
    expect((report.itemRuns ?? []).map((r) => [r.runId, r.command])).toEqual([
      ["rv1", "review"],
      ["pa1", "patch"],
      ["rv2", "review"],
      ["pa2", "patch"],
    ]);
  });

  it("with itemId and no command, a task id lists its dev-task runs; an explicit command limits rows", async () => {
    const rows = [
      row("dt1", "T-1", 5, { phase: "dev-task" }),
      row("pa1", "T-1", 20, { phase: "patch" }),
    ];
    const none = await makeService(rows).report(
      undefined,
      undefined,
      undefined,
      undefined,
      { scope: ALL_ACCOUNTS, itemId: "T-1" },
    );
    expect((none.itemRuns ?? []).map((r) => r.runId)).toEqual(["dt1", "pa1"]);
    const only = await makeService(rows).report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { scope: ALL_ACCOUNTS, itemId: "T-1" },
    );
    expect((only.itemRuns ?? []).map((r) => r.runId)).toEqual(["dt1"]);
  });
});

describe("PR-wide steps on items with several rows (adherence-reasons 3.3)", () => {
  // A PR record with no pushed patch cycle: the run window decides, not this.
  const prFetchers = {
    getPrById: async (id: string) =>
      id === "pr-rec-7" ? { repo: "o/r", prNumber: 7 } : null,
    getPrByNumber: async () => ({
      id: "pr-rec-7",
      commitsCiFix: null,
      patchCycles: 0,
      commitSha: "abc123",
    }),
  };

  it("patch step 4c.5 is attributed to the run whose window holds the patch", async () => {
    const report = await makeService(
      [
        row("x1", "o/r#7", 1, { sessionId: "s1", phase: "patch" }),
        row("x2", "o/r#7", 30, { sessionId: "s2", phase: "patch" }),
      ],
      {
        ...prFetchers,
        getAdherenceFacts: async () => ({
          prRunFacts: [
            {
              repo: "o/r",
              prNumber: 7,
              lifecycleEvents: [{ method: "patch", at: at(32).toISOString() }],
            },
          ],
        }),
      },
    ).report(undefined, undefined, undefined, "patch", {
      scope: ALL_ACCOUNTS,
      itemId: "pr-rec-7",
    });
    expect(
      (report.itemRuns ?? []).map(
        (r) => r.steps.find((s) => s.stepNumber === "4c.5")?.status,
      ),
    ).toEqual(["unmeasured", "ran"]);
  });
});

describe("review 11b on per-item rows: the complete write of the run's window", () => {
  // A later patch reset the record; only the event says the review posted.
  const fetchers = (completeAt: number[]) => ({
    getPrById: async (id: string) =>
      id === "pr-rec-7" ? { repo: "o/r", prNumber: 7 } : null,
    getPrByNumber: async () => ({
      id: "pr-rec-7",
      commitsCiFix: null,
      reviewState: "pending",
      reviewedCommitSha: "abc",
      agentId: "agent-a",
    }),
    getPrEvents: async () =>
      completeAt.map((min) => ({
        field: "reviewState",
        method: "complete",
        at: at(min).toISOString(),
        newValue: "posted",
      })),
  });
  const statuses = async (rows: Row[], completeAt: number[]) => {
    const report = await makeService(rows, fetchers(completeAt)).report(
      undefined,
      undefined,
      undefined,
      "review",
      { scope: ALL_ACCOUNTS, itemId: "pr-rec-7" },
    );
    const of = (r?: { steps: { stepNumber: string; status: string }[] }) =>
      r?.steps.find((s) => s.stepNumber === "11b")?.status;
    return {
      items: (report.itemRuns ?? []).map(of),
      merged: of(report.runs[0]),
    };
  };
  const pass = (id: string, min: number, o: Partial<Row> = {}) =>
    row(id, "o/r#7", min, { sessionId: id, phase: "review", ...o });

  it("each row counts only the write inside its own window", async () => {
    // Back to back: x2 starts one minute after x1 ends.
    expect(await statuses([pass("x1", 0), pass("x2", 6)], [8])).toEqual({
      items: ["unmeasured", "ran"],
      merged: "ran",
    });
    expect(await statuses([pass("x1", 0), pass("x2", 6)], [3])).toEqual({
      items: ["ran", "unmeasured"],
      merged: "ran",
    });
  });

  it("an overlapping run does not take the other run's write", async () => {
    const rows = [pass("x1", 0, { completedAt: at(30) }), pass("x2", 10)];
    expect(await statuses(rows, [12])).toEqual({
      items: ["unmeasured", "unmeasured"],
      // The merged run holds both passes, so the write is its own.
      merged: "ran",
    });
  });

  it("no write reads unmeasured, never skipped", async () => {
    expect(await statuses([pass("x1", 0)], [])).toEqual({
      items: ["unmeasured"],
      merged: "unmeasured",
    });
  });
});

describe("hand-off fields and closing message (adherence-reasons 5.4)", () => {
  const closing = (runId: string, message: string, extra: object = {}) => ({
    field: "closingMessage",
    method: "recordClosingMessage",
    at: at(4).toISOString(),
    newValue: JSON.stringify({ runId, phase: "dev-task", message, ...extra }),
  });
  const task = (o: object = {}) => ({
    repo: "o/r",
    startedAt: at(5).toISOString(),
    pr: null,
    prCreatedAt: null,
    ...o,
  });

  it("a dev-task run returns its hand-off values and its own closing message", async () => {
    const svc = makeService([row("r1", "T-1", 5), row("r2", "T-1", 40)], {
      getTask: async () =>
        task({
          docsSkipReason: "no docs affected",
          specComplianceResult: [{ criterion: "c1", result: "met" }],
          ciGateResult: "passed",
        }),
      getTaskEvents: async () => [
        closing("r1", "first done"),
        closing("r2", "second done"),
        closing("other", "not mine"),
      ],
    });
    const rows =
      (
        await svc.report(undefined, undefined, undefined, "dev-task", {
          scope: ALL_ACCOUNTS,
          itemId: "T-1",
        })
      ).itemRuns ?? [];
    expect(rows.map((r) => r.closingMessage)).toEqual([
      "first done",
      "second done",
    ]);
    expect(rows[0]).toMatchObject({
      docsSkipReason: "no docs affected",
      specComplianceResult: [{ criterion: "c1", result: "met" }],
      ciGateResult: "passed",
    });
  });

  it("a run without them returns 'not recorded'", async () => {
    const svc = makeService([row("r1", "T-1", 5)], {
      getTask: async () => task(),
      getTaskEvents: async () => [],
    });
    const r = (
      await svc.report(undefined, undefined, undefined, "dev-task", {
        scope: ALL_ACCOUNTS,
        itemId: "T-1",
      })
    ).itemRuns?.[0];
    expect(r).toMatchObject({
      docsSkipReason: "not recorded",
      specComplianceResult: "not recorded",
      ciGateResult: "not recorded",
      closingMessage: "not recorded",
    });
  });

  it("review and patch rows carry the closing message from PR events and no hand-off fields", async () => {
    for (const command of ["review", "patch"] as const) {
      const svc = makeService([row("x1", "o/r#7", 1, { phase: command })], {
        getPrById: async () => ({ repo: "o/r", prNumber: 7 }),
        getPrByNumber: async () => ({ id: "pr-rec-7", commitsCiFix: null }),
        getPrEvents: async () => [closing("x1", `${command} done`)],
      });
      const r = (
        await svc.report(undefined, undefined, undefined, command, {
          scope: ALL_ACCOUNTS,
          itemId: "pr-rec-7",
        })
      ).itemRuns?.[0];
      expect(r?.closingMessage).toBe(`${command} done`);
      expect(r?.state).toBe("counted");
      expect(r && "docsSkipReason" in r).toBe(false);
    }
  });

  it("patch skipped steps read the stated reasons on the run's closing message", async () => {
    const svc = makeService([row("x1", "o/r#7", 1, { phase: "patch" })], {
      getPrById: async () => ({ repo: "o/r", prNumber: 7 }),
      getPrByNumber: async () => ({
        id: "pr-rec-7",
        commitsCiFix: null,
        patchCycles: 0,
      }),
      getPrEvents: async () => [
        closing("other", "not mine", {
          statedReasons: [{ step: "5b", reason: "other run" }],
        }),
        closing("x1", "patch done", {
          statedReasons: [
            { step: "fix-dispatch", reason: "no findings to fix" },
          ],
          stepsRan: [{ step: "5a.7", result: "done" }],
        }),
      ],
      getAdherenceFacts: async () => ({
        prRunFacts: [
          {
            repo: "o/r",
            prNumber: 7,
            lifecycleEvents: [
              { method: "patch", at: at(3).toISOString(), commitChanged: true },
            ],
          },
        ],
      }),
    });
    const steps =
      (
        await svc.report(undefined, undefined, undefined, "patch", {
          scope: ALL_ACCOUNTS,
          itemId: "pr-rec-7",
        })
      ).itemRuns?.[0].steps ?? [];
    const by = (n: string) => steps.find((s) => s.stepNumber === n);
    expect(by("4c.5")?.status).toBe("unmeasured");
    expect(by("5b")).toMatchObject({
      status: "skipped",
      reason: "no findings to fix",
      reasonSource: "self-reported",
    });
  });
});

describe("per-item run rows: stored proof (one-shot-evidence 5.1)", () => {
  const reviewFetchers = (
    events: object[],
    passes: { privateScanStatus: string | null }[],
  ) => ({
    getPrByNumber: async () => ({ id: "pr-rec-7", commitsCiFix: null }),
    getPrEvents: async () => events,
    getReviewPasses: async () =>
      passes.map((p) => ({
        ...p,
        verdict: "COMMENT",
        outcomes: [],
        findings: [],
      })),
  });
  const stepOf = (
    report: Awaited<ReturnType<AdherenceService["report"]>>,
    n: string,
  ) => report.itemRuns?.[0].steps.find((s) => s.stepNumber === n);

  it("a stated [step-ran:9.5] reads ran, labelled selfReported; none reads unmeasured", async () => {
    const withLine = await makeService(
      [row("r1", "o/r#7", 1)],
      reviewFetchers(
        [
          gate("pass", {
            phase: "review",
            runId: "r1",
            stepsRan: [{ step: "9.5", result: "no unaddressed findings" }],
          }),
        ],
        [],
      ),
    ).report(undefined, undefined, undefined, "review", {
      scope: ALL_ACCOUNTS,
      itemId: "o/r#7",
    });
    expect(stepOf(withLine, "9.5")).toMatchObject({
      status: "ran",
      proofKind: "selfReported",
    });
    const without = await makeService(
      [row("r1", "o/r#7", 1)],
      reviewFetchers([gate("pass", { phase: "review", runId: "r1" })], []),
    ).report(undefined, undefined, undefined, "review", {
      scope: ALL_ACCOUNTS,
      itemId: "o/r#7",
    });
    expect(stepOf(without, "9.5")).toMatchObject({
      status: "unmeasured",
      proofKind: "selfReported",
    });
    expect(stepOf(without, "7")).not.toHaveProperty("proofKind");
  });

  it("review 10.4 reads ran in bulk from the facts' scan statuses", async () => {
    const bulk = async (privateScanStatuses: string[]) => {
      const report = await makeService([row("r1", "o/r#7", 1)], {
        getAdherenceFacts: async () => ({
          tasks: [],
          prs: [{ repo: "o/r", prNumber: 7 }],
          checks: [],
          prRunFacts: [{ repo: "o/r", prNumber: 7, privateScanStatuses }],
        }),
      }).report(undefined, undefined, undefined, "review", {
        scope: ALL_ACCOUNTS,
        bulk: true,
        itemId: "o/r#7",
      });
      return [
        stepOf(report, "10.4")?.status,
        report.runs[0]?.steps.find((s) => s.stepNumber === "10.4")?.status,
      ];
    };
    expect(await bulk(["clean"])).toEqual(["ran", "ran"]);
    expect(await bulk([])).toEqual(["unmeasured", "unmeasured"]);
  });

  it("review 10.4 reads ran from a stored scan status on any pass, else unmeasured", async () => {
    const stored = await makeService(
      [row("r1", "o/r#7", 1)],
      reviewFetchers(
        [],
        [{ privateScanStatus: null }, { privateScanStatus: "clean" }],
      ),
    ).report(undefined, undefined, undefined, "review", {
      scope: ALL_ACCOUNTS,
      itemId: "o/r#7",
    });
    expect(stepOf(stored, "10.4")?.status).toBe("ran");
    const none = await makeService(
      [row("r1", "o/r#7", 1)],
      reviewFetchers([], [{ privateScanStatus: null }]),
    ).report(undefined, undefined, undefined, "review", {
      scope: ALL_ACCOUNTS,
      itemId: "o/r#7",
    });
    expect(stepOf(none, "10.4")?.status).toBe("unmeasured");
    // The counted report (not just the item rows) agrees.
    expect(
      none.runs[0]?.steps.find((s) => s.stepNumber === "10.4")?.status,
    ).toBe("unmeasured");
    expect(
      stored.runs[0]?.steps.find((s) => s.stepNumber === "10.4")?.status,
    ).toBe("ran");
  });
});

describe("merged runs: stated reasons on unmeasured steps (report-mode-skip-reasons 9.4)", () => {
  // A stalled run and its resume (one session) merge into one row; a later
  // session of the same task stays its own row.
  const rows = () => [
    row("r1", "T-1", 5, { sessionId: "s1", completedAt: null }),
    row("r2", "T-1", 20, { sessionId: "s1" }),
    row("r3", "T-1", 60, { sessionId: "s2" }),
  ];
  const service = () =>
    makeService(rows(), {
      getTask: async () => ({
        id: "T-1",
        repo: "o/r",
        pr: null,
        startedAt: null,
        prCreatedAt: null,
      }),
      getTaskEvents: async () => [
        gate("pass", {
          runId: "r1",
          statedReasons: [{ step: "7", reason: "stated before the stall" }],
        }),
        {
          field: "closingMessage",
          method: "recordClosingMessage",
          newValue: JSON.stringify({
            runId: "r3",
            message: "done",
            statedReasons: [{ step: "step-9b", reason: "no CI configured" }],
          }),
        },
      ],
    });

  it("each merged row shows its own runs' stated lines and no other's", async () => {
    const report = await service().report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { scope: ALL_ACCOUNTS, itemId: "T-1" },
    );
    const items = report.itemRuns ?? [];
    expect(items.map((r) => r.runId)).toEqual(["r2", "r3"]);
    const of = (i: number, n: string) =>
      items[i].steps.find((s) => s.stepNumber === n);
    expect(of(0, "7")).toMatchObject({
      status: "unmeasured",
      reason: "stated before the stall",
      reasonSource: "self-reported",
    });
    expect(of(1, "9b")).toMatchObject({
      status: "unmeasured",
      reason: "no CI configured",
      reasonSource: "self-reported",
    });
    for (const step of [of(0, "9b"), of(1, "7")]) {
      expect(step).not.toHaveProperty("reason");
    }
    const listed = skippedStepRows(items).filter(
      (r) => r.reasonSource === "self-reported",
    );
    expect(listed.map((r) => [r.runId, r.stepNumber, r.reasonSource])).toEqual([
      ["r2", "7", "self-reported"],
      ["r3", "9b", "self-reported"],
    ]);
  });
});

describe("review 10.4: a missing scan status is shown (report-mode-skip-reasons 9.1)", () => {
  const REASON = "no scan status stored";
  /** One review run on o/r#7 whose PR record holds these passes' statuses. */
  const service = (statuses: (string | null)[]) =>
    makeService([row("r1", "o/r#7", 1, { phase: "review" })], {
      getPrByNumber: async () => ({ id: "pr-rec-7", commitsCiFix: null }),
      getPrEvents: async () => [],
      getReviewPasses: async () =>
        statuses.map((privateScanStatus) => ({
          privateScanStatus,
          verdict: "COMMENT",
          outcomes: [],
          findings: [],
        })),
      // The facts carry the distinct non-empty statuses.
      getAdherenceFacts: async () => ({
        tasks: [],
        prs: [{ repo: "o/r", prNumber: 7 }],
        checks: [],
        prRunFacts: [
          {
            repo: "o/r",
            prNumber: 7,
            privateScanStatuses: [...new Set(statuses.filter((v) => !!v))],
          },
        ],
      }),
    });
  const read = async (statuses: (string | null)[], bulk: boolean) => {
    const report = await service(statuses).report(
      undefined,
      undefined,
      undefined,
      "review",
      { scope: ALL_ACCOUNTS, bulk, allItemRuns: true },
    );
    const of = <T extends { stepNumber: string }>(steps: T[] = []) =>
      steps.find((s) => s.stepNumber === "10.4");
    return {
      report,
      run: of(report.runs[0]?.steps),
      item: of(report.itemRuns?.[0]?.steps),
      rows: skippedStepRows(report.itemRuns ?? []).filter(
        (r) => r.stepNumber === "10.4",
      ),
    };
  };

  const missing: [string, (string | null)[]][] = [
    ["not_recorded alone", ["not_recorded"]],
    ["not_recorded before a status", ["not_recorded", "clean"]],
    ["not_recorded after a status", ["clean", "not_recorded"]],
    ["no passes", []],
    ["only blank passes", [null, ""]],
  ];

  for (const bulk of [false, true]) {
    const mode = bulk ? "bulk" : "per-run";
    it.each(missing)(
      `${mode}: %s reads unmeasured with the reason`,
      async (_name, statuses) => {
        const got = await read(statuses, bulk);
        for (const step of [got.run, got.item]) {
          expect(step).toMatchObject({
            status: "unmeasured",
            reason: REASON,
          });
          expect(step).not.toHaveProperty("reasonSource");
        }
        expect(got.rows).toMatchObject([
          { status: "unmeasured", reason: REASON, reasonSource: null },
        ]);
        expect(skippedStepCsvCells(got.rows[0]).slice(-2)).toEqual([
          REASON,
          "",
        ]);
      },
    );

    it(`${mode}: a blank pass beside a status reads ran, with no reason`, async () => {
      const got = await read([null, "clean"], bulk);
      for (const step of [got.run, got.item]) {
        expect(step?.status).toBe("ran");
        expect(step).not.toHaveProperty("reason");
      }
      expect(got.rows).toEqual([]);
    });
  }

  it("the skipped-steps list has the row; summary counts no skip", async () => {
    const svc = service(["not_recorded"]);
    const page = await adherenceSkippedSteps(svc, {
      scope: ALL_ACCOUNTS,
      command: "review",
    });
    expect(page.rows.filter((r) => r.stepNumber === "10.4")).toMatchObject([
      { status: "unmeasured", reason: REASON, reasonSource: null },
    ]);
    const { report } = await read(["not_recorded"], true);
    expect(
      buildAdherenceSummary("review", report).steps.find(
        (s) => s.stepNumber === "10.4",
      ),
    ).toMatchObject({
      followed: 0,
      skipped: 0,
      unmeasured: 1,
      skippedWithReason: 0,
      skippedNoReason: 0,
    });
  });
});

describe("aggregate report: stored proof for dev-task and patch (one-shot-evidence 5.2)", () => {
  const overall = (
    report: Awaited<ReturnType<AdherenceService["report"]>>,
    n: string,
  ) => report.overall.steps.find((s) => s.stepNumber === n);
  const runStep = (
    report: Awaited<ReturnType<AdherenceService["report"]>>,
    n: string,
  ) => report.runs[0]?.steps.find((s) => s.stepNumber === n);

  it("dev-task [step-ran:7] on the run's gate event reads ran; none reads unmeasured", async () => {
    const svc = (events: object[]) =>
      makeService([row("r1", "T-1", 1)], {
        getTask: async () => ({
          repo: "o/r",
          startedAt: at(1).toISOString(),
          pr: null,
          prCreatedAt: null,
        }),
        getTaskEvents: async () => events,
      });
    const withLine = await svc([
      gate("pass", {
        runId: "r1",
        stepsRan: [{ step: "7", result: "docs refreshed" }],
      }),
    ]).report(undefined, undefined, undefined, "dev-task", {
      scope: ALL_ACCOUNTS,
    });
    expect(runStep(withLine, "7")?.status).toBe("ran");
    expect(overall(withLine, "7")).toMatchObject({
      measured: true,
      ran: 1,
      rate: 1,
    });
    const without = await svc([gate("pass", { runId: "r1" })]).report(
      undefined,
      undefined,
      undefined,
      "dev-task",
      { scope: ALL_ACCOUNTS },
    );
    expect(runStep(without, "7")?.status).toBe("unmeasured");
    expect(overall(without, "7")).toMatchObject({ ran: 0, rate: null });
  });

  it("patch [step-ran:5a.6b] on the run's closing message reads ran; another run's does not", async () => {
    const closing = (runId: string, extra: object = {}) => ({
      field: "closingMessage",
      method: "recordClosingMessage",
      at: at(4).toISOString(),
      newValue: JSON.stringify({
        runId,
        phase: "patch",
        message: "patch done",
        ...extra,
      }),
    });
    const svc = (events: object[]) =>
      makeService([row("x1", "o/r#7", 1, { phase: "patch" })], {
        getPrByNumber: async () => ({
          id: "pr-rec-7",
          commitsCiFix: null,
          patchCycles: 0,
        }),
        getPrEvents: async () => events,
      });
    const withLine = await svc([
      closing("x1", {
        stepsRan: [{ step: "5a.6b", result: "threads resolved" }],
      }),
    ]).report(undefined, undefined, undefined, "patch", {
      scope: ALL_ACCOUNTS,
    });
    expect(runStep(withLine, "5a.6b")?.status).toBe("ran");
    expect(overall(withLine, "5a.6b")).toMatchObject({
      measured: true,
      ran: 1,
      rate: 1,
    });
    const otherRun = await svc([
      closing("other", {
        stepsRan: [{ step: "5a.6b", result: "threads resolved" }],
      }),
    ]).report(undefined, undefined, undefined, "patch", {
      scope: ALL_ACCOUNTS,
    });
    expect(runStep(otherRun, "5a.6b")?.status).toBe("unmeasured");
    expect(overall(otherRun, "5a.6b")).toMatchObject({ ran: 0, rate: null });
  });
});
