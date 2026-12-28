/**
 * task-store/src/routes/gate-events.smoke.test.ts
 *
 * Smoke tests for GET /gate-events via in-process app.request()
 * (adherence-reasons 3.5). Wires the REAL GateEventReadService against a small
 * in-memory Prisma double, so the paging, response shape, gate-only filter and
 * account scoping are checked end to end without a database.
 */

import { describe, expect, it } from "bun:test";
import { createTaskStoreApp } from "../app.ts";
import type { ScopeResolver } from "../auth.ts";
import { GateEventReadService } from "../gate-event-read-service.ts";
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
  prRecordId: string;
  field: string;
  method: string;
  newValue: string | null;
  at: string;
  createdAt: Date;
  pullRequest: { repo: string; prNumber: number; accountId: string };
};

function row(id: string, minutes: number, over: Partial<Row> = {}): Row {
  const createdAt = new Date(T0 + minutes * 60_000);
  return {
    id,
    prRecordId: `pr-${id}`,
    field: "gate",
    method: "recordGate",
    newValue: JSON.stringify({ outcome: "pass", runId: `run-${id}` }),
    at: createdAt.toISOString(),
    createdAt,
    pullRequest: { repo: "org/a", prNumber: 7, accountId: "acct-1" },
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
      const { gte, gt } = v as { gte?: Date; gt?: Date };
      if (gte && r.createdAt < gte) return false;
      if (gt && r.createdAt <= gt) return false;
    } else if (k === "id" && typeof v === "object") {
      const { gt } = v as { gt?: string };
      if (gt !== undefined && !(r.id > gt)) return false;
    } else if (k === "pullRequest") {
      const pr = v as { accountId?: string; repo?: string | { in: string[] } };
      if (
        pr.accountId !== undefined &&
        r.pullRequest.accountId !== pr.accountId
      )
        return false;
      if (typeof pr.repo === "string" && r.pullRequest.repo !== pr.repo)
        return false;
      if (
        typeof pr.repo === "object" &&
        !pr.repo.in.includes(r.pullRequest.repo)
      )
        return false;
    } else if ((r as Record<string, unknown>)[k] !== v) return false;
  }
  return true;
}

function makeApp(rows: Row[], scopeResolver?: ScopeResolver) {
  const pullRequestEvent = {
    async findMany({ where, take }: { where: Where; take?: number }) {
      const found = rows
        .filter((r) => matches(r, where))
        .sort(
          (a, b) =>
            a.createdAt.getTime() - b.createdAt.getTime() ||
            a.id.localeCompare(b.id),
        );
      return take ? found.slice(0, take) : found;
    },
  };
  const prisma = {
    pullRequestEvent,
  } as unknown as ConstructorParameters<typeof GateEventReadService>[0];
  return createTaskStoreApp({
    taskService: unimplemented() as TaskServiceLike,
    tokenService: fakeTokenService(),
    sessionService: unimplemented() as SessionServiceLike,
    gateEventReadService: new GateEventReadService(prisma),
    scopeResolver,
  });
}

const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const agent = { Authorization: `Bearer ${AGENT_TOKEN}` };

type Body = {
  events: {
    id: string;
    prId: string;
    repo: string;
    prNumber: number;
    newValue: string | null;
  }[];
  limit: number;
  nextCursor: string | null;
};

describe("GET /gate-events", () => {
  const seeded = () => [
    row("g1", 0),
    row("g2", 1),
    row("g3", 2),
    row("g4", 3),
    row("g5", 4),
    row("x1", 1, {
      pullRequest: { repo: "org/a", prNumber: 9, accountId: "acct-2" },
    }),
    row("other", 1, { field: "reviewState", method: "patch" }),
  ];

  it("returns gate events keyed to their PR, for one account", async () => {
    const res = await makeApp(seeded()).request(
      "/gate-events?accountId=acct-1",
      { headers: admin },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(body.limit).toBe(100);
    expect(body.nextCursor).toBeNull();
    expect(body.events.map((e) => e.id)).toEqual([
      "g1",
      "g2",
      "g3",
      "g4",
      "g5",
    ]);
    expect(body.events[0]).toMatchObject({
      prId: "pr-g1",
      repo: "org/a",
      prNumber: 7,
    });
    expect(JSON.parse(body.events[0]?.newValue ?? "{}").runId).toBe("run-g1");
  });

  it("pages with nextCursor and returns each event once", async () => {
    const app = makeApp(seeded());
    const ids: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs: string = `accountId=acct-1&limit=2${cursor ? `&cursor=${cursor}` : ""}`;
      const res = await app.request(`/gate-events?${qs}`, { headers: admin });
      const body = (await res.json()) as Body;
      ids.push(...body.events.map((e) => e.id));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(3);
    expect(ids).toEqual(["g1", "g2", "g3", "g4", "g5"]);
  });

  it("honours since and 400s on bad input", async () => {
    const app = makeApp(seeded());
    const since = new Date(T0 + 3 * 60_000).toISOString();
    const res = await app.request(
      `/gate-events?accountId=acct-1&since=${since}`,
      { headers: admin },
    );
    expect(((await res.json()) as Body).events.map((e) => e.id)).toEqual([
      "g4",
      "g5",
    ]);
    for (const q of ["since=garbage", "limit=0", "limit=abc", "cursor=!"]) {
      const bad = await app.request(`/gate-events?${q}`, { headers: admin });
      expect(bad.status).toBe(400);
    }
  });

  it("pins agent tokens to their own account and repos", async () => {
    const app = makeApp(seeded(), async () => ({
      repos: ["org/a"],
      accountId: "acct-1",
    }));
    const res = await app.request("/gate-events?accountId=acct-2", {
      headers: agent,
    });
    const body = (await res.json()) as Body;
    expect(body.events.map((e) => e.id)).toEqual([
      "g1",
      "g2",
      "g3",
      "g4",
      "g5",
    ]);
  });

  it("returns nothing for an agent with no repos", async () => {
    const app = makeApp(seeded(), async () => ({
      repos: [],
      accountId: "acct-1",
    }));
    const res = await app.request("/gate-events", { headers: agent });
    expect(((await res.json()) as Body).events).toEqual([]);
  });

  it("requires auth", async () => {
    const res = await makeApp([]).request("/gate-events");
    expect(res.status).toBe(401);
  });
});
