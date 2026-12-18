/**
 * task-store/src/routes/review-pass-sibling-usage.smoke.test.ts
 *
 * Smoke tests for GET /review-passes/sibling-usage via in-process
 * app.request(). Wires the REAL ReviewPassSiblingUsageReadService against a
 * small in-memory Prisma double: auth, response shape, range and repo
 * filters, paging and account scoping, without a database.
 */

import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "../app.ts";
import type { ScopeResolver } from "../auth.ts";
import { ReviewPassSiblingUsageReadService } from "../review-pass-sibling-usage-read-service.ts";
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
  prRecordId: string;
  passKey: string;
  reviewerType: string;
  createdAt: Date;
  siblingsOpened: string[];
};

function row(id: string, minutes: number, over: Partial<Row> = {}): Row {
  return {
    id,
    accountId: "acct-1",
    repo: "org/a",
    prRecordId: "pr-1",
    passKey: "commit:abc",
    reviewerType: "code",
    createdAt: new Date(T0 + minutes * 60_000),
    siblingsOpened: [],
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
    } else if ((r as Record<string, unknown>)[k] !== v) return false;
  }
  return true;
}

function makeApp(rows: Row[], scopeResolver?: ScopeResolver) {
  const prisma = {
    reviewerOutcome: {
      async findMany({ where, take }: { where: Where; take?: number }) {
        const found = rows
          .filter((r) => matches(r, where))
          .sort(
            (a, b) =>
              a.createdAt.getTime() - b.createdAt.getTime() ||
              a.id.localeCompare(b.id),
          )
          .map((r) => ({
            ...r,
            siblingMode: "available",
            siblingsOffered: ["org/sib"],
            privateScanStatus: "clean",
            privateScanReason: null,
            privateScanMs: 1200,
          }));
        return take ? found.slice(0, take) : found;
      },
    },
  } as unknown as ConstructorParameters<
    typeof ReviewPassSiblingUsageReadService
  >[0];
  return createTaskStoreApp({
    taskService: unimplemented() as TaskServiceLike,
    tokenService: fakeTokenService(),
    sessionService: unimplemented() as SessionServiceLike,
    reviewPassSiblingUsageReadService: new ReviewPassSiblingUsageReadService(
      prisma,
    ),
    scopeResolver,
  });
}

const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const agent = { Authorization: `Bearer ${AGENT_TOKEN}` };
const PATH = "/review-passes/sibling-usage";

type Body = {
  rows: (Record<string, unknown> & { id: string; accountId?: string })[];
  limit: number;
  nextCursor: string | null;
};
const ids = (b: Body) => b.rows.map((r) => r.id);

describe("GET /review-passes/sibling-usage", () => {
  const seeded = () => [
    row("r1", 0),
    row("r2", 1, { siblingsOpened: ["org/sib"] }),
    row("r3", 2),
    row("r4", 3, { repo: "org/b" }),
    row("x1", 1, { accountId: "acct-2" }),
  ];

  it("requires auth", async () => {
    expect((await makeApp([]).request(PATH)).status).toBe(401);
  });

  it("returns rows with the pass sibling fields and no text fields", async () => {
    const res = await makeApp(seeded()).request(`${PATH}?accountId=acct-1`, {
      headers: admin,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(body.limit).toBe(500);
    expect(body.nextCursor).toBeNull();
    expect(ids(body)).toEqual(["r1", "r2", "r3", "r4"]);
    expect(body.rows[1]).toMatchObject({
      repo: "org/a",
      reviewerType: "code",
      siblingMode: "available",
      siblingsOffered: ["org/sib"],
      siblingsOpened: ["org/sib"],
      privateScanStatus: "clean",
      privateScanMs: 1200,
    });
    expect(typeof body.rows[0]?.createdAt).toBe("string");
  });

  it("filters by repo, since and until (exclusive)", async () => {
    const app = makeApp(seeded());
    const get = async (qs: string) =>
      ids(
        (await (
          await app.request(`${PATH}?accountId=acct-1&${qs}`, {
            headers: admin,
          })
        ).json()) as Body,
      );
    expect(await get("repo=org/b")).toEqual(["r4"]);
    const at = (m: number) => new Date(T0 + m * 60_000).toISOString();
    expect(await get(`since=${at(1)}&until=${at(3)}`)).toEqual(["r2", "r3"]);
  });

  it("pages with nextCursor and returns each row once", async () => {
    const app = makeApp(seeded());
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs: string = `accountId=acct-1&limit=3${cursor ? `&cursor=${cursor}` : ""}`;
      const body = (await (
        await app.request(`${PATH}?${qs}`, { headers: admin })
      ).json()) as Body;
      seen.push(...ids(body));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(2);
    expect(seen).toEqual(["r1", "r2", "r3", "r4"]);
  });

  it("400s on bad input", async () => {
    const app = makeApp(seeded());
    for (const q of ["since=garbage", "until=x", "limit=0", "cursor=!"]) {
      expect(
        (await app.request(`${PATH}?${q}`, { headers: admin })).status,
      ).toBe(400);
    }
  });

  it("pins agent tokens to their own account and repos", async () => {
    const app = makeApp(seeded(), async () => ({
      repos: ["org/a"],
      accountId: "acct-1",
    }));
    const res = await app.request(`${PATH}?accountId=acct-2`, {
      headers: agent,
    });
    expect(ids((await res.json()) as Body)).toEqual(["r1", "r2", "r3"]);
  });

  it("does not let a repo-scoped agent token read another repo via ?repo=", async () => {
    const app = makeApp(seeded(), async () => ({
      repos: ["org/a"],
      accountId: "acct-1",
    }));
    const res = await app.request(`${PATH}?repo=org/b`, { headers: agent });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Body).rows).toEqual([]);
  });
});
