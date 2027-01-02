/**
 * metrics/src/api.blocks.smoke.test.ts
 * Smoke: GET /metrics/quality/blocks and its CSV export — contract, account,
 * repo and subject-kind scoping, full paging, 404 while the Quality tab is off
 * and absence from the public app. Real TaskStoreProvider over a recorded
 * task-store double; no mock.module(), no globals.
 */

import { describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import { createMetricsApp, createPublicMetricsApp } from "./api.ts";
import { CSV_END_MARKER } from "./lib/csv.ts";
import type {
  BlockEpisodeRecord,
  BlockSummaryRecord,
} from "./lib/task-store-client.ts";
import {
  FixedClock,
  makeAccountsClientMock,
  makeConsoleSessionsFake,
} from "./lib/test-helpers.ts";
import type { MetricsProvider } from "./metrics-provider.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";
import {
  CallCountingTaskStoreClient,
  RecordedAdminMetricsClient,
  RecordedTaskStoreClient,
} from "./providers/task-store-recorded.ts";
import { BlockedWorkResultSchema } from "./schemas.ts";

const SECRET = "test-session-secret-at-least-32-chars!!";
const ACC_A = "acct_a";
const ACC_B = "acct_b";
const ZERO_AGG = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
  total: 0,
};

const group = (key: string, episodes: number, open = 0) => ({
  key,
  episodes,
  groupKeys: 0,
  open,
  totalDurationMs: episodes * 1000,
  medianDurationMs: 1000,
  p90DurationMs: 1000,
});

const SUMMARY: BlockSummaryRecord = {
  byReasonCode: [
    { ...group("main_red", 61, 2), category: "ci", resolver: "either" },
    {
      ...group("unclassified", 13, 1),
      category: "unnamed",
      resolver: "unknown",
    },
  ],
  byResolver: [],
  byEndedBy: [],
  reasonSources: {
    sent: 40,
    parsed: 15,
    missing: 5,
    notRecorded: 14,
    missingByMethod: [
      { method: "update", episodes: 4 },
      { method: "unknown", episodes: 1 },
    ],
  },
  byCategory: [group("ci", 61, 2), group("unnamed", 13, 1)],
  trend: [
    {
      weekStart: "2026-06-08",
      categories: [
        { category: "ci", episodes: 61, totalDurationMs: 61_000 },
        { category: "unnamed", episodes: 13, totalDurationMs: 13_000 },
      ],
    },
  ],
};

function episode(
  id: string,
  over: Partial<BlockEpisodeRecord> & { accountId?: string } = {},
): BlockEpisodeRecord & { accountId: string } {
  return {
    id,
    accountId: ACC_A,
    subjectKind: "task",
    subjectId: `task-${id}`,
    repo: "org/a",
    reasonCode: "unclassified",
    reasonText: `stuck at abc${id.length}234`,
    checkName: null,
    resolver: "unknown",
    category: "unnamed",
    hitl: false,
    groupKey: null,
    endedMethod: null,
    endedActor: null,
    startTime: "2026-06-10T10:00:00.000Z",
    endTime: "2026-06-10T11:00:00.000Z",
    endedBy: "human",
    durationMs: 3_600_000,
    ...over,
  };
}

const EPISODES = [
  episode("1", {
    reasonText: "stuck at abc1234",
    reasonSource: "parsed",
    startedMethod: "fail",
  }),
  episode("2", { reasonText: "stuck at def5678", repo: "org/b" }),
  episode("3", { reasonText: "stuck at 0a1b2c3", subjectKind: "pull_request" }),
  episode("4", { reasonText: "other thing" }),
  episode("5", { reasonText: null }),
  episode("6", {
    reasonCode: "main_red",
    category: "ci",
    resolver: "either",
    reasonText: "=HYPERLINK(1), with a comma",
    endTime: null,
    endedBy: null,
    durationMs: 120_000,
  }),
  episode("7", { accountId: ACC_B, reasonText: "other account only" }),
  // Sent as `other`: counted as unnamed, so its text is listed too.
  episode("9", {
    reasonCode: "other",
    reasonText: "vendor portal needs a signature",
    repo: "org/c",
  }),
  // Before the 7-day window.
  episode("8", {
    reasonText: "before the window",
    startTime: "2026-05-01T10:00:00.000Z",
    endTime: "2026-05-01T11:00:00.000Z",
  }),
];

