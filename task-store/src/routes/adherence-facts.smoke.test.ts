/**
 * task-store/src/routes/adherence-facts.smoke.test.ts
 *
 * Smoke tests for GET /adherence-facts via in-process app.request()
 * (service-layer-consolidation 15.1). Wires the REAL AdherenceFactReadService
 * against a small in-memory Prisma double, so the join, the two-phase cursor
 * walk, selection and Principal scoping are checked without a database.
 */

import { describe, expect, it } from "bun:test";
import { AdherenceFactReadService } from "../adherence-fact-read-service.ts";
import { createTaskStoreApp } from "../app.ts";
import type { ScopeResolver } from "../auth.ts";
import type { SessionServiceLike } from "../session-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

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

type Row = Record<string, unknown> & { id: string; updatedAt: Date };
type Where = Record<string, unknown>;

/** Evaluates the subset of Prisma `where` the service emits. */
function matches(r: Row, where: Where): boolean {
  for (const [k, v] of Object.entries(where)) {
    if (v === undefined) continue;
    if (k === "AND") {
      if (!(v as Where[]).every((w) => matches(r, w))) return false;
    } else if (k === "OR") {
      if (!(v as Where[]).some((w) => matches(r, w))) return false;
    } else if (v instanceof Date) {
      if ((r[k] as Date).getTime() !== v.getTime()) return false;
    } else if (v !== null && typeof v === "object") {
      const op = v as { in?: unknown[]; gte?: Date; gt?: Date | string };
      const val = r[k] as unknown;
      if (op.in && !op.in.includes(val)) return false;
      if (op.gte && (val as Date) < op.gte) return false;
      if (op.gt !== undefined && !((val as Date) > (op.gt as Date)))
        return false;
    } else if (r[k] !== v) return false;
  }
  return true;
}

function table(rows: Row[]) {
  return {
    async findMany({
      where,
      take,
      select,
    }: {
      where?: Where;
      take?: number;
      select?: unknown;
    }) {
      void select;
      const found = rows
        .filter((r) => (where ? matches(r, where) : true))
        .sort(
          (a, b) =>
            a.updatedAt.getTime() - b.updatedAt.getTime() ||
            a.id.localeCompare(b.id),
        );
      return take ? found.slice(0, take) : found;
    },
  };
}

function task(id: string, minutes: number, over: Row | Where = {}): Row {
  return {
    id,
    accountId: "acct-1",
    repo: "org/a",
    updatedAt: at(minutes),
    startedAt: null,
    pr: null,
    prCreatedAt: null,
    mergedAt: null,
    deployedAt: null,
    ciFixAttempts: null,
    simplifyTotal: null,
    docsSkipReason: null,
    blockedReason: null,
    blockedReasonCode: null,
    specComplianceResult: null,
    ciGateResult: null,
    ...over,
  } as Row;
}

function pr(id: string, prNumber: number, minutes: number, over: Where = {}) {
  return {
    id,
    accountId: "acct-1",
    repo: "org/a",
    prNumber,
    updatedAt: at(minutes),
    state: "open",
    mergedAt: null,
    prCreatedAt: null,
    commitCount: null,
    commitsCiFix: null,
    patchCycles: 0,
    reviewCycles: 0,
    commitSha: null,
    consecutiveCiFailureCount: 0,
    reviewState: "pending",
    reviewedCommitSha: null,
    agentId: null,
    ...over,
  } as Row;
}

const check = (id: string, taskId: string, status = "ran_passed") =>
  ({
    id,
    taskId,
    status,
    checkName: "lint",
    at: "2026-12-01T00:00:00.000Z",
    updatedAt: at(0),
  }) as Row;

const gateEvent = (id: string, prRecordId: string, over: Where = {}) =>
  ({
    id,
    prRecordId,
    field: "gate",
    method: "recordGate",
    newValue: JSON.stringify({ outcome: "pass" }),
    at: "2026-12-01T00:00:00.000Z",
    createdAt: at(0),
    updatedAt: at(0),
    ...over,
  }) as Row;

interface Data {
  tasks: Row[];
  prs: Row[];
  checks?: Row[];
  events?: Row[];
  taskEvents?: Row[];
}

