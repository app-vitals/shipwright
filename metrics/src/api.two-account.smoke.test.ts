/**
 * metrics/src/api.two-account.smoke.test.ts
 * Smoke (account-consistency-4.4): end-to-end route contract over a two-account
 * fixture that shares a repo name. Through app.request() with the real
 * TaskStoreProvider: a pinned member sees only their account, an admin / bearer
 * sees the union (or one account via `accountId`), 403 outside the set, repos
 * merge, and ratios are recomputed from summed counts.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sign } from "hono/jwt";
import { createMetricsApp } from "./api.ts";
import {
  type StandIn,
  startTaskStoreStandIn,
} from "./fixtures/task-store-standin.ts";
import {
  ACC_A,
  ACC_B,
  SHARED_REPO,
  twoAccountDataset,
  twoAccountStandInDataset,
} from "./fixtures/two-account-fixtures.ts";
import type {
  AdminMetricsClient,
  CronRunTokenStats,
} from "./lib/admin-metrics-client.ts";
import { HttpTaskStoreClient } from "./lib/task-store-client.ts";
import { FixedClock, makeAccountsClientMock } from "./lib/test-helpers.ts";
import { TaskStoreProvider } from "./providers/task-store-provider.ts";
import { RecordedTaskStoreClient } from "./providers/task-store-recorded.ts";

const SECRET = "test-session-secret-at-least-32-chars!!";
const BEARER = "sk_test_all";
const ANCHOR = "2026-06-10T12:00:00.000Z";
const DATA = twoAccountDataset(ANCHOR);

// Total tokens per account; the platform sums them for all accounts.
const TOKENS: Record<string, number> = { [ACC_A]: 10, [ACC_B]: 30 };
const stats = (n: number) => ({
  input: n,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
  total: n,
});
const tokensFor = (accountId?: string) =>
  accountId ? TOKENS[accountId] : TOKENS[ACC_A] + TOKENS[ACC_B];

const admin: AdminMetricsClient = {
  cronRunTokenStats: async (p): Promise<CronRunTokenStats> => ({
    totals: stats(tokensFor(p.accountId)),
    byAgent: [],
    byCron: [],
    byModel: [],
    daily: [],
    byCronModel: [],
    byPhase: [],
  }),
  chatTokenStats: async () => ({
    totals: stats(0),
    byAgent: [],
    byModel: [],
    daily: [],
  }),
};

function buildApp(
  client: ConstructorParameters<typeof TaskStoreProvider>[0],
  principal: { accountId: string; role: "owner" | "member" } = {
    accountId: ACC_A,
    role: "member",
  },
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
    client,
    admin,
    FixedClock(ANCHOR),
    undefined,
    0,
  );
  return createMetricsApp(
    new Map([[BEARER, { name: "svc", scope: "*" }]]),
    accounts,
    { provider, sessionSecret: SECRET },
  );
}

const recorded = () =>
  new RecordedTaskStoreClient(
    DATA.tasks,
    DATA.prs,
    [],
    DATA.systemCrons,
    DATA.cronTasks,
  );

async function sessionHeaders(extra: Record<string, unknown> = {}) {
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
const bearer = { Authorization: `Bearer ${BEARER}` };

type Caller = "pinned" | "admin" | "bearer";
const callers: Record<Caller, () => Promise<Record<string, string>>> = {
  pinned: () => sessionHeaders(),
  admin: () => sessionHeaders({ isAdmin: true }),
  bearer: async () => bearer,
};

// biome-ignore lint/suspicious/noExplicitAny: response bodies are inspected loosely.
type Body = any;
async function get(
  app: ReturnType<typeof buildApp>,
  route: string,
  caller: Caller,
  query = "",
): Promise<{ status: number; body: Body }> {
  const base = route === "merged-prs" ? "preset=7d&groupBy=week" : "preset=7d";
  const res = await app.request(
    `/metrics/${route}?${base}${query ? `&${query}` : ""}`,
    { headers: await callers[caller]() },
  );
  return { status: res.status, body: await res.json() };
}

/** Per-account expectations, hand-derived from the fixture (see its header). */
const SUMMARY = {
  [ACC_A]: {
    tasksCompleted: 1,
    tasksBlocked: 1,
    ciGatesTotal: 1,
    ciFirstPass: 1,
    ciFirstPassRate: 100,
    reviewsTotal: 2,
    reviewsShipIt: 1,
    reviewShipItRate: 50,
  },
  [ACC_B]: {
    tasksCompleted: 3,
    tasksBlocked: 1,
    ciGatesTotal: 3,
    ciFirstPass: 1,
    ciFirstPassRate: 33.33,
    reviewsTotal: 4,
    reviewsShipIt: 3,
    reviewShipItRate: 75,
  },
  all: {
    tasksCompleted: 4,
    tasksBlocked: 2,
    ciGatesTotal: 4,
    ciFirstPass: 2,
    ciFirstPassRate: 50,
    reviewsTotal: 6,
    reviewsShipIt: 4,
    reviewShipItRate: 66.67,
  },
} as const;
const QUEUE = {
  [ACC_A]: {
    tasksStarted: 2,
    tasksMerged: 1,
    tasksBlocked: 1,
    tasksApproved: 1,
  },
  [ACC_B]: {
    tasksStarted: 4,
    tasksMerged: 3,
    tasksBlocked: 1,
    tasksApproved: 3,
  },
  all: { tasksStarted: 6, tasksMerged: 4, tasksBlocked: 2, tasksApproved: 4 },
} as const;
const FEATURES = {
  [ACC_A]: { tasksCompleted: 1, ciFirstPassRate: 100, reviewShipItRate: 100 },
  [ACC_B]: { tasksCompleted: 3, ciFirstPassRate: 33.33, reviewShipItRate: 75 },
  all: { tasksCompleted: 4, ciFirstPassRate: 50, reviewShipItRate: 80 },
} as const;
const TOKEN_TOTAL = { [ACC_A]: 10, [ACC_B]: 30, all: 40 } as const;