function makeApp(
  opts: {
    quality?: boolean;
    provider?: MetricsProvider;
    cacheTtlMs?: number;
    summary?: BlockSummaryRecord;
  } = {},
) {
  const store = new CallCountingTaskStoreClient(
    new RecordedTaskStoreClient(
      [],
      [],
      [],
      [],
      [],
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
      [],
      {},
      [],
      [],
      {},
      {
        summary: opts.summary ?? SUMMARY,
        episodes: EPISODES,
        waitingOnDependency: 5,
      },
    ),
  );
  const provider =
    opts.provider ??
    new TaskStoreProvider(
      store,
      new RecordedAdminMetricsClient({
        totals: ZERO_AGG,
        byAgent: [],
        byCron: [],
        byModel: [],
        daily: [],
        byCronModel: [],
        byPhase: [],
      }),
      FixedClock("2026-06-12T12:00:00.000Z"),
      undefined,
      opts.cacheTtlMs ?? 0,
    );
  const accounts = {
    ...makeAccountsClientMock(async () => []),
    lookupPrincipal: async (id: string) => ({
      id,
      accountId: ACC_A,
      role: "member" as const,
    }),
    listAccounts: async () => [
      { id: ACC_A, name: "A" },
      { id: ACC_B, name: "B" },
    ],
  };
  const app = createMetricsApp(
    new Map([["sk_all", { name: "svc", scope: "*" }]]),
    accounts,
    {
      provider,
      sessionSecret: SECRET,
      consoleSessions: makeConsoleSessionsFake(),
      qualityTabEnabled: opts.quality ?? true,
    },
  );
  return { app, store };
}

const BEARER = { headers: { Authorization: "Bearer sk_all" } };

async function member() {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await sign(
    { userId: "u1", email: "u@example.com", iat: now, exp: now + 3600 },
    SECRET,
    "HS256",
  );
  return { headers: { Cookie: `admin_session=${jwt}` } };
}

const PATH = "/metrics/quality/blocks";

