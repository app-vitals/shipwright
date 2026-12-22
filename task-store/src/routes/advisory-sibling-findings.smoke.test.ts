/**
 * task-store/src/routes/advisory-sibling-findings.smoke.test.ts
 *
 * Smoke tests for GET /review-findings/advisory-siblings via in-process
 * app.request(). Wires the REAL AdvisorySiblingFindingReadService against a
 * small in-memory Prisma double: auth, response shape (pass fields, no
 * originalText), filters, paging and account scoping, without a database.
 */

import { describe, expect, it } from "bun:test";
import { AdvisorySiblingFindingReadService } from "../advisory-sibling-finding-read-service.ts";
import { createTaskStoreApp } from "../app.ts";
import type { ScopeResolver } from "../auth.ts";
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
  createdAt: Date;
  title: string;
  advisory: boolean;
  siblingsRelied: string[];
  verification: string;
  originalText?: string | null;
};

function row(id: string, minutes: number, over: Partial<Row> = {}): Row {
  return {
    id,
    accountId: "acct-1",
    repo: "org/a",
    prRecordId: "pr-1",
    passKey: "commit:abc",
    createdAt: new Date(T0 + minutes * 60_000),
    title: `finding ${id}`,
    advisory: true,
    siblingsRelied: ["org/sib"],
    verification: "verified",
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
    } else if (k === "siblingsRelied") {
      if (!r.siblingsRelied.includes((v as { has: string }).has)) return false;
    } else if ((r as Record<string, unknown>)[k] !== v) return false;
  }
  return true;
}

const OUTCOME = {
  prRecordId: "pr-1",
  passKey: "commit:abc",
  siblingMode: "available",
  siblingsOffered: ["org/sib"],
  privateScanStatus: "clean",
  privateScanReason: null,
  privateScanMs: 1200,
};

function makeApp(rows: Row[], scopeResolver?: ScopeResolver) {
  const find = (where: Where) =>
    rows
      .filter((r) => matches(r, where))
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          a.id.localeCompare(b.id),
      );
  const prisma = {
    reviewFinding: {
      async findMany({ where, take }: { where: Where; take?: number }) {
        const found = find(where);
        return take ? found.slice(0, take) : found;
      },
      async count({ where }: { where: Where }) {
        return find(where).length;
      },
    },
    reviewerOutcome: {
      async findMany({ where }: { where: { OR: Where[] } }) {
        return where.OR.some(
          (p) => p.prRecordId === "pr-1" && p.passKey === "commit:abc",
        )
          ? [OUTCOME]
          : [];
      },
    },
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  } as unknown as ConstructorParameters<
    typeof AdvisorySiblingFindingReadService
  >[0];
  return createTaskStoreApp({
    taskService: unimplemented() as TaskServiceLike,
    tokenService: fakeTokenService(),
    sessionService: unimplemented() as SessionServiceLike,
    advisorySiblingFindingReadService: new AdvisorySiblingFindingReadService(
      prisma,
    ),
    scopeResolver,
  });
}

const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const agent = { Authorization: `Bearer ${AGENT_TOKEN}` };
const PATH = "/review-findings/advisory-siblings";

type Body = {
  findings: Record<string, unknown> & { id: string; accountId: string }[];
  total: number;
  limit: number;
  nextCursor: string | null;
};
type F = { id: string; accountId: string } & Record<string, unknown>;
const ids = (b: unknown) => (b as { findings: F[] }).findings.map((f) => f.id);

describe("GET /review-findings/advisory-siblings", () => {
  const seeded = () => [
    row("f1", 0),
    row("f2", 1),
    row("f3", 2, { siblingsRelied: ["org/other"] }),
    row("f4", 3, { verification: "dropped" }),
    row("f5", 4, { repo: "org/b" }),
    row("n1", 1, { advisory: false }),
    row("x1", 1, { accountId: "acct-2" }),
  ];

  it("requires auth", async () => {
    const res = await makeApp([]).request(PATH);
    expect(res.status).toBe(401);
  });

  it("returns advisory findings with pass fields and siblingsRelied", async () => {
    const res = await makeApp(seeded()).request(`${PATH}?accountId=acct-1`, {
      headers: admin,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body & { findings: F[] };
    expect(body.total).toBe(5);
    expect(body.limit).toBe(100);
    expect(body.nextCursor).toBeNull();
    expect(ids(body)).toEqual(["f1", "f2", "f3", "f4", "f5"]);
    expect(body.findings[0]).toMatchObject({
      siblingsRelied: ["org/sib"],
      siblingMode: "available",
      siblingsOffered: ["org/sib"],
      privateScanStatus: "clean",
      privateScanReason: null,
      privateScanMs: 1200,
    });
    expect(typeof body.findings[0]?.createdAt).toBe("string");
  });

  it("never returns originalText", async () => {
    const res = await makeApp([
      row("f1", 0, { originalText: "private code" }),
    ]).request(`${PATH}?accountId=acct-1`, { headers: admin });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("originalText");
    expect(text).not.toContain("private code");
  });

  it("filters by repo, since, siblingRepo and verification", async () => {
    const app = makeApp(seeded());
    const get = async (qs: string) =>
      ids(
        await (
          await app.request(`${PATH}?accountId=acct-1&${qs}`, {
            headers: admin,
          })
        ).json(),
      );
    expect(await get("repo=org/b")).toEqual(["f5"]);
    expect(
      await get(`since=${new Date(T0 + 3 * 60_000).toISOString()}`),
    ).toEqual(["f4", "f5"]);
    expect(
      await get(`until=${new Date(T0 + 3 * 60_000).toISOString()}`),
    ).toEqual(["f1", "f2", "f3"]);
    expect(
      await get(
        `since=${new Date(T0 + 1 * 60_000).toISOString()}&until=${new Date(T0 + 3 * 60_000).toISOString()}`,
      ),
    ).toEqual(["f2", "f3"]);
    expect(await get("siblingRepo=org/other")).toEqual(["f3"]);
    expect(await get("verification=dropped")).toEqual(["f4"]);
  });

  it("pages with nextCursor and returns each finding once", async () => {
    const app = makeApp(seeded());
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs: string = `accountId=acct-1&limit=2${cursor ? `&cursor=${cursor}` : ""}`;
      const res = await app.request(`${PATH}?${qs}`, { headers: admin });
      const body = (await res.json()) as Body;
      seen.push(...ids(body));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual(["f1", "f2", "f3", "f4", "f5"]);
  });

  it("400s on bad input", async () => {
    const app = makeApp(seeded());
    for (const q of [
      "since=garbage",
      "until=garbage",
      "verification=maybe",
      "limit=0",
      "limit=abc",
      "cursor=!",
    ]) {
      const bad = await app.request(`${PATH}?${q}`, { headers: admin });
      expect(bad.status).toBe(400);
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
    const body = (await res.json()) as { findings: F[] };
    expect(ids(body)).toEqual(["f1", "f2", "f3", "f4"]);
    expect(body.findings.every((f) => f.accountId === "acct-1")).toBe(true);
  });
});