type Scope = typeof ACC_A | typeof ACC_B | "all";
/** The scope each caller lands on for a given `accountId` query. */
const SCOPES: Array<{ caller: Caller; query: string; scope: Scope }> = [
  { caller: "pinned", query: "", scope: ACC_A },
  { caller: "pinned", query: "accountId=all", scope: ACC_A },
  { caller: "pinned", query: `accountId=${ACC_A}`, scope: ACC_A },
  { caller: "admin", query: "", scope: "all" },
  { caller: "admin", query: `accountId=${ACC_B}`, scope: ACC_B },
  { caller: "bearer", query: "", scope: "all" },
  { caller: "bearer", query: "accountId=all", scope: "all" },
  { caller: "bearer", query: `accountId=${ACC_A}`, scope: ACC_A },
  { caller: "bearer", query: `accountId=${ACC_B}`, scope: ACC_B },
];

const ROUTES = [
  "summary",
  "features",
  "queue",
  "tokens",
  "merged-prs",
  "system-crons",
] as const;

describe("fixture shape", () => {
  test("two accounts share a repo name and have unequal counts", () => {
    const repos = (a: string) =>
      new Set(DATA.prs.filter((p) => p.accountId === a).map((p) => p.repo));
    const shared = [...repos(ACC_A)].filter((r) => repos(ACC_B).has(r));
    expect(shared).toEqual([SHARED_REPO]);
    const count = (a: string) =>
      DATA.tasks.filter((t) => t.accountId === a).length;
    expect(count(ACC_A)).not.toBe(count(ACC_B));
  });
});

