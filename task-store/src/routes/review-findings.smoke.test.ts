/**
 * task-store/src/routes/review-findings.smoke.test.ts
 *
 * Smoke tests for GET /review-findings via in-process app.request() (metrics
 * quality tab 6.3). Wires the REAL ReviewFindingReadService against a small
 * in-memory Prisma double, so the paging, response shape and account scoping
 * are checked end to end without a database.
 */

import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "../app.ts";
import type { ScopeResolver } from "../auth.ts";
import { ReviewFindingReadService } from "../review-finding-read-service.ts";
import type { SessionServiceLike } from "../session-service.ts";
import type { TaskServiceLike } from "../task-service.ts";
import type { TokenServiceLike } from "../token-service.ts";

const ADMIN_TOKEN = "admin-token";
const AGENT_TOKEN = "agent-token";
const T0 = Date.parse("2026-12-01T00:00:00.000Z");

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

type Row = {
  id: string;
  accountId: string;
  repo: string;
  createdAt: Date;
  title: string;
  originalText?: string | null;
  prRecordId?: string;
  posted?: boolean;
  threadId?: string | null;
  severity?: string | null;
  category?: string | null;
  reviewers?: string[];
  verification?: string;
};

function row(id: string, minutes: number, over: Partial<Row> = {}): Row {
  return {
    id,
    accountId: "acct-1",
    repo: "org/a",
    createdAt: new Date(T0 + minutes * 60_000),
    title: `finding ${id}`,
    ...over,
  };
}

type Where = Record<string, unknown>;

function matches(r: Row, where: Where): boolean {
  for (const [k, v] of Object.entries(where)) {
    if (k === "AND") {
      if (!(v as Where[]).every((w) => matches(r, w))) return false;
    } else if (k === "OR") {
      if (!(v as Where[]).some((w) => matches(r, w))) return false;
    } else if (k === "createdAt" && v instanceof Date) {
      if (r.createdAt.getTime() !== v.getTime()) return false;
    } else if (k === "createdAt") {
      const { gte, gt, lt } = v as { gte?: Date; gt?: Date; lt?: Date };
      if (gte && r.createdAt < gte) return false;
      if (gt && r.createdAt <= gt) return false;
      if (lt && r.createdAt >= lt) return false;
    } else if (k === "id" && typeof v === "object") {
      const { gt } = v as { gt?: string };
      if (gt !== undefined && !(r.id > gt)) return false;
    } else if (k === "repo" && typeof v === "object") {
      if (!(v as { in: string[] }).in.includes(r.repo)) return false;
    } else if (k === "reviewers") {
      const list = r.reviewers ?? [];
      const w = v as { has?: string; isEmpty?: boolean };
      if (w.has !== undefined && !list.includes(w.has)) return false;
      if (w.isEmpty && list.length > 0) return false;
    } else if ((r as Record<string, unknown>)[k] !== v) return false;
  }
  return true;
}

function makeApp(rows: Row[], scopeResolver?: ScopeResolver) {
  const find = (where: Where) =>
    rows
      .filter((r) => matches(r, where))
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          a.id.localeCompare(b.id),
      );
  const reviewFinding = {
    async findMany({ where, take }: { where: Where; take?: number }) {
      const found = find(where);
      return take ? found.slice(0, take) : found;
    },
    async count({ where }: { where: Where }) {
      return find(where).length;
    },
  };
  const prisma = {
    reviewFinding,
    pullRequest: {
      async findMany() {
        return [{ id: "pr-1", state: "merged" }];
      },
    },
    prFinding: {
      async findMany() {
        return [
          {
            prRecordId: "pr-1",
            ref: "thread:T1@2",
            disposition: "resolved",
            at: "2026-12-01T00:00:00.000Z",
          },
        ];
      },
    },
    // The service batches its two reads; resolve them in order.
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  } as unknown as ConstructorParameters<typeof ReviewFindingReadService>[0];
  return createTaskStoreApp({
    taskService: unimplemented() as TaskServiceLike,
    tokenService: fakeTokenService(),
    sessionService: unimplemented() as SessionServiceLike,
    reviewFindingReadService: new ReviewFindingReadService(prisma),
    scopeResolver,
  });
}

const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const agent = { Authorization: `Bearer ${AGENT_TOKEN}` };

type Body = {
  findings: { id: string; accountId: string; createdAt: string }[];
  total: number;
  limit: number;
  nextCursor: string | null;
};