function makeApp(data: Data, scopeResolver?: ScopeResolver) {
  const prisma = {
    task: table(data.tasks),
    pullRequest: table(data.prs),
    verificationCheck: table(data.checks ?? []),
    pullRequestEvent: table(data.events ?? []),
    taskEvent: table(data.taskEvents ?? []),
    prFinding: table([]),
    reviewerOutcome: table([]),
  } as unknown as ConstructorParameters<typeof AdherenceFactReadService>[0];
  return createTaskStoreApp({
    taskService: unimplemented() as TaskServiceLike,
    tokenService: fakeTokenService(),
    sessionService: unimplemented() as SessionServiceLike,
    adherenceFactReadService: new AdherenceFactReadService(prisma),
    scopeResolver,
  });
}

const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const agent = { Authorization: `Bearer ${AGENT_TOKEN}` };

interface Body {
  phase: "tasks" | "prs";
  tasks: { id: string; checks: { status: string }[] }[];
  prs: {
    id: string;
    repo: string;
    prNumber: number;
    gateEvents: { id: string; newValue: string | null }[];
  }[];
  limit: number;
  nextCursor: string | null;
}

async function get(
  app: ReturnType<typeof makeApp>,
  qs: string,
  headers = admin,
): Promise<{ status: number; body: Body }> {
  const res = await app.request(`/adherence-facts${qs}`, { headers });
  return { status: res.status, body: (await res.json()) as Body };
}

/** Follow nextCursor to the end; returns every page. */
async function walk(
  app: ReturnType<typeof makeApp>,
  qs: string,
  headers = admin,
): Promise<Body[]> {
  const pages: Body[] = [];
  let cursor: string | null = null;
  do {
    const { status, body }: { status: number; body: Body } = await get(
      app,
      `${qs}${cursor ? `&cursor=${cursor}` : ""}`,
      headers,
    );
    expect(status).toBe(200);
    pages.push(body);
    cursor = body.nextCursor;
  } while (cursor !== null && pages.length < 50);
  return pages;
}

const seeded = (): Data => ({
  tasks: [
    task("t1", 0, { pr: 7 }),
    task("t2", 1),
    task("t3", 2),
    task("t-other-acct", 1, { accountId: "acct-2", repo: "org/b" }),
  ],
  prs: [
    pr("p7", 7, 3),
    pr("p8", 8, 4),
    pr("p9", 9, 5),
    pr("p-other-acct", 7, 3, { accountId: "acct-2", repo: "org/b" }),
  ],
  checks: [
    check("c1", "t1"),
    check("c2", "t1", "ran_failed"),
    check("c3", "t2"),
  ],
  events: [
    gateEvent("e1", "p7"),
    gateEvent("e2", "p7", { field: "reviewState", method: "patch" }),
    gateEvent("e3", "p8"),
  ],
});

