/**
 * admin/src/coding/adherence-skipped-bulk.unit.test.ts
 * The skipped-steps read over the bulk adherence facts: the real facts fetcher
 * over the in-memory GET /adherence-facts double, compared over one fixture
 * with the rows the per-run reads build, plus its request count and the
 * `truncated` flag.
 */

import { describe, expect, it } from "bun:test";
import { ALL_ACCOUNTS } from "./account-scope.ts";
import {
  type AdherenceCommand,
  type AdherenceFetchers,
  AdherenceService,
  adherenceSkippedSteps,
  type GateEventRow,
  REQUIRED_STEPS,
  type RunEnrichment,
} from "./adherence.ts";
import {
  type AdherenceFactRows,
  adherenceFactsResponse,
} from "./adherence-facts-double.ts";
import {
  type SkippedStepRow,
  skippedStepRows,
} from "./adherence-skipped-rows.ts";
import { createTaskStoreFetchers } from "./task-store-fetchers.ts";

// ─── Cron runs ───────────────────────────────────────────────────────────────

interface Run {
  id: string;
  itemId: string;
  phase: "dev-task" | "review" | "patch";
  /** Minutes after the window start; orders the rows. */
  at: number;
  sessionId?: string;
  /** Subagents the run dispatched. */
  agents?: string[];
  /** The run never completed (completedAt null). */
  unfinished?: true;
  /** A did-nothing run. */
  skipReason?: string;
}

const START = Date.parse("2026-01-10T00:00:00.000Z");
const iso = (min: number) => new Date(START + min * 60_000).toISOString();

function cronRuns(runs: Run[]) {
  const rows = runs.map((r) => ({
    id: r.id,
    phase: `shipwright-${r.phase}`,
    skipped: r.skipReason !== undefined,
    skipReason: r.skipReason ?? null,
    itemId: r.itemId,
    agentId: "a1",
    sessionId: r.sessionId ?? null,
    contextFingerprint: null,
    commandVariant: null,
    pluginVersion: null,
    startedAt: new Date(iso(r.at)),
    completedAt: r.unfinished ? null : new Date(iso(r.at + 5)),
    turns: 1,
    baselineContextTokens: null,
    skillUsage: (r.agents ?? []).map((name) => ({
      kind: "agent",
      name,
      invocations: 1,
      model: null,
    })),
  }));
  return {
    agentCronRun: {
      findMany: async ({
        where,
      }: {
        where: {
          skipped: boolean;
          phaseCron: { name: string };
          startedAt?: { gte?: Date; lt?: Date };
        };
      }) =>
        rows
          .filter(
            (r) =>
              r.skipped === where.skipped &&
              r.phase === where.phaseCron.name &&
              (!where.startedAt?.gte || r.startedAt >= where.startedAt.gte) &&
              (!where.startedAt?.lt || r.startedAt < where.startedAt.lt),
          )
          .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime()),
    },
  } as never;
}

// ─── The two services ────────────────────────────────────────────────────────

const PER_ITEM = [
  "getTask",
  "getPrByNumber",
  "getVerificationChecks",
  "getTaskEvents",
  "getPrEvents",
  "getReviewPasses",
] as const;

type Row = Record<string, unknown>;

/** A closing-message event as the per-item event reads return it. */
const closingRow = (e: Row): GateEventRow => ({
  field: "closingMessage",
  method: "recordClosingMessage",
  newValue: JSON.stringify({
    runId: e.runId,
    message: "done",
    statedReasons: e.statedReasons ?? [],
    stepsRan: e.stepsRan ?? [],
  }),
});