describe("GET /review-findings", () => {
  const seeded = () => [
    row("f1", 0),
    row("f2", 1),
    row("f3", 2),
    row("f4", 3),
    row("f5", 4),
    row("x1", 1, { accountId: "acct-2" }),
  ];

  it("narrows the list and total by each group filter", async () => {
    const rows = [
      row("g1", 0, {
        severity: "critical",
        category: "security",
        reviewers: ["code", "security"],
        posted: true,
        verification: "verified",
      }),
      row("g2", 1, {
        severity: null,
        category: null,
        reviewers: [],
        posted: false,
        verification: "dropped",
      }),
    ];
    const get = async (qs: string) => {
      const res = await makeApp(rows).request(
        `/review-findings?accountId=acct-1&${qs}`,
        { headers: admin },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as Body;
      return { ids: body.findings.map((f) => f.id), total: body.total };
    };
    expect(await get("severity=critical")).toEqual({ ids: ["g1"], total: 1 });
    expect(await get("severity=not%20recorded")).toEqual({
      ids: ["g2"],
      total: 1,
    });
    expect(await get("category=security")).toEqual({ ids: ["g1"], total: 1 });
    expect(await get("reviewer=security")).toEqual({ ids: ["g1"], total: 1 });
    expect(await get("reviewer=not%20recorded")).toEqual({
      ids: ["g2"],
      total: 1,
    });
    expect(await get("verification=dropped")).toEqual({
      ids: ["g2"],
      total: 1,
    });
    expect(await get("verification=posted")).toEqual({ ids: ["g1"], total: 1 });
    expect((await get("")).total).toBe(2);
    const bad = await makeApp(rows).request(
      "/review-findings?accountId=acct-1&verification=nope",
      { headers: admin },
    );
    expect(bad.status).toBe(400);
  });

  it("returns the list shape for one account", async () => {
    const res = await makeApp(seeded()).request(
      "/review-findings?accountId=acct-1",
      { headers: admin },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(body.total).toBe(5);
    expect(body.limit).toBe(100);
    expect(body.nextCursor).toBeNull();
    expect(body.findings.map((f) => f.id)).toEqual([
      "f1",
      "f2",
      "f3",
      "f4",
      "f5",
    ]);
    expect(typeof body.findings[0]?.createdAt).toBe("string");
  });

  it("derives an outcome per finding from the ledger and PR state", async () => {
    const base = { prRecordId: "pr-1", posted: true };
    const res = await makeApp([
      row("f1", 0, { ...base, threadId: "T1" }),
      row("f2", 1, { ...base, threadId: "T2" }),
      row("f3", 2, { ...base, posted: false, threadId: null }),
      row("f4", 3, { ...base, threadId: null }),
    ]).request("/review-findings?accountId=acct-1", { headers: admin });
    const body = (await res.json()) as {
      findings: { id: string; outcome: string }[];
    };
    expect(body.findings.map((f) => [f.id, f.outcome])).toEqual([
      ["f1", "fixed"],
      ["f2", "open at merge"],
      ["f3", "not posted"],
      ["f4", "unknown"],
    ]);
  });

  it("never returns originalText, even when the row holds it", async () => {
    const res = await makeApp([
      row("f1", 0, { originalText: "private code" }),
    ]).request("/review-findings?accountId=acct-1", { headers: admin });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("originalText");
    expect(text).not.toContain("private code");
  });

  it("pages with nextCursor and returns each finding once", async () => {
    const app = makeApp(seeded());
    const ids: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs: string = `accountId=acct-1&limit=2${cursor ? `&cursor=${cursor}` : ""}`;
      const res = await app.request(`/review-findings?${qs}`, {
        headers: admin,
      });
      const body = (await res.json()) as Body;
      ids.push(...body.findings.map((f) => f.id));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(3);
    expect(ids).toEqual(["f1", "f2", "f3", "f4", "f5"]);
  });

  it("honours the window and 400s on bad input", async () => {
    const app = makeApp(seeded());
    const from = new Date(T0 + 60_000).toISOString();
    const to = new Date(T0 + 3 * 60_000).toISOString();
    const res = await app.request(
      `/review-findings?accountId=acct-1&from=${from}&to=${to}`,
      { headers: admin },
    );
    const body = (await res.json()) as Body;
    expect(body.findings.map((f) => f.id)).toEqual(["f2", "f3"]);
    for (const q of [
      "from=garbage",
      "to=x",
      "limit=0",
      "limit=abc",
      "cursor=!",
    ]) {
      const bad = await app.request(`/review-findings?${q}`, {
        headers: admin,
      });
      expect(bad.status).toBe(400);
    }
  });

  it("pins agent tokens to their own account and repos", async () => {
    const app = makeApp(seeded(), async () => ({
      repos: ["org/a"],
      accountId: "acct-1",
    }));
    const res = await app.request("/review-findings?accountId=acct-2", {
      headers: agent,
    });
    const body = (await res.json()) as Body;
    expect(body.findings).toHaveLength(5);
    expect(body.findings.every((f) => f.accountId === "acct-1")).toBe(true);
  });

  it("requires auth", async () => {
    const res = await makeApp([]).request("/review-findings");
    expect(res.status).toBe(401);
  });
});