describe("scoping per caller", () => {
  for (const { caller, query, scope } of SCOPES) {
    const label = `${caller} ${query || "(no accountId)"} -> ${scope}`;
    const echoed = scope === "all" ? null : scope;

    test(`summary: ${label}`, async () => {
      const r = await get(buildApp(recorded()), "summary", caller, query);
      expect(r.status).toBe(200);
      expect(r.body.meta.accountId).toBe(echoed);
      expect(r.body.data).toMatchObject(SUMMARY[scope]);
    });

    test(`queue: ${label}`, async () => {
      const r = await get(buildApp(recorded()), "queue", caller, query);
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject(QUEUE[scope]);
    });

    test(`features: ${label}`, async () => {
      const r = await get(buildApp(recorded()), "features", caller, query);
      expect(r.status).toBe(200);
      expect(r.body.data.features).toHaveLength(1);
      expect(r.body.data.features[0]).toMatchObject({
        prefix: "TA",
        ...FEATURES[scope],
      });
    });

    test(`tokens: ${label}`, async () => {
      const r = await get(buildApp(recorded()), "tokens", caller, query);
      expect(r.status).toBe(200);
      expect(r.body.data.totals.total).toBe(TOKEN_TOTAL[scope]);
    });

    test(`merged-prs: ${label}`, async () => {
      const r = await get(buildApp(recorded()), "merged-prs", caller, query);
      expect(r.status).toBe(200);
      const totals = Object.fromEntries(
        r.body.data.repos.map((x: Body) => [x.repo, x.total]),
      );
      const expected = {
        [ACC_A]: { [SHARED_REPO]: 1 },
        [ACC_B]: { [SHARED_REPO]: 2, "org/only-b": 1 },
        all: { [SHARED_REPO]: 3, "org/only-b": 1 },
      }[scope];
      expect(totals).toEqual(expected);
    });

    test(`system-crons: ${label}`, async () => {
      const r = await get(buildApp(recorded()), "system-crons", caller, query);
      expect(r.status).toBe(200);
      expect(r.body.meta.accountId).toBe(echoed);
      const created = Object.fromEntries(
        r.body.crons.map((c: Body) => [
          `${c.accountId}/${c.id}`,
          c.tasksCreated.count,
        ]),
      );
      const a = { [`${ACC_A}/cron-a`]: 1, [`${ACC_A}/cron-shared`]: 1 };
      const b = { [`${ACC_B}/cron-b`]: 2, [`${ACC_B}/cron-shared`]: 2 };
      expect(created).toEqual(
        { [ACC_A]: a, [ACC_B]: b, all: { ...a, ...b } }[scope],
      );
      // A shared id is one row per account; counts sum to the total.
      const shared = r.body.crons.filter((c: Body) => c.id === "cron-shared");
      expect(shared).toHaveLength(scope === "all" ? 2 : 1);
      if (scope !== "all") expect(shared[0].accountId).toBe(scope);
      // One shared repo is one repo, not one per account.
      expect(r.body.meta.repoCount).toBe(
        { [ACC_A]: 1, [ACC_B]: 2, all: 2 }[scope],
      );
    });
  }
});

describe("system-crons: a cron id shared by two accounts (SCPA-4.1)", () => {
  const sharedRows = async (query: string) => {
    const r = await get(buildApp(recorded()), "system-crons", "bearer", query);
    expect(r.status).toBe(200);
    return r.body.crons.filter((c: Body) => c.id === "cron-shared");
  };

  test("no account selected: two rows, counts match each account's tasks and sum to the total", async () => {
    const rows = await sharedRows("");
    expect(rows).toHaveLength(2);
    const byAccount = Object.fromEntries(
      rows.map((c: Body) => [c.accountId, c.tasksCreated.count]),
    );
    const expected = (a: string) =>
      DATA.cronTasks.filter(
        (t) => t.accountId === a && t.originRef === "cron-shared",
      ).length;
    expect(byAccount).toEqual({
      [ACC_A]: expected(ACC_A),
      [ACC_B]: expected(ACC_B),
    });
    const total = DATA.cronTasks.filter(
      (t) => t.originRef === "cron-shared",
    ).length;
    expect(
      rows.reduce((n: number, c: Body) => n + c.tasksCreated.count, 0),
    ).toBe(total);
    // Drill-down is per account too.
    for (const c of rows)
      expect(c.tasksCreated.filter.accountId).toBe(c.accountId);
  });

  test("?accountId=A returns only account A's rows", async () => {
    const r = await get(
      buildApp(recorded()),
      "system-crons",
      "bearer",
      `accountId=${ACC_A}`,
    );
    expect(r.body.crons.every((c: Body) => c.accountId === ACC_A)).toBe(true);
    expect(r.body.crons.map((c: Body) => c.id).sort()).toEqual([
      "cron-a",
      "cron-shared",
    ]);
  });
});

