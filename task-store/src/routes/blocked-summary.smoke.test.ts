/**
 * task-store/src/routes/blocked-summary.smoke.test.ts
 *
 * Smoke tests for GET /blocked-summary via in-process app.request()
 * (service-layer-consolidation 19.5). Wires the REAL BlockedSummaryService
 * against fake task/PR services that apply the caller's Principal (as the real
 * ones do) and a small Prisma double for the link and episode lookups.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "../access-policy.ts";
import { createTaskStoreApp } from "../app.ts";
import type { ScopeResolver } from "../auth.ts";
import { BlockedSummaryService } from "../blocked-summary-service.ts";
import type { SessionServiceLike } from "../session-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";

const unimplemented = () =>
  new Proxy(
    {},
    {
      get: () => async () => {
        throw new Error("not implemented");
      },
    },
  );

const tokenService: TokenServiceLike = {
  ...(unimplemented() as TokenServiceLike),
  async validate(raw: string) {
    if (raw === AGENT_TOKEN) return { id: "tok-2", agentId: "agent-1" };
    return raw === ADMIN_TOKEN ? { id: "tok-1", agentId: null } : null;
  },
};

type Row = Record<string, unknown>;

const inScope = (p: Principal, r: Row) =>
  (p.accountId === null || r.accountId === p.accountId) &&
  (p.repos === null || p.repos.includes(String(r.repo)));

const blockedTask = (id: string, over: Row = {}): Row => ({
  id,
  accountId: "acct-1",
  repo: "org/a",
  session: "s1",
  status: "blocked",
  title: id,
  blockedReason: "needs a human",
  blockedReasonCode: "needs_human",
  blockedAt: "2026-12-01T00:00:00.000Z",
  hitl: false,
  pr: null,
  ...over,
});

const prRow = (id: string, n: number, over: Row = {}): Row => ({
  id,
  accountId: "acct-1",
  repo: "org/a",
  prNumber: n,
  title: `pr ${n}`,
  blocked: true,
  blockedReason: "ci red",
  blockedReasonCode: null,
  blockedAt: "2026-11-01T00:00:00.000Z",
  ...over,
});

interface Data {
  tasks: Row[];
  prs: Row[];
  episodes?: Row[];
  sessions?: Row[];
}

function makeApp(data: Data, scopeResolver?: ScopeResolver) {
  const taskService = {
    async resolveOwner(f: { owner?: string }) {
      const ok = f.owner === "o@example.com";
      return {
        filters: { ownerId: ok ? "own-1" : "none" },
        ownerLookup: ok ? ("ok" as const) : ("unavailable" as const),
      };
    },
    async listBlocked(
      principal: Principal,
      _sort: unknown,
      filters:
        | { session?: string; repo?: string[]; ownerId?: string }
        | undefined,
    ) {
      const p: Principal = principal;
      return data.tasks.filter(
        (t) =>
          (t.status === "blocked" || Array.isArray(t.blockedBy)) &&
          inScope(p, t) &&
          (!filters?.session || t.session === filters.session) &&
          (!filters?.repo || filters.repo.includes(String(t.repo))) &&
          (!filters?.ownerId || t.ownerId === filters.ownerId),
      );
    },
  };
  const pageSize = 2; // force the service to follow PR cursors
  const prService = {
    async list(
      p: Principal,
      f: { repo?: string[]; session?: string; cursor?: string },
    ) {
      // A PR is in a session when a task of that session points at it by
      // (account, repo, pr), as PullRequestService's session filter does.
      const inSession = (r: Row) =>
        data.tasks.some(
          (t) =>
            t.session === f.session &&
            t.accountId === r.accountId &&
            t.repo === r.repo &&
            t.pr === r.prNumber,
        );
      const all = data.prs.filter(
        (r) =>
          inScope(p, r) &&
          (!f.repo || f.repo.includes(String(r.repo))) &&
          (!f.session || inSession(r)),
      );
      const from = f.cursor ? Number(f.cursor) : 0;
      const prs = all.slice(from, from + pageSize);
      const next = from + pageSize;
      return {
        prs,
        total: all.length,
        limit: pageSize,
        nextCursor: next < all.length ? String(next) : null,
      };
    },
  };
  const prisma = {
    task: {
      async findMany({ where }: { where: { OR: Row[] } }) {
        return data.tasks.filter((t) =>
          where.OR.some(
            (o) =>
              o.accountId === t.accountId &&
              o.repo === t.repo &&
              (o.pr as { in: number[] }).in.includes(t.pr as number),
          ),
        );
      },
    },
    session: {
      async findMany() {
        return data.sessions ?? [];
      },
    },
    blockEpisode: {
      async findMany({
        where,
      }: {
        where: { subjectId: { in: string[] }; endTime?: null };
      }) {
        return (data.episodes ?? []).filter(
          (e) =>
            where.subjectId.in.includes(String(e.subjectId)) &&
            (where.endTime !== null || e.endTime == null),
        );
      },
    },
  };
  return createTaskStoreApp({
    taskService: unimplemented() as TaskServiceLike,
    tokenService,
    sessionService: unimplemented() as SessionServiceLike,
    blockedSummaryService: new BlockedSummaryService(
      prisma as never,
      taskService as never,
      prService as never,
    ),
    scopeResolver,
  });
}

const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const agent = { Authorization: `Bearer ${AGENT_TOKEN}` };

interface Group {
  key: string;
  count: number;
  tasks: number;
  prs: number;
  oldestBlockedAt: string | null;
}
interface Body {
  ownerLookup?: "ok" | "unavailable";
  totals: {
    tasks: number;
    prs: number;
    waiting?: number;
    mergedStillFlagged?: number;
  };
  waiting: { byState: Group[]; bySession: Group[]; byRepo: Group[] };
  byReasonCode: Group[];
  bySession: Group[];
  byRepo: Group[];
  items: {
    kind: string;
    id: string;
    session: string;
    blockedAt: string | null;
    blockedReasonCode: string | null;
    blockedVia: string | null;
    state: string;
    waitingOn: { id: string; status: string }[];
  }[];
  limit: number;
  nextCursor: string | null;
}

async function get(app: ReturnType<typeof makeApp>, qs = "", headers = admin) {
  const res = await app.request(`/blocked-summary${qs}`, { headers });
  return { status: res.status, body: (await res.json()) as Body };
}

const seeded = (): Data => ({
  tasks: [
    blockedTask("t1", { pr: 11 }),
    blockedTask("t2", {
      session: "s2",
      blockedReasonCode: "ci_failed",
      blockedAt: "2026-12-02T00:00:00.000Z",
    }),
    blockedTask("t-other", { accountId: "acct-2", repo: "org/b" }),
  ],
  prs: [
    prRow("p1", 5), // own block, linked to t3 below
    prRow("p2", 11, { blocked: false, blockedAt: null }), // via listed t1
    prRow("p3", 6, { blocked: false, blockedAt: null }), // via unlisted t4
    prRow("p4", 9), // no linked task
    prRow("p-other", 5, { accountId: "acct-2", repo: "org/b" }),
  ],
  episodes: [
    // Closed earlier episode: must be ignored in favour of the open one.
    {
      subjectId: "p1",
      subjectKind: "pull_request",
      reasonCode: "ci_flaky",
      startTime: new Date("2026-10-01T00:00:00.000Z"),
      endTime: new Date("2026-10-02T00:00:00.000Z"),
    },
    {
      subjectId: "p1",
      subjectKind: "pull_request",
      reasonCode: "main_red",
      startTime: new Date("2026-11-15T00:00:00.000Z"),
    },
  ],
});

// t3 and t4 are linked open tasks (not listed as blocked tasks); t4 still
// carries a reason code and block time that p3 inherits.
function withLinks(d: Data): Data {
  d.tasks.push(
    blockedTask("t3", {
      status: "pr_open",
      session: "s3",
      pr: 5,
      blockedReasonCode: null,
      blockedAt: null,
    }),
    blockedTask("t4", {
      status: "pr_open",
      session: "s4",
      pr: 6,
      blockedReasonCode: "dep",
      blockedAt: "2026-12-03T00:00:00.000Z",
    }),
  );
  return d;
}

describe("GET /blocked-summary", () => {
  it("groups tasks and PRs by reason code, session and repo without paging", async () => {
    const { status, body } = await get(
      makeApp(withLinks(seeded())),
      "?accountId=acct-1",
    );
    expect(status).toBe(200);
    expect(body.totals.tasks).toBe(2); // t1, t2; not t-other (account)
    expect(body.totals.prs).toBe(3);
    const ids = body.items.map((i) => i.id);
    expect(ids).not.toContain("p2"); // counted once, under t1
    expect(ids).toContain("p1");
    expect(ids).toContain("p3");
    expect(ids).toContain("p4");
    const p1 = body.items.find((i) => i.id === "p1");
    expect(p1?.blockedVia).toBe("pr");
    expect(p1?.blockedAt).toBe("2026-11-15T00:00:00.000Z"); // episode time
    expect(p1?.blockedReasonCode).toBe("main_red");
    expect(p1?.session).toBe("s3");
    const p3 = body.items.find((i) => i.id === "p3");
    expect(p3?.blockedVia).toBe("task");
    expect(p3?.blockedReasonCode).toBe("dep");
    expect(p3?.session).toBe("s4");
    expect(body.items.find((i) => i.id === "p4")?.session).toBe("(no session)");
    const byCode = Object.fromEntries(
      body.byReasonCode.map((g) => [g.key, g.count]),
    );
    expect(byCode.main_red).toBe(1);
    expect(byCode.dep).toBe(1); // p3, from t4
    expect(body.byRepo.map((g) => g.key)).toEqual(["org/a"]);
    // a group's oldestBlockedAt is the earliest block time among its items
    expect(body.byRepo[0]?.oldestBlockedAt).toBe("2026-11-01T00:00:00.000Z");
    // groups come back oldest block first
    expect(body.bySession.map((g) => [g.key, g.oldestBlockedAt])).toEqual([
      ["(no session)", "2026-11-01T00:00:00.000Z"], // p4
      ["s3", "2026-11-15T00:00:00.000Z"], // p1, episode time
      ["s1", "2026-12-01T00:00:00.000Z"],
      ["s2", "2026-12-02T00:00:00.000Z"],
      ["s4", "2026-12-03T00:00:00.000Z"], // p3, from t4
    ]);
    const groupTimes = body.byReasonCode.map((g) => g.oldestBlockedAt);
    expect(groupTimes).toEqual([...groupTimes].sort());
    // oldest block first
    const times = body.items
      .map((i) => i.blockedAt)
      .filter((t): t is string => t !== null);
    expect(times).toEqual([...times].sort());
    expect(body.nextCursor).toBeNull();
  });

  it("groups a task and a PR with the same reason text under one code", async () => {
    const text = "main_red: main @ abc1234 is failing build";
    const data: Data = {
      tasks: [
        blockedTask("tm", { blockedReason: text, blockedReasonCode: null }),
        blockedTask("tb", { blockedReason: "", blockedReasonCode: null }),
      ],
      prs: [
        prRow("pm", 1, { blockedReason: text }),
        prRow("pb", 2, { blockedReason: "" }),
        prRow("pe", 3, { blockedReason: "" }),
      ],
      episodes: [
        {
          subjectId: "pe",
          subjectKind: "pull_request",
          reasonCode: "none",
          startTime: new Date("2026-11-20T00:00:00.000Z"),
        },
      ],
    };
    const { body } = await get(makeApp(data), "?accountId=acct-1");
    const byCode = Object.fromEntries(
      body.byReasonCode.map((g) => [g.key, { tasks: g.tasks, prs: g.prs }]),
    );
    expect(byCode).toEqual({
      main_red: { tasks: 1, prs: 1 },
      "(none)": { tasks: 1, prs: 2 },
    });
  });

  it("follows PR pages itself, so counts are complete past one upstream page", async () => {
    const data: Data = { tasks: [], prs: [] };
    for (let n = 1; n <= 5; n++) data.prs.push(prRow(`p${n}`, n));
    const { body } = await get(makeApp(data), "?accountId=acct-1");
    expect(body.totals).toMatchObject({ tasks: 0, prs: 5 });
  });

  it("pages items with an explicit cursor; groups still cover everything", async () => {
    const app = makeApp(withLinks(seeded()));
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    let first: Body | null = null;
    do {
      const r: { status: number; body: Body } = await get(
        app,
        `?accountId=acct-1&limit=2${cursor ? `&cursor=${cursor}` : ""}`,
      );
      expect(r.status).toBe(200);
      first ??= r.body;
      expect(r.body.limit).toBe(2);
      expect(r.body.items.length).toBeLessThanOrEqual(2);
      seen.push(...r.body.items.map((i) => i.id));
      cursor = r.body.nextCursor;
      pages++;
    } while (cursor !== null && pages < 20);
    const all = await get(app, "?accountId=acct-1");
    expect(seen).toEqual(all.body.items.map((i) => i.id));
    expect(new Set(seen).size).toBe(seen.length);
    expect(pages).toBeGreaterThan(1);
    expect(first?.totals).toEqual(all.body.totals);
  });

  it("scopes an agent token to its account and repos", async () => {
    const app = makeApp(
      withLinks(seeded()),
      async () => ({ repos: ["org/a"], accountId: "acct-1" }) as never,
    );
    const { status, body } = await get(app, "", agent);
    expect(status).toBe(200);
    expect(body.byRepo.map((g) => g.key)).toEqual(["org/a"]);
    expect(body.items.map((i) => i.id)).not.toContain("t-other");
    expect(body.items.map((i) => i.id)).not.toContain("p-other");
  });

  it("narrows by repo and session", async () => {
    const app = makeApp(withLinks(seeded()));
    const s = await get(app, "?accountId=acct-1&session=s2");
    expect(
      s.body.items.filter((i) => i.kind === "task").map((i) => i.id),
    ).toEqual(["t2"]);
    const r = await get(app, "?accountId=acct-1&repo=org/zzz");
    expect(r.body.totals).toMatchObject({ tasks: 0, prs: 0 });
  });

  it("merges repeated repo params across repos", async () => {
    const d = withLinks(seeded());
    d.tasks.push(
      blockedTask("t-b", {
        repo: "org/b",
        blockedAt: "2026-11-20T00:00:00.000Z",
      }),
    );
    const app = makeApp(d);
    const both = await get(app, "?accountId=acct-1&repo=org/a&repo=org/b");
    expect(both.body.byRepo.map((g) => g.key).sort()).toEqual([
      "org/a",
      "org/b",
    ]);
    const times = both.body.items.map((i) => i.blockedAt ?? "~");
    expect(times).toEqual([...times].sort());
    const one = await get(app, "?accountId=acct-1&repo=org/b");
    expect(one.body.items.map((i) => i.id)).toEqual(["t-b"]);
  });

  it("filters by owner for tasks and PRs through their session", async () => {
    const d = withLinks(seeded());
    for (const t of d.tasks) if (t.id === "t2") t.ownerId = "own-1";
    d.sessions = [
      { accountId: "acct-1", slug: "s3", ownerId: "own-1", ownerType: "user" },
    ];
    const app = makeApp(d);
    const r = await get(app, "?accountId=acct-1&owner=o@example.com");
    // t2 by its own session owner, p1 through linked t3 in session s3.
    expect(r.body.items.map((i) => i.id).sort()).toEqual(["p1", "t2"]);
    const none = await get(app, "?accountId=acct-1&owner=x@example.com");
    expect(none.body.totals).toMatchObject({ tasks: 0, prs: 0 });
    expect(r.body.ownerLookup).toBe("ok");
    expect(none.body.ownerLookup).toBe("unavailable");
    const bare = await get(app, "?accountId=acct-1");
    expect("ownerLookup" in bare.body).toBe(false);
  });

  it("narrows PRs by session too, not just tasks", async () => {
    // s3 has only the open t3, linked to p1; p3/p4 must not be listed (and so
    // not labelled s3).
    const { body } = await get(
      makeApp(withLinks(seeded())),
      "?accountId=acct-1&session=s3",
    );
    expect(body.totals).toMatchObject({ tasks: 0, prs: 1 });
    expect(body.items.map((i) => [i.id, i.session])).toEqual([["p1", "s3"]]);
  });

  it("walks a cursor over items with no block time, each exactly once", async () => {
    const data: Data = { tasks: [], prs: [] };
    for (let n = 1; n <= 4; n++) {
      data.prs.push(prRow(`pn${n}`, n, { blockedAt: null }));
    }
    const app = makeApp(data);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    let totals: Body["totals"] = { tasks: -1, prs: -1 };
    do {
      const r: { status: number; body: Body } = await get(
        app,
        `?accountId=acct-1&limit=1${cursor ? `&cursor=${cursor}` : ""}`,
      );
      expect(r.status).toBe(200);
      expect(r.body.items.every((i) => i.blockedAt === null)).toBe(true);
      totals = r.body.totals;
      seen.push(...r.body.items.map((i) => i.id));
      cursor = r.body.nextCursor;
      pages++;
    } while (cursor !== null && pages < 20);
    expect(totals).toMatchObject({ tasks: 0, prs: 4 });
    expect(seen).toHaveLength(totals.tasks + totals.prs);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("rejects a bad limit or cursor with 400", async () => {
    const app = makeApp(seeded());
    expect((await get(app, "?limit=0")).status).toBe(400);
    expect((await get(app, "?limit=abc")).status).toBe(400);
    expect((await get(app, "?cursor=not-a-cursor")).status).toBe(400);
  });

  it("reports waiting apart from blocked and merged flagged PRs on their own line", async () => {
    const waiting = (id: string, blockedBy: unknown[]) =>
      blockedTask(id, {
        status: "pending",
        blockedReason: null,
        blockedReasonCode: null,
        blockedAt: null,
        blockedBy,
      });
    const data: Data = {
      tasks: [
        blockedTask("tb"),
        waiting("tw", [
          { type: "hitl" },
          { type: "dependency", id: "d1", status: "pr_open" },
        ]),
        waiting("th", [{ type: "hitl" }]),
      ],
      prs: [prRow("pm", 1, { state: "merged" }), prRow("po", 2)],
    };
    const { status, body } = await get(makeApp(data), "?accountId=acct-1");
    expect(status).toBe(200);
    expect(body.totals).toEqual({
      tasks: 1,
      prs: 1,
      waiting: 2,
      mergedStillFlagged: 1,
    });
    expect(body.items.find((i) => i.id === "tw")).toMatchObject({
      state: "waiting_on_dependency",
      waitingOn: [{ id: "d1", status: "pr_open" }],
    });
    expect(body.items.find((i) => i.id === "th")?.state).toBe(
      "waiting_on_person",
    );
    expect(body.items.find((i) => i.id === "po")?.state).toBe("blocked");
    expect(body.items.map((i) => i.id)).not.toContain("pm");
    expect(body.byRepo.map((g) => g.count)).toEqual([2]);
    expect(body.waiting.byState.map((g) => g.key).sort()).toEqual([
      "waiting_on_dependency",
      "waiting_on_person",
    ]);
    expect(body.waiting.byRepo.map((g) => g.count)).toEqual([2]);
  });

  it("requires auth", async () => {
    const res = await makeApp(seeded()).request("/blocked-summary");
    expect(res.status).toBe(401);
  });
});