describe("GET /adherence-facts", () => {
  it("joins checks onto tasks and gate events onto PRs", async () => {
    const pages = await walk(makeApp(seeded()), "?accountId=acct-1");
    const tasks = pages.flatMap((p) => p.tasks);
    const prs = pages.flatMap((p) => p.prs);
    expect(tasks.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
    expect(tasks[0]?.checks.map((c) => c.status)).toEqual([
      "ran_passed",
      "ran_failed",
    ]);
    expect(tasks[2]?.checks).toEqual([]);
    expect(prs.map((p) => p.id)).toEqual(["p7", "p8", "p9"]);
    // Only gate events (field gate, method recordGate) are joined.
    expect(prs[0]?.gateEvents.map((e) => e.id)).toEqual(["e1"]);
    expect(prs[1]?.gateEvents.map((e) => e.id)).toEqual(["e3"]);
    expect(prs[2]?.gateEvents).toEqual([]);
  });

  it("projects every task and PR column from its own source column", async () => {
    // Distinct non-null values per column, so any same-typed swap fails.
    const iso = (m: number) => at(m).toISOString();
    const taskCols = {
      repo: "org/a",
      startedAt: iso(101),
      pr: 42,
      prCreatedAt: iso(102),
      mergedAt: iso(103),
      deployedAt: iso(104),
      ciFixAttempts: 3,
      simplifyTotal: 5,
      docsSkipReason: "docs-skip",
      blockedReason: "blocked-text",
      blockedReasonCode: "blocked-code",
      specComplianceResult: { verdict: "MET", criteria: 4 },
      ciGateResult: "ci-gate",
    };
    const prCols = {
      repo: "org/a",
      prNumber: 42,
      accountId: "acct-1",
      state: "merged",
      mergedAt: iso(201),
      prCreatedAt: iso(202),
      commitCount: 11,
      commitsCiFix: 12,
      patchCycles: 13,
      reviewCycles: 14,
      commitSha: "sha-head",
      consecutiveCiFailureCount: 15,
      reviewState: "approved",
      reviewedCommitSha: "sha-reviewed",
      agentId: "agent-9",
    };
    const app = makeApp({
      tasks: [task("t-full", 0, taskCols)],
      prs: [pr("p-full", 42, 1, prCols)],
    });
    const pages = await walk(app, "?accountId=acct-1");
    const tasks = pages.flatMap((p) => p.tasks) as unknown[];
    const prs = pages.flatMap((p) => p.prs) as unknown[];
    expect(tasks).toEqual([
      {
        id: "t-full",
        ...taskCols,
        checks: [],
        gateEvents: [],
        closingEvents: [],
      },
    ]);
    expect(prs).toEqual([
      {
        id: "p-full",
        ...prCols,
        gateEvents: [],
        closingEvents: [],
        lifecycleEvents: [],
        resolvedFindings: [],
        privateScanStatuses: [],
      },
    ]);
  });

  it("pages with an explicit cursor and drops nothing", async () => {
    const pages = await walk(makeApp(seeded()), "?accountId=acct-1&limit=2");
    expect(pages.map((p) => p.phase)).toEqual(["tasks", "tasks", "prs", "prs"]);
    expect(pages.map((p) => p.tasks.length + p.prs.length)).toEqual([
      2, 1, 2, 1,
    ]);
    expect(pages.at(-1)?.nextCursor).toBeNull();
    expect(pages.slice(0, -1).every((p) => p.nextCursor !== null)).toBe(true);
    expect(pages[0]?.limit).toBe(2);
  });

  it("breaks equal-updatedAt ties by id across page boundaries", async () => {
    const data: Data = {
      tasks: [task("t1", 0), task("t2", 0), task("t3", 0)],
      prs: [pr("p1", 1, 0), pr("p2", 2, 0), pr("p3", 3, 0)],
    };
    const pages = await walk(makeApp(data), "?accountId=acct-1&limit=1");
    expect(pages.flatMap((p) => p.tasks).map((t) => t.id)).toEqual([
      "t1",
      "t2",
      "t3",
    ]);
    expect(pages.flatMap((p) => p.prs).map((p) => p.id)).toEqual([
      "p1",
      "p2",
      "p3",
    ]);
    expect(pages.at(-1)?.nextCursor).toBeNull();
  });

  it("moves from the last task page to the PR phase when tasks fill exactly one page", async () => {
    const pages = await walk(makeApp(seeded()), "?accountId=acct-1&limit=3");
    expect(pages.map((p) => p.phase)).toEqual(["tasks", "prs"]);
    expect(pages[0]?.tasks).toHaveLength(3);
    expect(pages[0]?.nextCursor).not.toBeNull();
    expect(pages[1]?.prs).toHaveLength(3);
    expect(pages[1]?.nextCursor).toBeNull();
  });

  it("honours since on updatedAt", async () => {
    const since = at(2).toISOString();
    const pages = await walk(
      makeApp(seeded()),
      `?accountId=acct-1&since=${since}`,
    );
    expect(pages.flatMap((p) => p.tasks).map((t) => t.id)).toEqual(["t3"]);
    expect(pages.flatMap((p) => p.prs).map((p) => p.id)).toEqual([
      "p7",
      "p8",
      "p9",
    ]);
  });

  it("taskIds selects those tasks and the PR records they point at", async () => {
    const pages = await walk(
      makeApp(seeded()),
      "?accountId=acct-1&taskIds=t1,t2,t-other-acct",
    );
    expect(pages.flatMap((p) => p.tasks).map((t) => t.id)).toEqual([
      "t1",
      "t2",
    ]);
    expect(pages.flatMap((p) => p.prs).map((p) => p.id)).toEqual(["p7"]);
  });

  it("prRefs selects PR records directly and leaves the task phase empty", async () => {
    const pages = await walk(
      makeApp(seeded()),
      "?accountId=acct-1&prRefs=org/a%238,org/a%239",
    );
    expect(pages.flatMap((p) => p.tasks)).toEqual([]);
    expect(pages.flatMap((p) => p.prs).map((p) => p.id)).toEqual(["p8", "p9"]);
  });

  it("taskIds and prRefs together select the union of PR records", async () => {
    const pages = await walk(
      makeApp(seeded()),
      "?accountId=acct-1&taskIds=t1&prRefs=org/a%238",
    );
    expect(pages.flatMap((p) => p.tasks).map((t) => t.id)).toEqual(["t1"]);
    expect(pages.flatMap((p) => p.prs).map((p) => p.id)).toEqual(["p7", "p8"]);
  });

  it("400s on bad input", async () => {
    const app = makeApp(seeded());
    for (const q of [
      "since=garbage",
      "limit=0",
      "limit=abc",
      "cursor=!",
      "prRefs=not-a-ref",
      "prRefs=org/a%230",
    ]) {
      const bad = await app.request(`/adherence-facts?${q}`, {
        headers: admin,
      });
      expect(bad.status).toBe(400);
    }
    const many = Array.from({ length: 501 }, (_, i) => `t${i}`).join(",");
    const res = await app.request(`/adherence-facts?taskIds=${many}`, {
      headers: admin,
    });
    expect(res.status).toBe(400);
  });

  it("defaults limit to 200 and caps it at 1000", async () => {
    const app = makeApp(seeded());
    const dflt = await get(app, "?accountId=acct-1");
    expect(dflt.status).toBe(200);
    expect(dflt.body.limit).toBe(200);
    const capped = await get(app, "?accountId=acct-1&limit=5000");
    expect(capped.status).toBe(200);
    expect(capped.body.limit).toBe(1000);
  });

  it("400s on more than 500 valid prRefs", async () => {
    const refs = Array.from({ length: 501 }, (_, i) => `org/a%23${i + 1}`).join(
      ",",
    );
    const res = await makeApp(seeded()).request(
      `/adherence-facts?accountId=acct-1&prRefs=${refs}`,
      { headers: admin },
    );
    expect(res.status).toBe(400);
  });

  it("pins agent tokens to their own account and repos", async () => {
    const data = seeded();
    data.tasks.push(task("t-other-repo", 1, { repo: "org/secret" }));
    data.prs.push(pr("p-other-repo", 20, 4, { repo: "org/secret" }));
    const app = makeApp(data, async () => ({
      repos: ["org/a"],
      accountId: "acct-1",
    }));
    // The agent's accountId query is ignored: its own account always wins.
    const pages = await walk(app, "?accountId=acct-2", agent);
    expect(pages.flatMap((p) => p.tasks).map((t) => t.id)).toEqual([
      "t1",
      "t2",
      "t3",
    ]);
    expect(pages.flatMap((p) => p.prs).map((p) => p.id)).toEqual([
      "p7",
      "p8",
      "p9",
    ]);
  });

  it("does not leak out-of-scope rows through taskIds or prRefs", async () => {
    const app = makeApp(seeded(), async () => ({
      repos: ["org/a"],
      accountId: "acct-1",
    }));
    const pages = await walk(
      app,
      "?taskIds=t-other-acct&prRefs=org/b%237",
      agent,
    );
    expect(pages.flatMap((p) => p.tasks)).toEqual([]);
    expect(pages.flatMap((p) => p.prs)).toEqual([]);
  });

  it("returns nothing for an agent with no repos", async () => {
    const app = makeApp(seeded(), async () => ({
      repos: [],
      accountId: "acct-1",
    }));
    const { body } = await get(app, "", agent);
    expect(body.tasks).toEqual([]);
    expect(body.prs).toEqual([]);
    expect(body.nextCursor).toBeNull();
  });

  it("requires auth", async () => {
    const res = await makeApp({ tasks: [], prs: [] }).request(
      "/adherence-facts",
    );
    expect(res.status).toBe(401);
  });
});