/** The per-run reads, answered from the same rows the facts double serves. */
function perRunService(runs: Run[], facts: AdherenceFactRows) {
  const prs = (facts.prs ?? []) as Row[];
  const closings = facts.closingEvents ?? [];
  return new AdherenceService(cronRuns(runs), REQUIRED_STEPS, {
    getAdherenceFacts: createTaskStoreFetchers({
      url: "http://task-store.test",
      adminToken: "tok",
      fetch: async (input) => adherenceFactsResponse(new URL(input), facts),
    }).getAdherenceFacts,
    getTask: async (id) =>
      (facts.tasks.find((t) => t.id === id) ?? null) as never,
    getPrByNumber: async (repo, pr) =>
      (prs.find((p) => p.repo === repo && p.prNumber === pr) ??
        null) as RunEnrichment["pr"],
    getVerificationChecks: async (id) =>
      (facts.checks ?? []).filter((c) => c.taskId === id) as never,
    getTaskEvents: async (id) => [
      ...((facts.taskGateEvents ?? []).filter(
        (e) => e.taskId === id,
      ) as unknown as GateEventRow[]),
      ...closings.filter((e) => e.taskId === id).map(closingRow),
    ],
    getPrEvents: async (prId) => {
      const pr = prs.find((p) => p.id === prId);
      const mine = (e: Row) =>
        e.repo === pr?.repo && e.prNumber === pr?.prNumber;
      return [
        ...((facts.gateEvents ?? []).filter(mine) as unknown as GateEventRow[]),
        ...closings.filter(mine).map(closingRow),
      ];
    },
    // The same statuses the facts carry for the PR.
    getReviewPasses: async (prId) => {
      const pr = prs.find((p) => p.id === prId);
      const mine = (facts.prRunFacts ?? []).find(
        (f) => f.repo === pr?.repo && f.prNumber === pr?.prNumber,
      );
      return ((mine?.privateScanStatuses ?? []) as string[]).map((s) => ({
        privateScanStatus: s,
        outcomes: [],
        findings: [],
      })) as never;
    },
  });
}

/**
 * The bulk service: the real facts fetcher over the double. Every per-item
 * fetcher is wired too, records its calls and holds nothing, so rows can only
 * come from the facts read.
 */
function bulkService(
  runs: Run[],
  facts: AdherenceFactRows,
  answer: (url: URL) => Response = (url) => adherenceFactsResponse(url, facts),
) {
  const requests: string[] = [];
  const perItem: string[] = [];
  const store = createTaskStoreFetchers({
    url: "http://task-store.test",
    adminToken: "tok",
    fetch: async (input) => {
      const url = new URL(input);
      requests.push(url.pathname);
      return answer(url);
    },
  });
  const spies = Object.fromEntries(
    PER_ITEM.map((name) => [
      name,
      async () => {
        perItem.push(name);
        return name === "getTask" || name === "getPrByNumber" ? null : [];
      },
    ]),
  ) as unknown as AdherenceFetchers;
  const service = new AdherenceService(cronRuns(runs), REQUIRED_STEPS, {
    ...spies,
    getAdherenceFacts: store.getAdherenceFacts,
  });
  return { service, requests, perItem };
}

/** What the per-run builder makes: the three commands' rows, in order. */
async function perRunRows(
  runs: Run[],
  facts: AdherenceFactRows,
): Promise<SkippedStepRow[]> {
  const service = perRunService(runs, facts);
  const rows: SkippedStepRow[] = [];
  for (const command of [
    "dev-task",
    "review",
    "patch",
  ] satisfies AdherenceCommand[]) {
    const report = await service.report(
      undefined,
      undefined,
      undefined,
      command,
      { scope: ALL_ACCOUNTS, allItemRuns: true },
    );
    rows.push(...skippedStepRows(report.itemRuns ?? []));
  }
  return rows;
}

// ─── Fixture ─────────────────────────────────────────────────────────────────

const task = (id: string, repo: string, pr: number, extra: Row = {}): Row => ({
  id,
  repo,
  pr,
  startedAt: iso(0),
  prCreatedAt: null,
  ciFixAttempts: 0,
  simplifyTotal: null,
  ...extra,
});

const pr = (repo: string, prNumber: number, extra: Row = {}): Row => ({
  id: `pr-${prNumber}`,
  repo,
  prNumber,
  patchCycles: 0,
  reviewCycles: 1,
  commitSha: "abc",
  reviewState: "approved",
  reviewedCommitSha: "abc",
  agentId: "a1",
  ...extra,
});

const gate = (
  owner: Row,
  runId: string,
  missing: string[],
  extra: Row = {},
): Row => ({
  ...owner,
  field: "gate",
  method: "recordGate",
  at: iso(600),
  newValue: JSON.stringify({ outcome: "miss", missing, runId, ...extra }),
});

const stated = (step: string, reason: string) => [{ step, reason }];

