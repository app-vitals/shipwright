/**
 * metrics/src/api.export.smoke.test.ts
 * Smoke (metrics-operations-tab-6.2): the five CSV export routes' contracts
 * through app.request() with the real TaskStoreProvider over the two-account
 * recorded fixture — session-only access, account scoping, headers, body,
 * header-only empty exports, and the 404 on the public surface.
 */

import { describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import {
  type SkippedRunLike,
  type SkippedRunStepLike,
  skippedStepRows,
} from "../../admin/src/coding/adherence-skipped-rows.ts";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";
import {
  ACC_A,
  ACC_B,
  twoAccountDataset,
} from "./fixtures/two-account-fixtures.ts";
import type { AdminMetricsClient } from "./lib/admin-metrics-client.ts";
import { CSV_END_MARKER } from "./lib/csv.ts";
import type { ReviewPassVersionRecord } from "./lib/task-store-client.ts";
import {
  FixedClock,
  makeAccountsClientMock,
  makeConsoleSessionsFake,
} from "./lib/test-helpers.ts";
import { QUALITY_EXPORT_GROUPS } from "./metrics-provider.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";
import { RecordedTaskStoreClient } from "./providers/task-store-recorded.ts";

const SECRET = "test-session-secret-at-least-32-chars!!";
const BEARER = "sk_test_all";
const ANCHOR = "2026-06-10T12:00:00.000Z";
const DATA = twoAccountDataset(ANCHOR);
const GROUPS = [
  "merged-prs",
  "headline",
  "system-crons",
  "coverage",
  "readiness",
] as const;

const admin: AdminMetricsClient = {
  adherenceSummary: async () => {
    throw new Error("adherence summary is not read here");
  },
  cronRunTokenStats: async () => {
    throw new Error("export must not read cron-run stats");
  },
};

function buildApp(
  tasks = DATA.tasks,
  cronTasks = DATA.cronTasks,
  principal: { accountId: string; role: "owner" | "member" } = {
    accountId: ACC_A,
    role: "member",
  },
  quality: {
    enabled?: boolean;
    prs?: unknown[];
    findings?: unknown[];
    adherence?: AdminMetricsClient["adherenceSummary"];
    adherenceSkippedSteps?: AdminMetricsClient["adherenceSkippedSteps"];
    passVersions?: Record<string, ReviewPassVersionRecord[]>;
  } = {},
) {
  const accounts = {
    ...makeAccountsClientMock(async () => []),
    lookupPrincipal: async (id: string) => ({ id, ...principal }),
    listAccounts: async () => [
      { id: ACC_A, name: "A" },
      { id: ACC_B, name: "B" },
    ],
  };
  const provider = new TaskStoreProvider(
    new RecordedTaskStoreClient(
      tasks,
      (quality.prs ?? DATA.prs) as never,
      [],
      DATA.systemCrons,
      cronTasks,
      undefined,
      true,
      undefined,
      [],
      2,
      [],
      undefined,
      [],
      [],
      undefined,
      (quality.findings ?? []) as never,
      {},
      [],
      [],
      quality.passVersions ?? {},
    ),
    {
      ...admin,
      ...(quality.adherence ? { adherenceSummary: quality.adherence } : {}),
      ...(quality.adherenceSkippedSteps
        ? { adherenceSkippedSteps: quality.adherenceSkippedSteps }
        : {}),
    },
    FixedClock(ANCHOR),
    undefined,
    0,
  );
  return createMetricsApp(
    new Map([[BEARER, { name: "svc", scope: "*" }]]),
    accounts,
    {
      provider,
      sessionSecret: SECRET,
      consoleSessions: makeConsoleSessionsFake(),
      qualityTabEnabled: quality.enabled ?? false,
    },
  );
}

async function session(extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await sign(
    {
      userId: "u1",
      email: "u@example.com",
      iat: now,
      exp: now + 3600,
      ...extra,
    },
    SECRET,
    "HS256",
  );
  return { Cookie: `admin_session=${jwt}` };
}

/** Data lines of a CSV body, without the header and the end marker. */
function dataLines(text: string): string[] {
  const lines = text.split("\r\n").filter((l) => l !== "");
  expect(lines.at(-1)?.startsWith(CSV_END_MARKER)).toBe(true);
  return lines.slice(1, -1);
}

const path = (g: string, q = "") => `/metrics/export/${g}?preset=7d${q}`;

describe("export routes — auth", () => {
  for (const g of GROUPS) {
    test(`${g}: session gets text/csv attachment with a header row`, async () => {
      const res = await buildApp().request(
        `/metrics/export/${g}?from=2026-06-03&to=2026-06-10`,
        { headers: await session() },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/csv");
      const disp = res.headers.get("content-disposition") ?? "";
      expect(disp).toStartWith("attachment;");
      expect(disp).toContain(g);
      expect(disp).toContain(ACC_A);
      expect(disp).toContain("2026-06-03");
      expect(disp).toContain("2026-06-10");
      const text = await res.text();
      expect(text.split("\r\n")[0]).not.toBe("");
    });

    test(`${g}: bearer-only key is refused, no auth is 401`, async () => {
      const app = buildApp();
      const bearer = await app.request(path(g), {
        headers: { Authorization: `Bearer ${BEARER}` },
      });
      expect([401, 403]).toContain(bearer.status);
      expect((await app.request(path(g))).status).toBe(401);
    });

    test(`${g}: the public surface does not serve it`, async () => {
      const pub = createPublicMetricsApp({ query: async () => ({}) as never });
      for (const p of [`/public/metrics/export/${g}`, `/metrics/export/${g}`]) {
        expect((await pub.request(p)).status).toBe(404);
      }
    });
  }
});

describe("export routes — scoping and body", () => {
  test("member export holds only own-account rows, no account column", async () => {
    const res = await buildApp().request(path("headline"), {
      headers: await session(),
    });
    const text = await res.text();
    expect(text.split("\r\n")[0]).toStartWith("id,title,");
    const lines = dataLines(text);
    expect(lines.map((l) => l.split(",")[0]).sort()).toEqual(
      [
        "SC-cron-a-20260610T000000Z-o-n",
        "SC-cron-shared-20260610T010000Z-o-n",
        "TA-1.1",
      ].sort(),
    );
  });

  test("another account is 403 for a member", async () => {
    const res = await buildApp().request(
      path("merged-prs", `&accountId=${ACC_B}`),
      {
        headers: await session(),
      },
    );
    expect(res.status).toBe(403);
  });

  test("admin all-accounts export has an account column; single account does not", async () => {
    const app = buildApp();
    const all = await (
      await app.request(path("merged-prs"), {
        headers: await session({ isAdmin: true }),
      })
    ).text();
    expect(all.split("\r\n")[0]).toStartWith("account,repo,number,");
    const accounts = new Set(dataLines(all).map((l) => l.split(",")[0]));
    expect(accounts).toEqual(new Set([ACC_A, ACC_B]));

    const one = await (
      await app.request(path("merged-prs", `&accountId=${ACC_B}`), {
        headers: await session({ isAdmin: true }),
      })
    ).text();
    expect(one.split("\r\n")[0]).toStartWith("repo,number,");
    expect(one.split("\r\n")[0]).not.toContain("account");
    expect(dataLines(one).length).toBeGreaterThan(0);
  });

  test("merged PRs carry the linked task", async () => {
    const text = await (
      await buildApp().request(path("merged-prs"), { headers: await session() })
    ).text();
    expect(dataLines(text)).toEqual([
      expect.stringMatching(
        /^org\/shared,1,Change 1,shipwright,bot,.*,TA-1\.1$/,
      ),
    ]);
  });

  test("system crons classify outcome with the shared bucket rules", async () => {
    const text = await (
      await buildApp().request(path("system-crons"), {
        headers: await session(),
      })
    ).text();
    expect(text.split("\r\n")[0]).toBe(
      "cron,repo,outcome,pr_number,created_at",
    );
    for (const l of dataLines(text)) expect(l).toContain(",shipped,");
  });

  test("an empty export is the header row only", async () => {
    const text = await (
      await buildApp([], []).request(path("headline"), {
        headers: await session(),
      })
    ).text();
    expect(dataLines(text)).toEqual([]);
    expect(text.split("\r\n")[0]).toStartWith("id,title,");
  });

  test("a bad range is 400", async () => {
    const res = await buildApp().request(
      "/metrics/export/headline?from=2026-06-10",
      {
        headers: await session(),
      },
    );
    expect(res.status).toBe(400);
  });
});

// ─── Quality export group (metrics-quality-tab-6.1) ──────────────────────────

const QUALITY_PATH = "/metrics/export/quality/perfect-pr?preset=7d";
const QUALITY_HEADER =
  "repo,number,title,opened_at,merged_at,commits_at_open,commits_at_merge,ci_fix_attempts,review_rounds,patch_rounds,commits_verdict,ci_verdict,review_verdict,outcome,parts_missed,tasks,entry_point,plugin_version";

function qualityPr(accountId: string, n: number) {
  return {
    id: `q${accountId}${n}`,
    accountId,
    repo: "org/shared",
    prNumber: n,
    state: "merged",
    origin: "shipwright",
    title: `Quality ${n}`,
    createdAt: "2026-06-08T00:00:00.000Z",
    mergedAt: "2026-06-09T00:00:00.000Z",
    verdictOutcome: "perfect",
    verdictCommits: "pass",
    verdictCi: "pass",
    verdictReview: "pass",
  };
}

const QUALITY_PRS = [
  qualityPr(ACC_A, 41),
  qualityPr(ACC_A, 42),
  qualityPr(ACC_B, 51),
];

function qualityApp(enabled = true) {
  return buildApp(DATA.tasks, DATA.cronTasks, undefined, {
    enabled,
    prs: QUALITY_PRS,
  });
}

describe("quality export group", () => {
  test("switch on: a session gets text/csv with the documented header and its own rows", async () => {
    const res = await qualityApp().request(QUALITY_PATH, {
      headers: await session(),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    const disp = res.headers.get("content-disposition") ?? "";
    expect(disp).toStartWith("attachment;");
    expect(disp).toContain("perfect-pr");
    expect(disp).toContain(ACC_A);
    const text = await res.text();
    expect(text.split("\r\n")[0]).toBe(QUALITY_HEADER);
    const lines = dataLines(text);
    expect(lines.map((l) => l.split(",")[1]).sort()).toEqual(["41", "42"]);
  });

  test("switch off: 404 for a session", async () => {
    const res = await qualityApp(false).request(QUALITY_PATH, {
      headers: await session(),
    });
    expect(res.status).toBe(404);
  });

  test("bearer-only is refused", async () => {
    const res = await qualityApp().request(QUALITY_PATH, {
      headers: { Authorization: `Bearer ${BEARER}` },
    });
    expect([401, 403]).toContain(res.status);
  });

  test("another account is 403 for a member", async () => {
    const res = await qualityApp().request(
      `${QUALITY_PATH}&accountId=${ACC_B}`,
      {
        headers: await session(),
      },
    );
    expect(res.status).toBe(403);
  });

  test("admin all-accounts export prepends the account column", async () => {
    const text = await (
      await qualityApp().request(QUALITY_PATH, {
        headers: await session({ isAdmin: true }),
      })
    ).text();
    expect(text.split("\r\n")[0]).toBe(`account,${QUALITY_HEADER}`);
    expect(new Set(dataLines(text).map((l) => l.split(",")[0]))).toEqual(
      new Set([ACC_A, ACC_B]),
    );
  });

  test("plugin_version: the PR's patch stamp, else the linked task's stamp, else blank", async () => {
    const stamped = [
      { ...qualityPr(ACC_A, 41), patchPluginVersion: "1.2.0" },
      qualityPr(ACC_A, 42),
      qualityPr(ACC_A, 43),
    ];
    // Task 42 is the one linked task that carries a dev-task stamp.
    const linkedTask = {
      ...DATA.tasks[0],
      id: "TA-STAMP-42",
      repo: "org/shared",
      pr: 42,
      pluginVersion: "1.1.0",
    };
    const res = await buildApp(
      [...DATA.tasks, linkedTask],
      DATA.cronTasks,
      undefined,
      {
        enabled: true,
        prs: stamped,
      },
    ).request(QUALITY_PATH, { headers: await session() });
    expect(res.status).toBe(200);
    const rows = dataLines(await res.text());
    const version = (n: string) =>
      rows
        .find((l) => l.split(",")[1] === n)
        ?.split(",")
        .at(-1);
    expect(version("41")).toBe("1.2.0");
    expect(version("42")).toBe("1.1.0");
    expect(version("43")).toBe("");
  });
});

// ─── Reviewers findings export (metrics-quality-tab-6.4) ─────────────────────

const REVIEWERS_PATH = "/metrics/export/quality/reviewers?preset=7d";
const REVIEWERS_HEADER =
  "repo,pr_number,pass,reviewers,verification,posted,file,line,title,severity,category,confidence,criteria_coverage,plugin_version,thread_id,outcome";

function finding(accountId: string, n: number, title = `Finding ${n}`) {
  return {
    id: `f${accountId}${n}`,
    accountId,
    prRecordId: `q${accountId}${n}`,
    repo: "org/shared",
    passKey: "commit:abc",
    reviewers: ["shipwright:code-reviewer", "example:security-reviewer"],
    verification: "verified",
    posted: true,
    file: "src/a.ts",
    line: 7,
    title,
    severity: "critical",
    category: "security",
    confidence: 90,
    criteriaCoverage: "not_named",
    threadId: "PRRT_9",
    outcome: "open at merge",
    createdAt: "2026-06-09T00:00:00.000Z",
  };
}

// Stored before severity, category and confidence existed: the keys are absent.
function legacyFinding(accountId: string, n: number) {
  const row: Record<string, unknown> = { ...finding(accountId, n) };
  delete row.severity;
  delete row.category;
  delete row.confidence;
  delete row.criteriaCoverage;
  delete row.threadId;
  delete row.outcome;
  return row;
}

const FINDINGS = [
  finding(ACC_A, 41),
  finding(ACC_A, 42, "=SUM(1)"),
  finding(ACC_B, 51),
];

function reviewersApp(
  enabled = true,
  findings: unknown[] = FINDINGS,
  passVersions: Record<string, ReviewPassVersionRecord[]> = {},
) {
  return buildApp(DATA.tasks, DATA.cronTasks, undefined, {
    enabled,
    prs: QUALITY_PRS,
    findings,
    passVersions,
  });
}

describe("reviewers export group", () => {
  test("switch on: header, own-account rows, formula-neutralised title", async () => {
    const res = await reviewersApp().request(REVIEWERS_PATH, {
      headers: await session(),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    const disp = res.headers.get("content-disposition") ?? "";
    expect(disp).toStartWith("attachment;");
    expect(disp).toContain("reviewers");
    const text = await res.text();
    expect(text.split("\r\n")[0]).toBe(REVIEWERS_HEADER);
    const lines = dataLines(text);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      "org/shared,41,commit:abc,shipwright:code-reviewer;example:security-reviewer,verified,true,src/a.ts,7,Finding 41,critical,security,90,not_named,,PRRT_9,open at merge",
    );
    expect(
      lines[1]?.includes(
        ",'=SUM(1),critical,security,90,not_named,,PRRT_9,open at merge",
      ),
    ).toBe(true);
  });

  test("populated and pre-existing rows: new columns filled or blank", async () => {
    const res = await reviewersApp(true, [
      finding(ACC_A, 44),
      legacyFinding(ACC_A, 41),
    ]).request(REVIEWERS_PATH, { headers: await session() });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.split("\r\n")[0]).toBe(REVIEWERS_HEADER);
    const lines = dataLines(text);
    expect(lines).toHaveLength(2);
    expect(
      lines[0]?.endsWith(
        ",Finding 44,critical,security,90,not_named,,PRRT_9,open at merge",
      ),
    ).toBe(true);
    expect(lines[1]).toBe(
      "org/shared,41,commit:abc,shipwright:code-reviewer;example:security-reviewer,verified,true,src/a.ts,7,Finding 41,,,,,,,",
    );
  });

  test("plugin_version: the finding's review pass stamp, blank when the pass has none", async () => {
    const res = await reviewersApp(
      true,
      [finding(ACC_A, 41), finding(ACC_A, 42)],
      {
        [`q${ACC_A}41`]: [
          { passKey: "commit:abc", pluginVersion: "1.3.0" },
          { passKey: "commit:other", pluginVersion: "1.2.0" },
        ],
        [`q${ACC_A}42`]: [{ passKey: "commit:abc", pluginVersion: null }],
      },
    ).request(REVIEWERS_PATH, { headers: await session() });
    expect(res.status).toBe(200);
    const lines = dataLines(await res.text());
    expect(lines.map((l) => l.split(",").at(-3))).toEqual(["1.3.0", ""]);
  });

  test("switch off: 404 for a session", async () => {
    const res = await reviewersApp(false).request(REVIEWERS_PATH, {
      headers: await session(),
    });
    expect(res.status).toBe(404);
  });

  test("bearer-only is refused", async () => {
    const res = await reviewersApp().request(REVIEWERS_PATH, {
      headers: { Authorization: `Bearer ${BEARER}` },
    });
    expect([401, 403]).toContain(res.status);
  });

  test("another account is 403 for a member", async () => {
    const res = await reviewersApp().request(
      `${REVIEWERS_PATH}&accountId=${ACC_B}`,
      { headers: await session() },
    );
    expect(res.status).toBe(403);
  });

  test("admin all-accounts export prepends the account column", async () => {
    const text = await (
      await reviewersApp().request(REVIEWERS_PATH, {
        headers: await session({ isAdmin: true }),
      })
    ).text();
    expect(text.split("\r\n")[0]).toBe(`account,${REVIEWERS_HEADER}`);
    expect(new Set(dataLines(text).map((l) => l.split(",")[0]))).toEqual(
      new Set([ACC_A, ACC_B]),
    );
  });
});

// ─── Quality export group: back to the plan (metrics-quality-tab-6.5) ───────

const PLAN_PATH = "/metrics/export/quality/plan?preset=7d";
const PLAN_HEADER =
  "id,title,session,plan,spec,planned_model,planned_complexity,pr_number,outcome,entry_point";

function planTask(accountId: string, n: number, pr: number | null) {
  return {
    id: `PT-${accountId}-${n}`,
    accountId,
    title: `Plan task ${n}`,
    status: "merged",
    repo: "org/shared",
    session: "sess",
    planDocumentId: "doc-plan",
    specDocumentId: "doc-spec",
    model: "sonnet",
    complexity: 3,
    pr,
    createdAt: "2026-06-08T00:00:00.000Z",
    startedAt: "2026-06-08T01:00:00.000Z",
    mergedAt: "2026-06-09T00:00:00.000Z",
  };
}

function planApp(enabled = true) {
  return buildApp(
    [
      planTask(ACC_A, 1, 41),
      planTask(ACC_A, 2, null),
      planTask(ACC_B, 3, 51),
    ] as never,
    [],
    undefined,
    { enabled, prs: QUALITY_PRS },
  );
}

describe("quality plan export group", () => {
  test("switch on: documented header, own rows, PR outcome", async () => {
    const res = await planApp().request(PLAN_PATH, {
      headers: await session(),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition") ?? "").toContain("plan");
    const text = await res.text();
    expect(text.split("\r\n")[0]).toBe(PLAN_HEADER);
    const lines = dataLines(text);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      `PT-${ACC_A}-1,Plan task 1,sess,doc-plan,doc-spec,sonnet,3,41,perfect,prd`,
    );
    expect(lines[1]).toBe(
      `PT-${ACC_A}-2,Plan task 2,sess,doc-plan,doc-spec,sonnet,3,,,prd`,
    );
  });

  test("switch off: 404 for a session", async () => {
    const res = await planApp(false).request(PLAN_PATH, {
      headers: await session(),
    });
    expect(res.status).toBe(404);
  });

  test("bearer-only is refused", async () => {
    const res = await planApp().request(PLAN_PATH, {
      headers: { Authorization: `Bearer ${BEARER}` },
    });
    expect([401, 403]).toContain(res.status);
  });

  test("another account is 403 for a member", async () => {
    const res = await planApp().request(`${PLAN_PATH}&accountId=${ACC_B}`, {
      headers: await session(),
    });
    expect(res.status).toBe(403);
  });

  test("admin all-accounts export prepends the account column", async () => {
    const text = await (
      await planApp().request(PLAN_PATH, {
        headers: await session({ isAdmin: true }),
      })
    ).text();
    expect(text.split("\r\n")[0]).toBe(`account,${PLAN_HEADER}`);
  });
});

// ─── Quality export group: adherence (metrics-quality-tab-6.2) ──────────────

const ADHERENCE_PATH = "/metrics/export/quality/adherence?preset=7d";
const ADHERENCE_HEADER =
  "command,step,proof_kind,followed,skipped,skipped_with_reason,skipped_no_reason,unmeasured,plugin_version,skipped_no_reason_given,skipped_not_recorded";

function adherenceApp(enabled = true) {
  return buildApp(DATA.tasks, DATA.cronTasks, undefined, {
    enabled,
    adherence: async () => ({
      from: null,
      to: null,
      accountId: ACC_A,
      commands: [
        {
          command: "dev-task",
          runs: 5,
          adherentRuns: 3,
          steps: [
            {
              stepNumber: "6",
              title: "Simplify",
              proofKind: "print",
              followed: 4,
              skipped: 5,
              skippedWithReason: 2,
              skippedNoReason: 3,
              skippedNoReasonGiven: 2,
              skippedNotRecorded: 1,
              skippedWithReasonBySource: { "self-reported": 2 },
              unmeasured: 0,
            },
            {
              stepNumber: "9",
              title: "=Push",
              proofKind: "agent",
              followed: 5,
              skipped: 0,
              skippedWithReason: 0,
              skippedNoReason: 0,
              skippedWithReasonBySource: {} as Record<string, number>,
              unmeasured: 2,
            },
          ],
        },
        { command: "review", runs: 0, adherentRuns: 0, steps: [] },
      ],
    }),
  });
}

describe("quality adherence export group", () => {
  test("switch on: documented header, one line per command and step", async () => {
    const res = await adherenceApp().request(ADHERENCE_PATH, {
      headers: await session(),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition") ?? "").toContain("adherence");
    const text = await res.text();
    expect(text.split("\r\n")[0]).toBe(ADHERENCE_HEADER);
    // The summary aggregates runs, so no single plugin version applies: blank.
    // The second step has no no-reason split, as from an older admin service:
    // its two new cells are blank.
    expect(dataLines(text)).toEqual([
      "dev-task,Simplify,print,4,5,2,3,0,,2,1",
      "dev-task,'=Push,agent,5,0,0,0,2,,,",
    ]);
  });

  test("switch off: 404 for a session", async () => {
    const res = await adherenceApp(false).request(ADHERENCE_PATH, {
      headers: await session(),
    });
    expect(res.status).toBe(404);
  });

  test("bearer-only is refused", async () => {
    const res = await adherenceApp().request(ADHERENCE_PATH, {
      headers: { Authorization: `Bearer ${BEARER}` },
    });
    expect([401, 403]).toContain(res.status);
  });

  test("another account is 403 for a member", async () => {
    const res = await adherenceApp().request(
      `${ADHERENCE_PATH}&accountId=${ACC_B}`,
      { headers: await session() },
    );
    expect(res.status).toBe(403);
  });

  test("admin all-accounts export prepends the account column", async () => {
    const text = await (
      await adherenceApp().request(ADHERENCE_PATH, {
        headers: await session({ isAdmin: true }),
      })
    ).text();
    expect(text.split("\r\n")[0]).toBe(`account,${ADHERENCE_HEADER}`);
  });
});

// ─── Quality export group: skipped steps per run (adherence-reasons-3.2) ─────

const SKIPPED_PATH = "/metrics/export/quality/adherence-skipped?preset=7d";
const SKIPPED_HEADER =
  "command,run_id,started_at,repo,pr_number,step,step_title,reason,reason_source";

type SkippedParams = Parameters<
  NonNullable<AdminMetricsClient["adherenceSkippedSteps"]>
>[0];

/**
 * The admin paged read over per-run rows: the real row builder, sliced into
 * pages of at most `pageSize`.
 */
function pagedSkipped(
  runsFor: (params: SkippedParams) => SkippedRunLike[],
  pageSize = 1000,
): NonNullable<AdminMetricsClient["adherenceSkippedSteps"]> {
  return async (params) => {
    const all = skippedStepRows(runsFor(params));
    const offset = params.offset ?? 0;
    const rows = all.slice(offset, offset + pageSize);
    const end = offset + rows.length;
    return {
      from: params.from ?? null,
      to: params.to ?? null,
      accountId: params.accountId ?? null,
      command: null,
      repo: null,
      agent: null,
      total: all.length,
      limit: params.limit ?? 100,
      offset,
      nextOffset: end < all.length ? end : null,
      rows,
    };
  };
}

function skippedApp(enabled = true, calls: unknown[] = [], pageSize?: number) {
  return buildApp(DATA.tasks, DATA.cronTasks, undefined, {
    enabled,
    adherenceSkippedSteps: pagedSkipped((params) => {
      calls.push(params);
      if (params.command !== "dev-task") return [];
      return [
        {
          runId: "run-1",
          command: "dev-task",
          startedAt: "2026-06-09T10:00:00.000Z",
          pr: { repo: "org/repo", number: 7 },
          state: "counted",
          steps: [
            { stepNumber: "6", title: "Simplify", status: "ran" },
            {
              stepNumber: "8.5",
              title: "Docs, refresh",
              status: "skipped",
              reason: "not recorded",
            },
            {
              stepNumber: "6.5",
              title: "Spec check",
              status: "skipped",
              reason: "spec was trivial",
              reasonSource: "self-reported",
            },
          ],
        },
        {
          runId: "run-2",
          command: "dev-task",
          startedAt: null,
          pr: null,
          state: "did nothing",
          steps: [],
          reason: "nothing ready",
        },
      ];
    }, pageSize),
  });
}

describe("quality adherence-skipped export group", () => {
  test("separate runs on one item are separate lines", async () => {
    const step = (status: "ran" | "skipped") => ({
      stepNumber: "7",
      title: "Dispatch",
      status,
      ...(status === "skipped" ? { reason: "not recorded" } : {}),
    });
    const run = (
      runId: string,
      startedAt: string,
      status: "ran" | "skipped",
    ) => ({
      runId,
      command: "review",
      startedAt,
      pr: { repo: "org/repo", number: 7 },
      state: "counted" as const,
      steps: [step(status)],
    });
    const app = buildApp(DATA.tasks, DATA.cronTasks, undefined, {
      enabled: true,
      adherenceSkippedSteps: pagedSkipped((params) =>
        params.command === "review"
          ? [
              run("rv-1", "2026-06-09T10:00:00.000Z", "ran"),
              run("rv-2", "2026-06-09T12:00:00.000Z", "skipped"),
              run("rv-3", "2026-06-09T13:00:00.000Z", "skipped"),
            ]
          : [],
      ),
    });
    const res = await app.request(SKIPPED_PATH, { headers: await session() });
    expect(dataLines(await res.text())).toEqual([
      "review,rv-2,2026-06-09T12:00:00.000Z,org/repo,7,7,Dispatch,not recorded,",
      "review,rv-3,2026-06-09T13:00:00.000Z,org/repo,7,7,Dispatch,not recorded,",
    ]);
  });

  test("a cut-off run's unmeasured steps carry their reason; plain unmeasured steps are left out", async () => {
    const app = buildApp(DATA.tasks, DATA.cronTasks, undefined, {
      enabled: true,
      adherenceSkippedSteps: pagedSkipped((params) =>
        params.command !== "dev-task"
          ? []
          : [
              {
                runId: "cut",
                command: "dev-task",
                startedAt: "2026-06-09T10:00:00.000Z",
                pr: null,
                state: "counted" as const,
                steps: [
                  {
                    stepNumber: "5",
                    title: "Dispatch",
                    status: "unmeasured" as const,
                    reason: "run did not finish; no record",
                  },
                  {
                    stepNumber: "7",
                    title: "Verify",
                    status: "unmeasured" as const,
                  },
                ],
              },
            ],
      ),
    });
    const res = await app.request(SKIPPED_PATH, { headers: await session() });
    expect(dataLines(await res.text())).toEqual([
      "dev-task,cut,2026-06-09T10:00:00.000Z,,,5,Dispatch,run did not finish; no record,",
    ]);
  });

  test("header and one line per run and skipped step", async () => {
    const res = await skippedApp().request(SKIPPED_PATH, {
      headers: await session(),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    const text = await res.text();
    expect(text.split("\r\n")[0]).toBe(SKIPPED_HEADER);
    expect(dataLines(text)).toEqual([
      'dev-task,run-1,2026-06-09T10:00:00.000Z,org/repo,7,8.5,"Docs, refresh",not recorded,',
      "dev-task,run-1,2026-06-09T10:00:00.000Z,org/repo,7,6.5,Spec check,spec was trivial,self-reported",
    ]);
  });

  test("carries docs-skip and patch self-reported reasons through", async () => {
    const app = buildApp(DATA.tasks, DATA.cronTasks, undefined, {
      enabled: true,
      adherenceSkippedSteps: pagedSkipped((params) => {
        const skipped = (stepNumber: string, reason: string, src: string) => ({
          stepNumber,
          title: "Step",
          status: "skipped" as const,
          reason,
          reasonSource: src,
        });
        const run = (command: string, steps: SkippedRunStepLike[]) => ({
          runId: `${command}-1`,
          command,
          startedAt: "2026-06-09T10:00:00.000Z",
          pr: { repo: "org/repo", number: 7 },
          state: "counted" as const,
          steps,
        });
        if (params.command === "dev-task")
          return [
            run("dev-task", [skipped("8.5", "no docs affected", "docs-skip")]),
          ];
        if (params.command === "patch")
          return [
            run("patch", [
              skipped("5b", "no findings to fix", "self-reported"),
            ]),
          ];
        return [];
      }),
    });
    const res = await app.request(SKIPPED_PATH, { headers: await session() });
    expect(res.status).toBe(200);
    expect(dataLines(await res.text())).toEqual([
      "dev-task,dev-task-1,2026-06-09T10:00:00.000Z,org/repo,7,8.5,Step,no docs affected,docs-skip",
      "patch,patch-1,2026-06-09T10:00:00.000Z,org/repo,7,5b,Step,no findings to fix,self-reported",
    ]);
  });

  test("switch off: 404 for a session", async () => {
    const res = await skippedApp(false).request(SKIPPED_PATH, {
      headers: await session(),
    });
    expect(res.status).toBe(404);
  });

  test("reads each command scoped to the caller's account", async () => {
    const calls: { command: string; accountId?: string }[] = [];
    await (
      await skippedApp(true, calls).request(SKIPPED_PATH, {
        headers: await session(),
      })
    ).text();
    expect(calls.map((c) => c.command)).toEqual([
      "dev-task",
      "review",
      "patch",
    ]);
    expect(calls.every((c) => c.accountId === ACC_A)).toBe(true);
  });

  test("passes the requested range to every command's read", async () => {
    const calls: { command: string; from?: string; to?: string }[] = [];
    await (
      await skippedApp(true, calls).request(
        "/metrics/export/quality/adherence-skipped?from=2026-06-03&to=2026-06-10",
        { headers: await session() },
      )
    ).text();
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.from).toBe("2026-06-03T07:00:00.000Z");
      expect(c.to).toBe("2026-06-11T06:59:59.999Z");
    }
  });

  test("follows nextOffset and returns every row", async () => {
    const calls: { command?: string; offset?: number }[] = [];
    const res = await skippedApp(true, calls, 1).request(SKIPPED_PATH, {
      headers: await session(),
    });
    const text = await res.text();
    expect(dataLines(text)).toEqual([
      'dev-task,run-1,2026-06-09T10:00:00.000Z,org/repo,7,8.5,"Docs, refresh",not recorded,',
      "dev-task,run-1,2026-06-09T10:00:00.000Z,org/repo,7,6.5,Spec check,spec was trivial,self-reported",
    ]);
    expect(text).toContain("# end,2");
    expect(calls.map((c) => [c.command, c.offset])).toEqual([
      ["dev-task", 0],
      ["dev-task", 1],
      ["review", 0],
      ["patch", 0],
    ]);
  });

  test("from equal to to exports that one day", async () => {
    const calls: { from?: string; to?: string }[] = [];
    const res = await skippedApp(true, calls).request(
      "/metrics/export/quality/adherence-skipped?from=2026-06-09&to=2026-06-09",
      { headers: await session() },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(
      "2026-06-09_to_2026-06-09.csv",
    );
    expect(dataLines(await res.text())).toHaveLength(2);
    for (const c of calls) {
      expect(c.from).toBe("2026-06-09T07:00:00.000Z");
      expect(c.to).toBe("2026-06-10T06:59:59.999Z");
    }
  });

  test("from after to is a 400", async () => {
    const res = await skippedApp().request(
      "/metrics/export/quality/adherence-skipped?from=2026-06-10&to=2026-06-09",
      { headers: await session() },
    );
    expect(res.status).toBe(400);
  });

  test("every other export group still rejects equal dates", async () => {
    const app = skippedApp();
    const headers = await session();
    for (const group of [...GROUPS, ...QUALITY_EXPORT_GROUPS]) {
      if (group === "quality/adherence-skipped") continue;
      const res = await app.request(
        `/metrics/export/${group}?from=2026-06-09&to=2026-06-09`,
        { headers },
      );
      expect([group, res.status]).toEqual([group, 400]);
    }
  });

  test("a truncated read fails the file: no end line", async () => {
    const page = pagedSkipped(() => []);
    const app = buildApp(DATA.tasks, DATA.cronTasks, undefined, {
      enabled: true,
      adherenceSkippedSteps: async (params) => ({
        ...(await page(params)),
        truncated: true,
      }),
    });
    const res = await app.request(SKIPPED_PATH, { headers: await session() });
    await expect(res.text()).rejects.toThrow("truncated");
  });

  test("another account is 403 for a member", async () => {
    const res = await skippedApp().request(
      `${SKIPPED_PATH}&accountId=${ACC_B}`,
      { headers: await session() },
    );
    expect(res.status).toBe(403);
  });
});
