/**
 * task-store/src/routes/block-episodes.smoke.test.ts
 *
 * Smoke tests for GET /block-episodes and /block-episodes/summary via
 * in-process app.request() (pipeline-friction 3.1). Wires the REAL
 * BlockEpisodeService against a small in-memory Prisma double with an injected
 * clock, so response shapes and account scoping are checked end to end.
 */

import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "../app.ts";
import type { ScopeResolver } from "../auth.ts";
import { BlockEpisodeService } from "../block-episode-service.ts";
import { FixedClock } from "../clock.ts";
import type { SessionServiceLike } from "../session-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const NOW = new Date("2026-12-01T01:00:00.000Z");
const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";
const T0 = new Date("2026-12-01T00:00:00.000Z");

const unimplemented = () =>
  new Proxy(
    {},
    {
      get: () => async () => {
        throw new Error("not implemented");
      },
    },
  );

function fakeTokenService(): TokenServiceLike {
  return {
    ...(unimplemented() as TokenServiceLike),
    async validate(raw: string) {
      if (raw === AGENT_TOKEN) return { id: "tok-2", agentId: "agent-1" };
      return raw === ADMIN_TOKEN ? { id: "tok-1", agentId: null } : null;
    },
  };
}

type Row = Record<string, unknown> & {
  accountId: string;
  repo: string;
  startTime: Date;
  endTime: Date | null;
};

function ep(o: Partial<Row> & { id: string }): Row {
  return {
    subjectKind: "task",
    subjectId: o.id,
    accountId: "acct-1",
    repo: "org/a",
    reasonCode: "gate",
    reasonText: null,
    checkName: null,
    resolver: "human",
    hitl: false,
    groupKey: null,
    startTime: T0,
    endTime: new Date(T0.getTime() + 600_000),
    endedBy: "auto",
    createdAt: T0,
    ...o,
  };
}

function matches(r: Row, where: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(where)) {
    if (k === "OR") {
      if (!(v as Record<string, unknown>[]).some((w) => matches(r, w)))
        return false;
    } else if ((k === "id" || k === "reasonCode") && typeof v === "object") {
      if (!(v as { in: unknown[] }).in.includes(r[k])) return false;
    } else if (k === "repo" && v && typeof v === "object") {
      if (!(v as { in: string[] }).in.includes(r.repo)) return false;
    } else if (k === "startTime") {
      const { gte, lte } = v as { gte?: Date; lte?: Date };
      if (gte && r.startTime < gte) return false;
      if (lte && r.startTime > lte) return false;
    } else if (k === "endTime") {
      const closed = v !== null;
      if ((r.endTime !== null) !== closed) return false;
    } else if (r[k] !== v) return false;
  }
  return true;
}

function makeApp(rows: Row[], scopeResolver?: ScopeResolver) {
  const prisma = {
    blockEpisode: {
      async findMany({
        where,
        take,
      }: {
        where: Record<string, unknown>;
        take?: number;
      }) {
        const found = rows
          .filter((r) => matches(r, where))
          .sort((a, b) => b.startTime.getTime() - a.startTime.getTime());
        return take ? found.slice(0, take) : found;
      },
      async groupBy({ where }: { where: Record<string, unknown> }) {
        const codes = new Set(
          rows.filter((r) => matches(r, where)).map((r) => r.reasonCode),
        );
        return [...codes].map((reasonCode) => ({ reasonCode }));
      },
      async count({ where }: { where: Record<string, unknown> }) {
        return rows.filter((r) => matches(r, where)).length;
      },
    },
  } as unknown as ConstructorParameters<typeof BlockEpisodeService>[0];
  return createTaskStoreApp({
    taskService: unimplemented() as TaskServiceLike,
    tokenService: fakeTokenService(),
    sessionService: unimplemented() as SessionServiceLike,
    blockEpisodeService: new BlockEpisodeService(prisma, FixedClock(NOW)),
    scopeResolver,
  });
}

const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const agent = { Authorization: `Bearer ${AGENT_TOKEN}` };

const seeded = () => [
  ep({ id: "a" }),
  ep({
    id: "b",
    endTime: null,
    reasonCode: "main_red",
    resolver: "either",
    groupKey: "main_red:abc:build",
  }),
  ep({ id: "c", accountId: "acct-2", repo: "org/b" }),
];