const RUNS: Run[] = [
  // Check reason, gate reason, closing-message reason and docs skip reason.
  { id: "d1", itemId: "T-1", phase: "dev-task", at: 10 },
  {
    id: "d1-idle",
    itemId: "T-1",
    phase: "dev-task",
    at: 20,
    skipReason: "no-ready-task",
  },
  // A blocked task: two separate runs, then a run and its resume.
  { id: "d2a", itemId: "T-2", phase: "dev-task", at: 30 },
  { id: "d2b", itemId: "T-2", phase: "dev-task", at: 40, sessionId: "s2b" },
  { id: "d2c", itemId: "T-2", phase: "dev-task", at: 50, sessionId: "s2c" },
  { id: "d2d", itemId: "T-2", phase: "dev-task", at: 60, sessionId: "s2c" },
  // A lost record, then a later run of the same task.
  { id: "d3a", itemId: "T-3", phase: "dev-task", at: 70, unfinished: true },
  { id: "d3b", itemId: "T-3", phase: "dev-task", at: 80 },
  // Cut off: a partial record.
  {
    id: "d4",
    itemId: "T-4",
    phase: "dev-task",
    at: 90,
    agents: ["general-purpose"],
    unfinished: true,
  },
  { id: "r1", itemId: "o/a#11", phase: "review", at: 100 },
  {
    id: "r2",
    itemId: "o/b#22",
    phase: "review",
    at: 110,
    agents: ["shipwright:code-reviewer"],
  },
  {
    id: "r3",
    itemId: "o/c#33",
    phase: "review",
    at: 120,
    agents: ["custom-reviewer"],
  },
  { id: "p1", itemId: "o/a#11", phase: "patch", at: 130 },
  { id: "p2", itemId: "T-2", phase: "patch", at: 140 },
];

const FACTS: AdherenceFactRows = {
  tasks: [
    task("T-1", "o/a", 11, { docsSkipReason: "no docs touched" }),
    task("T-2", "o/b", 22, {
      blockedReason: "waiting on access",
      blockedReasonCode: "needs_access",
    }),
    task("T-3", "o/a", 13),
    task("T-4", "o/b", 14),
  ],
  prs: [pr("o/a", 11), pr("o/b", 22), pr("o/c", 33)],
  // p1 and p2: review-path runs that pushed and dispatched nothing.
  prRunFacts: [
    ["o/a", 11, 132],
    ["o/b", 22, 142],
  ].map(([repo, prNumber, min]) => ({
    repo,
    prNumber,
    lifecycleEvents: [
      { method: "patch", at: iso(Number(min)), commitChanged: true },
    ],
    resolvedFindings: [{ at: iso(Number(min)) }],
    // r1's PR has a scan status; r2's and r3's have none.
    privateScanStatuses: repo === "o/a" ? ["unchanged"] : [],
  })),
  checks: [
    {
      taskId: "T-1",
      status: "skipped",
      checkName: "lint",
      reasonCategory: "learned_skip",
      learnedFromCategory: "missing_tool",
    },
  ],
  taskGateEvents: [
    gate({ taskId: "T-1" }, "d1", ["general-purpose"], {
      statedReasons: stated("5", "docs only change"),
    }),
    gate({ taskId: "T-3" }, "d3a", ["general-purpose"], {
      statedReasons: stated("5", "restarting"),
    }),
    gate({ taskId: "T-3" }, "d3b", ["general-purpose"], {
      statedReasons: stated("5", "done before the restart"),
    }),
  ],
  gateEvents: [
    gate({ repo: "o/a", prNumber: 11 }, "r1", ["shipwright:code-reviewer"], {
      statedReasons: stated("7", "tiny diff"),
      stepsRan: [{ step: "9.5", result: "clear" }],
    }),
  ],
  closingEvents: [
    {
      taskId: "T-1",
      runId: "d1",
      statedReasons: stated("6.5", "nothing to compare"),
    },
    {
      repo: "o/a",
      prNumber: 11,
      runId: "p1",
      statedReasons: stated("5b", "no findings to fix"),
    },
  ],
};

const key = (r: SkippedStepRow) =>
  [
    r.runId,
    r.stepNumber,
    r.status,
    r.reason,
    r.reasonSource,
    r.repo,
    r.prNumber,
  ].join(" | ");