describe("403 outside the allowed set", () => {
  for (const route of ROUTES) {
    test(`${route}: pinned member naming the other account`, async () => {
      const app = buildApp(recorded());
      const r = await get(app, route, "pinned", `accountId=${ACC_B}`);
      expect(r.status).toBe(403);
    });

    test(`${route}: an unknown account is 400 for admin and bearer`, async () => {
      const app = buildApp(recorded());
      for (const caller of ["admin", "bearer"] as const) {
        expect((await get(app, route, caller, "accountId=nope")).status).toBe(
          400,
        );
      }
    });
  }
});

describe("aggregation in all accounts", () => {
  test("a ratio from summed counts differs from the mean of per-account ratios", async () => {
    const app = buildApp(recorded());
    const [all, a, b] = await Promise.all([
      get(app, "summary", "bearer"),
      get(app, "summary", "bearer", `accountId=${ACC_A}`),
      get(app, "summary", "bearer", `accountId=${ACC_B}`),
    ]);
    for (const [rate, num, den] of [
      ["ciFirstPassRate", "ciFirstPass", "ciGatesTotal"],
      ["reviewShipItRate", "reviewsShipIt", "reviewsTotal"],
    ] as const) {
      const mean = (a.body.data[rate] + b.body.data[rate]) / 2;
      const fromSums =
        Math.round(
          ((a.body.data[num] + b.body.data[num]) /
            (a.body.data[den] + b.body.data[den])) *
            10000,
        ) / 100;
      expect(all.body.data[rate]).toBe(fromSums);
      expect(Math.abs(all.body.data[rate] - mean)).toBeGreaterThan(1);
    }
  });

  test("the same ratio on features is recomputed from merged counts", async () => {
    const app = buildApp(recorded());
    const all = await get(app, "features", "bearer");
    const a = await get(app, "features", "bearer", `accountId=${ACC_A}`);
    const b = await get(app, "features", "bearer", `accountId=${ACC_B}`);
    const mean =
      (a.body.data.features[0].reviewShipItRate +
        b.body.data.features[0].reviewShipItRate) /
      2;
    expect(all.body.data.features[0].reviewShipItRate).toBe(80);
    expect(mean).toBe(87.5);
  });

  test("a repo present in both accounts is one merged-prs row", async () => {
    const r = await get(buildApp(recorded()), "merged-prs", "bearer");
    const rows = r.body.data.repos.filter((x: Body) => x.repo === SHARED_REPO);
    expect(rows).toHaveLength(1);
    expect(rows[0].byOrigin).toMatchObject({ shipwright: 2, ci: 1 });
  });
});

describe("over the task-store stand-in (HTTP)", () => {
  let standIn: StandIn;
  beforeAll(() => {
    standIn = startTaskStoreStandIn({
      anchor: ANCHOR,
      dataset: twoAccountStandInDataset(ANCHOR),
    });
  });
  afterAll(() => standIn.stop());
  const http = () => new HttpTaskStoreClient(standIn.url, standIn.token);

  for (const { caller, query, scope } of SCOPES) {
    test(`summary + queue: ${caller} ${query || "(none)"} -> ${scope}`, async () => {
      const app = buildApp(http());
      const s = await get(app, "summary", caller, query);
      const q = await get(app, "queue", caller, query);
      expect(s.status).toBe(200);
      expect(s.body.data).toMatchObject(SUMMARY[scope]);
      expect(q.body.data).toMatchObject(QUEUE[scope]);
    });
  }
});