describe("GET /block-episodes", () => {
  it("returns the list shape with elapsed duration for open rows", async () => {
    const app = makeApp(seeded());
    const res = await app.request("/block-episodes?accountId=acct-1", {
      headers: admin,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      episodes: { id: string; durationMs: number; startTime: string }[];
      total: number;
      limit: number;
    };
    expect(body.total).toBe(2);
    expect(body.limit).toBe(50);
    const open = body.episodes[0];
    expect(typeof open?.startTime).toBe("string");
    const durations = body.episodes
      .map((e) => e.durationMs)
      .sort((a, b) => a - b);
    expect(durations).toEqual([600_000, 3_600_000]);
  });

  it("honours filters and 400s on bad input", async () => {
    const app = makeApp(seeded());
    const open = await app.request(
      "/block-episodes?accountId=acct-1&state=open",
      { headers: admin },
    );
    expect(((await open.json()) as { total: number }).total).toBe(1);
    for (const q of ["state=nope", "from=garbage", "limit=0"]) {
      const res = await app.request(`/block-episodes?${q}`, { headers: admin });
      expect(res.status).toBe(400);
    }
  });

  it("filters by subjectKind and subjectId, and 400s on a bad kind", async () => {
    const app = makeApp([
      ep({ id: "a", subjectId: "t-1" }),
      ep({ id: "b", subjectId: "t-1", subjectKind: "pull_request" }),
      ep({ id: "c", subjectId: "t-2" }),
    ]);
    const get = async (q: string) =>
      (await (
        await app.request(`/block-episodes?accountId=acct-1&${q}`, {
          headers: admin,
        })
      ).json()) as { episodes: { id: string }[]; total: number };
    const one = await get("subjectKind=task&subjectId=t-1");
    expect(one.episodes.map((e) => e.id)).toEqual(["a"]);
    expect((await get("subjectId=t-1")).total).toBe(2);
    expect((await get("")).total).toBe(3);
    const bad = await app.request("/block-episodes?subjectKind=nope", {
      headers: admin,
    });
    expect(bad.status).toBe(400);
  });

  it("pins agent tokens to their own account and repos", async () => {
    const app = makeApp(seeded(), async () => ({
      repos: ["org/a"],
      accountId: "acct-1",
    }));
    const res = await app.request("/block-episodes?accountId=acct-2", {
      headers: agent,
    });
    const body = (await res.json()) as { episodes: { accountId: string }[] };
    expect(body.episodes.length).toBe(2);
    expect(body.episodes.every((e) => e.accountId === "acct-1")).toBe(true);
  });

  it("requires auth", async () => {
    const res = await makeApp([]).request("/block-episodes");
    expect(res.status).toBe(401);
  });
});

describe("GET /block-episodes/summary", () => {
  it("returns byReasonCode and byResolver groups", async () => {
    const app = makeApp(seeded());
    const res = await app.request("/block-episodes/summary?accountId=acct-1", {
      headers: admin,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      byReasonCode: Record<string, unknown>[];
      byResolver: Record<string, unknown>[];
    };
    expect(body.byReasonCode.map((g) => g.key).sort()).toEqual([
      "gate",
      "main_red",
    ]);
    expect(body.byResolver.map((g) => g.key).sort()).toEqual([
      "either",
      "human",
    ]);
    expect(body.byReasonCode.find((g) => g.key === "main_red")).toEqual({
      key: "main_red",
      category: "ci",
      resolver: "either",
      episodes: 1,
      groupKeys: 1,
      open: 1,
      totalDurationMs: 3_600_000,
      medianDurationMs: 3_600_000,
      p90DurationMs: 3_600_000,
    });
  });

  it("returns reasonSources counts and missing by method", async () => {
    const app = makeApp([
      ep({ id: "a", reasonSource: "sent", startedMethod: "fail" }),
      ep({ id: "b", reasonSource: "parsed", startedMethod: "fail" }),
      ep({ id: "c", reasonSource: "missing", startedMethod: "update" }),
      ep({ id: "d", reasonSource: null, startedMethod: null }),
    ]);
    const res = await app.request("/block-episodes/summary?accountId=acct-1", {
      headers: admin,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { reasonSources: unknown };
    expect(body.reasonSources).toEqual({
      sent: 1,
      parsed: 1,
      missing: 1,
      notRecorded: 1,
      missingByMethod: [{ method: "update", episodes: 1 }],
    });
  });

  it("merges repeated repo params into one set of groups", async () => {
    const rows = [
      ep({ id: "a", repo: "org/a" }),
      ep({ id: "b", repo: "org/b" }),
      ep({ id: "c", repo: "org/c" }),
    ];
    const get = async (q: string, app = makeApp(rows)) =>
      (await (
        await app.request(`/block-episodes/summary?accountId=acct-1${q}`, {
          headers: admin,
        })
      ).json()) as { byReasonCode: { key: string; episodes: number }[] };
    expect((await get("&repo=org/a&repo=org/b")).byReasonCode).toEqual([
      expect.objectContaining({ key: "gate", episodes: 2 }),
    ]);
    expect((await get("&repo=org/a")).byReasonCode[0]?.episodes).toBe(1);
    expect((await get("")).byReasonCode[0]?.episodes).toBe(3);
  });

  it("drops repos outside an agent token's scope", async () => {
    const rows = [
      ep({ id: "a", repo: "org/a" }),
      ep({ id: "b", repo: "org/b" }),
    ];
    const app = makeApp(rows, async () => ({
      repos: ["org/a"],
      accountId: "acct-1",
    }));
    const get = async (q: string) =>
      (await (
        await app.request(`/block-episodes/summary?${q}`, { headers: agent })
      ).json()) as { byReasonCode: { episodes: number }[] };
    expect((await get("repo=org/a&repo=org/b")).byReasonCode[0]?.episodes).toBe(
      1,
    );
    expect((await get("repo=org/b")).byReasonCode).toEqual([]);
  });

  it("returns byCategory and a weekly trend", async () => {
    const res = await makeApp(seeded()).request(
      "/block-episodes/summary?accountId=acct-1",
      { headers: admin },
    );
    const body = (await res.json()) as {
      byCategory: { key: string; episodes: number }[];
      trend: unknown[];
    };
    expect(body.byCategory.map((g) => [g.key, g.episodes])).toEqual([
      ["adherence", 1],
      ["ci", 1],
    ]);
    // 2026-12-01T00:00Z is Monday 11-30 in Los Angeles.
    expect(body.trend).toEqual([
      {
        weekStart: "2026-11-30",
        categories: [
          { category: "ci", episodes: 1, totalDurationMs: 3_600_000 },
          { category: "adherence", episodes: 1, totalDurationMs: 600_000 },
        ],
      },
    ]);
  });

  it("narrows by subjectKind, and 400s on a bad kind", async () => {
    const app = makeApp([
      ep({ id: "a" }),
      ep({ id: "b", subjectKind: "pull_request" }),
    ]);
    const res = await app.request(
      "/block-episodes/summary?accountId=acct-1&subjectKind=pull_request",
      { headers: admin },
    );
    const body = (await res.json()) as { byCategory: { episodes: number }[] };
    expect(body.byCategory.map((g) => g.episodes)).toEqual([1]);
    const bad = await app.request("/block-episodes/summary?subjectKind=nope", {
      headers: admin,
    });
    expect(bad.status).toBe(400);
  });

  it("400s on a bad window", async () => {
    const res = await makeApp([]).request("/block-episodes/summary?to=x", {
      headers: admin,
    });
    expect(res.status).toBe(400);
  });
});

describe("category", () => {
  const rows = () => [
    ep({ id: "a" }),
    ep({
      id: "b",
      reasonCode: "unclassified",
      reasonText: "step failed: requirements_not_met",
      resolver: "unknown",
    }),
  ];
  const get = (path: string) =>
    makeApp(rows()).request(path, { headers: admin });

  it("GET /block-episodes?category=plan returns only that category", async () => {
    const res = await get("/block-episodes?accountId=acct-1&category=plan");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      episodes: Record<string, unknown>[];
      total: number;
    };
    expect(body.total).toBe(1);
    expect(body.episodes).toEqual([
      expect.objectContaining({
        id: "b",
        reasonCode: "requirements_not_met",
        resolver: "human",
        category: "plan",
      }),
    ]);
  });

  it("GET /block-episodes/summary?category=plan narrows the groups", async () => {
    const res = await get(
      "/block-episodes/summary?accountId=acct-1&category=plan",
    );
    const body = (await res.json()) as {
      byReasonCode: Record<string, unknown>[];
    };
    expect(body.byReasonCode).toEqual([
      expect.objectContaining({
        key: "requirements_not_met",
        category: "plan",
      }),
    ]);
  });

  it("400s on an unknown category", async () => {
    for (const path of [
      "/block-episodes?category=nope",
      "/block-episodes/summary?category=nope",
    ]) {
      expect((await get(path)).status).toBe(400);
    }
  });
});