const read = (
  service: AdherenceService,
  window: { repo?: string; limit?: number; offset?: number } = {},
) =>
  adherenceSkippedSteps(service, {
    scope: ALL_ACCOUNTS,
    limit: 1000,
    ...window,
  });

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("adherenceSkippedSteps over the bulk facts", () => {
  it("builds the rows the per-run builder builds", async () => {
    const expected = await perRunRows(RUNS, FACTS);
    const page = await read(bulkService(RUNS, FACTS).service);

    expect(page.rows).toEqual(expected);
    expect(page.total).toBe(expected.length);
    // The fixture reaches every kind of row; neither side is trivial.
    const keys = expected.map(key);
    for (const row of [
      "d1 | 5 | skipped | docs only change | self-reported | o/a | 11",
      "d1 | 6.5 | skipped | nothing to compare | self-reported | o/a | 11",
      "d1 | 8 | skipped | learned_skip (learned from missing_tool) | verification-check | o/a | 11",
      "d1 | 8.5 | skipped | no docs touched | docs-skip | o/a | 11",
      "d2a | 5 | skipped | blocked: waiting on access [needs_access] | task-blocked | o/b | 22",
      "d2d | 5 | skipped | blocked: waiting on access [needs_access] | task-blocked | o/b | 22",
      "d3a | 5 | unmeasured | run did not finish; no record |  | o/a | 13",
      "d3b | 5 | unmeasured | done before the restart | self-reported | o/a | 13",
      "d4 | 6.5 | unmeasured | run did not finish; no record |  | o/b | 14",
      "r1 | 7 | skipped | tiny diff | self-reported | o/a | 11",
      "r3 | 7 | unmeasured | reviewer list at the time is not known |  | o/c | 33",
      "p1 | 5b | skipped | no findings to fix | self-reported | o/a | 11",
      "r2 | 10.4 | unmeasured | no scan status stored |  | o/b | 22",
      "r3 | 10.4 | unmeasured | no scan status stored |  | o/c | 33",
    ]) {
      expect(keys).toContain(row);
    }
    expect(keys.some((k) => k.startsWith("p2 | 5b | skipped"))).toBe(true);
    // Merged session and did-nothing run: no row of their own.
    expect(expected.some((r) => r.runId === "d2c")).toBe(false);
    expect(expected.some((r) => r.runId === "d1-idle")).toBe(false);
    // A stored scan status: no 10.4 row.
    expect(keys.some((k) => k.startsWith("r1 | 10.4"))).toBe(false);
  });

  it("filters by repo and pages the same rows", async () => {
    const expected = await perRunRows(RUNS, FACTS);
    const { service } = bulkService(RUNS, FACTS);

    const inRepo = expected.filter((r) => r.repo === "o/b");
    expect(inRepo.length).toBeGreaterThan(0);
    const filtered = await read(service, { repo: "o/b" });
    expect(filtered.rows).toEqual(inRepo);

    const paged = await read(service, { limit: 3, offset: 2 });
    expect(paged.rows).toEqual(expected.slice(2, 5));
    expect([paged.total, paged.nextOffset]).toEqual([expected.length, 5]);
  });

  it("makes the same number of requests for 1 item and for 30", async () => {
    const measure = async (items: number) => {
      const runs: Run[] = [];
      const facts: AdherenceFactRows = { tasks: [], prs: [] };
      for (let i = 1; i <= items; i++) {
        facts.tasks.push(task(`T-${i}`, "o/r", i));
        facts.prs?.push(pr("o/r", i));
        runs.push(
          { id: `d${i}`, itemId: `T-${i}`, phase: "dev-task", at: i },
          { id: `r${i}`, itemId: `o/r#${i}`, phase: "review", at: i },
          { id: `p${i}`, itemId: `o/r#${i}`, phase: "patch", at: i },
          {
            id: `s${i}`,
            itemId: `T-${i}`,
            phase: "dev-task",
            at: i,
            skipReason: "no-ready-task",
          },
        );
      }
      const bulk = bulkService(runs, facts);
      const page = await read(bulk.service);
      expect(page.total).toBeGreaterThan(items);
      return { requests: bulk.requests, perItem: bulk.perItem };
    };

    const one = await measure(1);
    const many = await measure(30);
    expect(one.perItem).toEqual([]);
    expect(many.perItem).toEqual([]);
    // One facts walk (a tasks page and a prs page), shared by the commands.
    expect(one.requests).toEqual(["/adherence-facts", "/adherence-facts"]);
    expect(many.requests).toEqual(one.requests);
  });

  it("sets truncated when the facts read fails part way", async () => {
    const { service, perItem } = bulkService(RUNS, FACTS, (url) =>
      url.searchParams.get("cursor") === "prs:0"
        ? new Response("{}", { status: 500 })
        : adherenceFactsResponse(url, FACTS),
    );
    const page = await read(service);

    expect(page.truncated).toBe(true);
    // Rows are still served, without the facts: no repo.
    expect(page.rows.length).toBeGreaterThan(0);
    expect(
      page.rows.every((r) => r.reasonSource !== "verification-check"),
    ).toBe(true);
    expect(page.rows.find((r) => r.runId === "d1")?.repo).toBeNull();
    expect(perItem).toEqual([]);
  });

  it("leaves truncated out when the facts read completes", async () => {
    const page = await read(bulkService(RUNS, FACTS).service);
    expect(page).not.toHaveProperty("truncated");
  });
});