describe("GET /metrics/quality/blocks", () => {
  test("headline, categories with codes, trend, unnamed texts and waiting", async () => {
    const { app } = makeApp();
    const res = await app.request(
      `${PATH}?preset=7d&accountId=${ACC_A}`,
      BEARER,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(() => BlockedWorkResultSchema.parse(body.data)).not.toThrow();
    expect(body.data.headline).toEqual({
      blocks: 74,
      openNow: 3,
      named: { count: 61, total: 74, ratio: 61 / 74 },
    });
    expect(body.data.categories[0]).toMatchObject({
      category: "ci",
      episodes: 61,
      codes: [{ code: "main_red", resolver: "either", episodes: 61 }],
    });
    expect(body.data.trend).toEqual([
      expect.objectContaining({
        weekStart: "2026-06-08",
        blocks: 74,
        unnamed: 13,
      }),
    ]);
    // Three commit-id variants count as one text; blank text is not listed.
    expect(body.data.unnamedTexts).toEqual([
      { text: "stuck at <n>", count: 3 },
      { text: "other thing", count: 1 },
      { text: "vendor portal needs a signature", count: 1 },
    ]);
    expect(body.data.waitingOnDependency).toBe(5);
    expect(body.meta.accountId).toBe(ACC_A);
    expect(body.meta.dateRange).toBeDefined();
  });

  test("sends the range, account, repo and subject kind to every read", async () => {
    const { app, store } = makeApp();
    const res = await app.request(
      `${PATH}?from=2026-06-01&to=2026-06-03&repo=org/a&repo=org/b&subjectKind=task&accountId=${ACC_A}`,
      BEARER,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.meta.filters).toEqual({ repo: ["org/a", "org/b"] });
    const params = (method: string) =>
      store.calls
        .filter((c) => c.method === method)
        .map((c) => c.params as Record<string, unknown>);
    const range = {
      from: "2026-06-01T07:00:00.000Z",
      to: "2026-06-04T06:59:59.999Z",
    };
    expect(params("getBlockSummary")).toEqual([
      {
        ...range,
        accountId: ACC_A,
        repo: ["org/a", "org/b"],
        subjectKind: "task",
      },
    ]);
    expect(params("listBlockEpisodePages")).toEqual([
      {
        ...range,
        accountId: ACC_A,
        repo: ["org/a", "org/b"],
        subjectKind: "task",
        category: "unnamed",
      },
    ]);
    expect(params("getWaitingOnDependencyCount")).toEqual([
      { accountId: ACC_A, repo: ["org/a", "org/b"] },
    ]);
  });

  test("the repo filter and another account's episodes stay out", async () => {
    const { app } = makeApp();
    const res = await app.request(
      `${PATH}?preset=7d&repo=org/b`,
      await member(),
    );
    const body = await res.json();
    expect(body.data.unnamedTexts).toEqual([
      { text: "stuck at <n>", count: 1 },
    ]);
    const other = await app.request(
      `${PATH}?accountId=${ACC_B}`,
      await member(),
    );
    expect(other.status).toBe(403);
  });

  test("PR records only: no waiting tasks are read or counted", async () => {
    const { app, store } = makeApp();
    const res = await app.request(
      `${PATH}?preset=7d&subjectKind=pull_request`,
      BEARER,
    );
    expect((await res.json()).data.waitingOnDependency).toBe(0);
    expect(store.count("getWaitingOnDependencyCount")).toBe(0);
  });

  test("each subject kind is cached on its own", async () => {
    const { app, store } = makeApp({ cacheTtlMs: 60_000 });
    const read = async (kind: string) => {
      const res = await app.request(
        `${PATH}?preset=7d&subjectKind=${kind}&accountId=${ACC_A}`,
        BEARER,
      );
      return (await res.json()).data;
    };
    const tasks = await read("task");
    const prs = await read("pull_request");
    expect(tasks.unnamedTexts).toEqual([
      { text: "stuck at <n>", count: 2 },
      { text: "other thing", count: 1 },
      { text: "vendor portal needs a signature", count: 1 },
    ]);
    expect(prs.unnamedTexts).toEqual([{ text: "stuck at <n>", count: 1 }]);
    expect(store.count("getBlockSummary")).toBe(2);
    // The cache is live: a repeat of the first view reads nothing new.
    expect(await read("task")).toEqual(tasks);
    expect(store.count("getBlockSummary")).toBe(2);
  });

  test("a bad subject kind, half-open range or compare is a 400", async () => {
    const { app } = makeApp();
    for (const q of [
      "subjectKind=commit",
      "from=2026-06-01",
      "compare=previous",
      "groupBy=week",
    ]) {
      expect((await app.request(`${PATH}?${q}`, BEARER)).status).toBe(400);
    }
  });

  test("501 when the provider lacks the figures", async () => {
    const { app } = makeApp({ provider: { query: async () => ({}) as never } });
    expect((await app.request(PATH, BEARER)).status).toBe(501);
  });

  test("401 unauthenticated, 404 with the Quality tab off, absent from the public app", async () => {
    expect((await makeApp().app.request(PATH)).status).toBe(401);
    const off = makeApp({ quality: false }).app;
    expect((await off.request(PATH, BEARER)).status).toBe(404);
    const pub = createPublicMetricsApp({ query: async () => ({}) as never });
    expect((await pub.request(`/public${PATH}`)).status).toBe(404);
  });
});

describe("GET /metrics/quality/blocks reason sources", () => {
  const read = async (summary?: BlockSummaryRecord) => {
    const res = await makeApp({ summary }).app.request(
      `${PATH}?preset=7d&accountId=${ACC_A}`,
      BEARER,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(() => BlockedWorkResultSchema.parse(body.data)).not.toThrow();
    return body.data;
  };

  test("sent, parsed and missing with shares, and missing by method", async () => {
    expect((await read()).reasonSources).toEqual({
      sent: { count: 40, total: 60, ratio: 40 / 60 },
      parsed: { count: 15, total: 60, ratio: 15 / 60 },
      missing: { count: 5, total: 60, ratio: 5 / 60 },
      notRecorded: 14,
      missingByMethod: [
        { method: "update", count: 4, total: 5, ratio: 4 / 5 },
        { method: "unknown", count: 1, total: 5, ratio: 1 / 5 },
      ],
    });
  });

  test("a task store without the field gives null", async () => {
    const { reasonSources: _omitted, ...older } = SUMMARY;
    expect((await read(older)).reasonSources).toBeNull();
  });
});

const EXPORT = "/metrics/export/quality/blocks?preset=7d";
const HEADER =
  "subject_kind,subject_id,repo,category,code,resolver,start,end,duration_ms,ended_by,reason,reason_source,started_method";

describe("GET /metrics/export/quality/blocks", () => {
  const lines = (text: string) => text.split("\r\n").filter((l) => l !== "");

  test("one line per episode of the caller's account, every page", async () => {
    const res = await makeApp().app.request(EXPORT, await member());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    const got = lines(await res.text());
    expect(got[0]).toBe(HEADER);
    // Seven episodes of account A over pages of two; account B's is not there.
    expect(got.at(-1)).toBe(`${CSV_END_MARKER},7`);
    expect(got.join("\n")).not.toContain("other account only");
    expect(got[1]).toBe(
      "task,task-1,org/a,unnamed,unclassified,unknown,2026-06-10T10:00:00.000Z,2026-06-10T11:00:00.000Z,3600000,human,stuck at abc1234,parsed,fail",
    );
    // Open: no end or ended_by; formula text is neutralised and quoted.
    expect(got[6]).toBe(
      `task,task-6,org/a,ci,main_red,either,2026-06-10T10:00:00.000Z,,120000,,"'=HYPERLINK(1), with a comma",,`,
    );
  });

  test("an episode started before the range is not exported", async () => {
    const res = await makeApp().app.request(EXPORT, await member());
    const text = await res.text();
    expect(text).toContain("task-1,");
    expect(text).not.toContain("before the window");
  });

  test("a bearer token alone is refused, and the tab switch hides it", async () => {
    const bearer = await makeApp().app.request(EXPORT, BEARER);
    expect([401, 403]).toContain(bearer.status);
    const off = makeApp({ quality: false }).app;
    expect((await off.request(EXPORT, await member())).status).toBe(404);
  });
});
