/**
 * task-store/src/routes/sessions.smoke.test.ts
 *
 * Smoke tests for the /sessions routes via in-process app.request(), mirroring
 * routes/tasks.openapi.smoke.test.ts's pattern: createSessionsRoutes is
 * exercised directly against an injected SessionServiceLike double (no real
 * DB), wrapped in a minimal parent app that sets the auth context variables
 * (agentId/repos) the way the real bearer-auth middleware would.
 *
 * Per SESH-2.2's test decision (AC5): smoke tests only. SessionService's real
 * list()/get() logic is not under test here — the fake below implements the
 * same filtering/sorting/visibility semantics purely so route-level wiring
 * (query param parsing, agentScope construction, 404 mapping) can be
 * exercised end to end.
 */

import { describe, expect, it } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { Principal } from "../access-policy.ts";
import { createStandaloneAccountLookup } from "../account-lookup.ts";
import { resolveReadAccount } from "../account-scope.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { DEFAULT_ACCOUNT_ID } from "../default-account.ts";
import {
  AccountChoiceRequiredError,
  ApiError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../errors.ts";
import { buildTaskStoreSpec } from "../generate-spec.ts";
import { type SpecParam, sampleValue } from "../lib/spec-param-sample.ts";
import { SessionPlanService } from "../session-plan-service.ts";
import type {
  PlanningLock,
  SessionListFilters,
  SessionListItem,
  SessionListResult,
  SessionServiceLike,
  SessionUpdatePatch,
} from "../session-service.ts";
import { createSessionsRoutes } from "./sessions.ts";

// ─── Fake double ──────────────────────────────────────────────────────────────

interface FakeSessionRecord extends SessionListItem {
  /** Tasks used only by the fake's agentScope visibility check — not part of the real response shape. */
  scopeTasks: { assignee: string | null; repo: string | null }[];
}

function activityTime(v: string | null): number {
  return v === null ? Number.NEGATIVE_INFINITY : new Date(v).getTime();
}

function toItem(record: FakeSessionRecord): SessionListItem {
  const { scopeTasks: _scopeTasks, ...item } = record;
  return item;
}

function visible(
  record: FakeSessionRecord,
  agentScope?: { agentId: string; repos: string[] },
): boolean {
  if (!agentScope) return true;
  return record.scopeTasks.some(
    (t) =>
      t.assignee === agentScope.agentId ||
      (t.repo !== null && agentScope.repos.includes(t.repo)),
  );
}

function fakeSessionService(records: FakeSessionRecord[]): SessionServiceLike {
  const locks = new Map<string, PlanningLock>();
  return {
    async list(
      callerFilters: SessionListFilters = {},
      principal?: Principal,
    ): Promise<SessionListResult> {
      // Mirrors SessionService.list: the account scope comes from the principal.
      const filters = principal
        ? {
            ...callerFilters,
            accountId: resolveReadAccount(principal, callerFilters.accountId),
          }
        : callerFilters;
      let items = records.filter((r) => visible(r, filters.agentScope));
      if (filters.repoScope !== undefined) {
        const allowed = new Set(filters.repoScope);
        items = items.filter(
          (r) => r.repos.length > 0 && r.repos.every((x) => allowed.has(x)),
        );
      }

      if (filters.accountId != null) {
        const accountId = filters.accountId;
        items = items.filter((r) => r.accountId === accountId);
      }

      if (filters.q) {
        const needle = filters.q.toLowerCase();
        items = items.filter(
          (r) =>
            r.slug.toLowerCase().includes(needle) ||
            (r.title ?? "").toLowerCase().includes(needle),
        );
      }

      if (filters.ownerId !== undefined) {
        const ownerId = filters.ownerId;
        items = items.filter((r) => r.ownerId === ownerId);
      }
      if (filters.owner !== undefined) {
        const owner = filters.owner;
        items = items.filter((r) => r.owner === owner);
      }

      if (filters.state === undefined) {
        items = items.filter((r) => !r.archived && r.state !== "closed");
      } else if (filters.state === "archived") {
        items = items.filter((r) => r.archived);
      } else if (filters.state !== "all") {
        items = items.filter((r) => r.state === filters.state);
      }

      if (filters.agentId !== undefined) {
        const agentIdList = Array.isArray(filters.agentId)
          ? filters.agentId
          : [filters.agentId];
        items = items.filter((r) =>
          r.agentIds.some((id) => agentIdList.includes(id)),
        );
      }

      if (filters.repo !== undefined) {
        const repoList = Array.isArray(filters.repo)
          ? filters.repo
          : [filters.repo];
        items = items.filter((r) =>
          r.repos.some((repo) => repoList.includes(repo)),
        );
      }

      if (filters.org !== undefined) {
        const orgList = Array.isArray(filters.org)
          ? filters.org
          : [filters.org];
        items = items.filter((r) =>
          r.repos.some((repo) => orgList.includes(repo.split("/")[0])),
        );
      }

      let sorted = [...items];
      if (filters.sort === "waitingSince") {
        const waiting = sorted.filter((r) => r.state === "waiting");
        const nonWaiting = sorted.filter((r) => r.state !== "waiting");
        waiting.sort(
          (a, b) =>
            new Date(a.waitingSince as string).getTime() -
            new Date(b.waitingSince as string).getTime(),
        );
        nonWaiting.sort(
          (a, b) =>
            activityTime(b.lastActivityAt) - activityTime(a.lastActivityAt),
        );
        sorted = [...waiting, ...nonWaiting];
      } else if (filters.sort === "createdAt") {
        sorted.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      } else {
        sorted.sort(
          (a, b) =>
            activityTime(b.lastActivityAt) - activityTime(a.lastActivityAt),
        );
      }

      const total = sorted.length;
      const limit = filters.limit ?? 50;
      const paged = sorted.slice(0, limit).map(toItem);
      // Mirrors the real service: status only when an owner email was sent.
      const ownerLookup =
        filters.owner === undefined
          ? undefined
          : records.some((r) => r.owner === filters.owner)
            ? ("ok" as const)
            : ("unavailable" as const);
      return {
        sessions: paged,
        total,
        limit,
        ...(ownerLookup ? { ownerLookup } : {}),
      };
    },

    // Mirrors SessionService.accountsForSlug: the accounts holding the slug
    // (case-insensitive) — admin single-session routes resolve through it.
    async accountsForSlug(slug: string): Promise<string[]> {
      return records
        .filter((r) => r.slug.toLowerCase() === slug.toLowerCase())
        .map((r) => r.accountId)
        .sort();
    },

    async get(
      slug: string,
      agentScope?: { agentId: string; repos: string[] },
      accountId: string = DEFAULT_ACCOUNT_ID,
    ): Promise<SessionListItem | null> {
      const record = records.find(
        (r) => r.slug === slug && r.accountId === accountId,
      );
      if (!record) return null;
      if (!visible(record, agentScope)) return null;
      return toItem(record);
    },

    async update(
      slug: string,
      patch: SessionUpdatePatch,
      actor: string,
      accountId: string = DEFAULT_ACCOUNT_ID,
    ): Promise<SessionListItem> {
      const record = records.find(
        (r) => r.slug === slug && r.accountId === accountId,
      );
      if (!record) throw new NotFoundError("session not found");
      if ("owner" in patch) record.owner = patch.owner ?? null;
      if ("homeRepo" in patch) record.homeRepo = patch.homeRepo ?? null;
      return toItem(record);
    },

    async acquirePlanningLock(
      slug: string,
      holder: string,
      accountId: string = DEFAULT_ACCOUNT_ID,
    ): Promise<PlanningLock> {
      if (!records.some((r) => r.slug === slug && r.accountId === accountId)) {
        throw new NotFoundError("session not found");
      }
      const held = locks.get(slug);
      if (held && held.holder !== holder) {
        throw new ConflictError(
          `planning lock held by ${held.holder} since ${held.acquiredAt.toISOString()}`,
          {
            holder: held.holder,
            acquiredAt: held.acquiredAt.toISOString(),
            expiresAt: held.expiresAt.toISOString(),
          },
        );
      }
      const lock = {
        holder,
        acquiredAt: new Date("2026-02-01T00:00:00.000Z"),
        expiresAt: new Date("2026-02-01T00:15:00.000Z"),
      };
      locks.set(slug, lock);
      return lock;
    },

    async releasePlanningLock(
      slug: string,
      holder: string,
      accountId: string = DEFAULT_ACCOUNT_ID,
    ): Promise<void> {
      if (!records.some((r) => r.slug === slug && r.accountId === accountId)) {
        throw new NotFoundError("session not found");
      }
      const held = locks.get(slug);
      if (held && held.holder !== holder) {
        throw new ForbiddenError("planning lock is held by someone else");
      }
      locks.delete(slug);
    },
  };
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeRecord(overrides: Partial<FakeSessionRecord>): FakeSessionRecord {
  return {
    slug: "session-1",
    accountId: DEFAULT_ACCOUNT_ID,
    title: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    archivedAt: null,
    archivedBy: null,
    owner: null,
    homeRepo: null,
    documents: [],
    state: "active",
    waitingSince: null,
    lastActivityAt: "2026-01-01T00:00:00.000Z",
    counts: { total: 1, open: 1, closed: 0 },
    agentIds: [],
    repos: [],
    waitingTasks: [],
    archived: false,
    scopeTasks: [],
    ...overrides,
  } as FakeSessionRecord;
}

const FIXTURES: FakeSessionRecord[] = [
  makeRecord({
    slug: "waiting-old",
    state: "waiting",
    waitingSince: "2026-01-01T00:00:00.000Z",
    lastActivityAt: "2026-01-01T00:00:00.000Z",
    agentIds: ["agent-1"],
    repos: ["org/a"],
    waitingTasks: [{ id: "t-1", kind: "hitl", title: "Task one" }],
    scopeTasks: [{ assignee: "agent-1", repo: "org/a" }],
  }),
  makeRecord({
    slug: "waiting-new",
    state: "waiting",
    waitingSince: "2026-01-05T00:00:00.000Z",
    lastActivityAt: "2026-01-05T00:00:00.000Z",
    agentIds: ["agent-2"],
    repos: ["org/b"],
    waitingTasks: [{ id: "t-2", kind: "blocked", title: "Task two" }],
    scopeTasks: [{ assignee: "agent-2", repo: "org/b" }],
  }),
  makeRecord({
    slug: "active-1",
    state: "active",
    lastActivityAt: "2026-01-10T00:00:00.000Z",
    agentIds: ["agent-1"],
    repos: ["org/a"],
    scopeTasks: [{ assignee: "agent-1", repo: "org/a" }],
  }),
  makeRecord({
    slug: "active-2",
    title: "Launch Prep",
    state: "active",
    lastActivityAt: "2026-01-08T00:00:00.000Z",
    agentIds: [],
    repos: ["org/c"],
    scopeTasks: [{ assignee: null, repo: "org/c" }],
  }),
  makeRecord({
    slug: "closed-1",
    state: "closed",
    lastActivityAt: "2025-12-01T00:00:00.000Z",
    agentIds: ["agent-1"],
    repos: ["org/a"],
    scopeTasks: [{ assignee: "agent-1", repo: "org/a" }],
  }),
  makeRecord({
    slug: "empty-1",
    state: "empty",
    lastActivityAt: null,
    agentIds: [],
    repos: [],
    counts: { total: 0, open: 0, closed: 0 },
    scopeTasks: [],
  }),
  makeRecord({
    slug: "archived-1",
    state: "active",
    lastActivityAt: "2025-11-01T00:00:00.000Z",
    archivedAt: new Date("2025-11-02T00:00:00.000Z"),
    archivedBy: "dan",
    archived: true,
    agentIds: ["agent-1"],
    repos: ["org/a"],
    scopeTasks: [{ assignee: "agent-1", repo: "org/a" }],
  }),
  makeRecord({
    slug: "no-scope",
    state: "active",
    lastActivityAt: "2026-01-09T00:00:00.000Z",
    agentIds: ["agent-9"],
    repos: ["org/z"],
    scopeTasks: [{ assignee: "agent-9", repo: "org/z" }],
  }),
];

// ─── Parent-app auth harness (mirrors tasks.openapi.smoke.test.ts) ────────────

function makeParent(
  app: OpenAPIHono<TaskStoreAuthEnv>,
  agentId: string | null,
  repos: string[] | null,
  accountId: string | null = agentId === null ? null : DEFAULT_ACCOUNT_ID,
) {
  const parent = new OpenAPIHono<TaskStoreAuthEnv>();
  parent.use("*", async (c, next) => {
    c.set("agentId", agentId);
    c.set("repos", repos);
    c.set("accountId", accountId);
    c.set("scopeDegraded", false);
    await next();
  });
  parent.onError((err, c) => {
    if (err instanceof ApiError) {
      // Mirrors app.ts: conflict and account-choice errors carry details.
      const details =
        err instanceof ConflictError ||
        err instanceof AccountChoiceRequiredError
          ? err.details
          : undefined;
      return c.json({ ...details, error: err.message }, err.statusCode as 400);
    }
    return c.json({ error: "internal error" }, 500);
  });
  parent.route("/", app);
  return parent;
}

function makeAdminParent(app: OpenAPIHono<TaskStoreAuthEnv>) {
  return makeParent(app, null, null);
}

function makeAgentParent(
  app: OpenAPIHono<TaskStoreAuthEnv>,
  agentId: string,
  repos: string[] = [],
  accountId: string = DEFAULT_ACCOUNT_ID,
) {
  return makeParent(app, agentId, repos, accountId);
}

function makeApp(records: FakeSessionRecord[] = FIXTURES) {
  return createSessionsRoutes(fakeSessionService(records));
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("GET /sessions (smoke)", () => {
  it("returns an OpenAPIHono instance", () => {
    expect(makeApp()).toBeInstanceOf(OpenAPIHono);
  });

  it("admin token, ?state=all returns every session from the double", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=all");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.total).toBe(FIXTURES.length);
    expect(body.sessions.map((s) => s.slug).sort()).toEqual(
      FIXTURES.map((f) => f.slug).sort(),
    );
  });

  it("default (no ?state=) excludes closed and archived sessions", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    const slugs = body.sessions.map((s) => s.slug);
    expect(slugs).not.toContain("closed-1");
    expect(slugs).not.toContain("archived-1");
    expect(slugs).toContain("waiting-old");
    expect(slugs).toContain("active-1");
  });

  it("?state=waiting returns only waiting sessions", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=waiting");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.slug).sort()).toEqual(
      ["waiting-new", "waiting-old"].sort(),
    );
  });

  it("?state=active returns only active sessions", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=active");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    // archived-1 has rollup.state==='active' too but is a separate axis —
    // state=active does not additionally filter by archived (per spec).
    expect(body.sessions.map((s) => s.slug).sort()).toEqual(
      ["active-1", "active-2", "archived-1", "no-scope"].sort(),
    );
  });

  it("?state=closed returns only closed sessions", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=closed");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.slug)).toEqual(["closed-1"]);
  });

  it("?state=empty returns only empty sessions", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=empty");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.slug)).toEqual(["empty-1"]);
  });

  it("?state=archived returns only archived sessions", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=archived");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.slug)).toEqual(["archived-1"]);
  });

  it("?sort=waitingSince orders oldest-waiting-first, non-waiting sessions after", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=all&sort=waitingSince");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    const slugs = body.sessions.map((s) => s.slug);
    // Both waiting sessions come first, oldest waitingSince first.
    expect(slugs.slice(0, 2)).toEqual(["waiting-old", "waiting-new"]);
    // Non-waiting sessions follow, sorted by lastActivityAt desc (nulls last):
    // active-1 (01-10) > no-scope (01-09) > active-2 (01-08) > closed-1
    // (2025-12-01) > archived-1 (2025-11-01) > empty-1 (null, sorts last).
    const rest = slugs.slice(2);
    expect(rest.indexOf("active-1")).toBeLessThan(rest.indexOf("no-scope"));
    expect(rest.indexOf("no-scope")).toBeLessThan(rest.indexOf("active-2"));
    expect(rest.indexOf("active-2")).toBeLessThan(rest.indexOf("closed-1"));
    expect(rest.indexOf("closed-1")).toBeLessThan(rest.indexOf("archived-1"));
    expect(rest[rest.length - 1]).toBe("empty-1");
  });

  it("?sort=createdAt orders sessions by createdAt desc", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=all&sort=createdAt");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    const times = body.sessions.map((s) => new Date(s.createdAt).getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it("?agentId=agent-1 filters to sessions touching that agent", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=all&agentId=agent-1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.slug).sort()).toEqual(
      ["waiting-old", "active-1", "closed-1", "archived-1"].sort(),
    );
  });

  it("?agentId repeated or comma-separated matches any-of, with total/paging over the filtered set", async () => {
    const parent = makeAdminParent(makeApp());
    const one = (await (
      await parent.request("/?state=all&agentId=agent-1")
    ).json()) as SessionListResult;
    const nine = (await (
      await parent.request("/?state=all&agentId=agent-9")
    ).json()) as SessionListResult;
    const expected = [...one.sessions, ...nine.sessions]
      .map((s) => s.slug)
      .sort();
    for (const qs of [
      "agentId=agent-1&agentId=agent-9",
      "agentId=agent-1,agent-9",
    ]) {
      const res = await parent.request(`/?state=all&${qs}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as SessionListResult;
      expect(body.sessions.map((s) => s.slug).sort()).toEqual(expected);
      expect(body.total).toBe(expected.length);
    }
    const paged = (await (
      await parent.request(
        "/?state=all&agentId=agent-1&agentId=agent-9&limit=2",
      )
    ).json()) as SessionListResult;
    expect(paged.sessions).toHaveLength(2);
    expect(paged.total).toBe(expected.length);
  });

  it("a blank ?agentId= still matches nothing (unchanged)", async () => {
    const parent = makeAdminParent(makeApp());
    const body = (await (
      await parent.request("/?state=all&agentId=")
    ).json()) as SessionListResult;
    expect(body.sessions).toEqual([]);
    expect(body.total).toBe(0);
  });

  it("admin ?repos= restricts to sessions wholly inside the set (ACM-7.6)", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=all&repos=org%2Fa,org%2Fb");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.length).toBeGreaterThan(0);
    for (const s of body.sessions) {
      expect(s.repos.length).toBeGreaterThan(0);
      for (const r of s.repos) expect(["org/a", "org/b"]).toContain(r);
    }
    expect(body.total).toBe(body.sessions.length);
  });

  it("admin empty ?repos= returns no sessions; absent keeps all (ACM-7.6)", async () => {
    const parent = makeAdminParent(makeApp());
    const empty = (await (
      await parent.request("/?state=all&repos=")
    ).json()) as SessionListResult;
    expect(empty.sessions).toEqual([]);
    expect(empty.total).toBe(0);
    const absent = (await (
      await parent.request("/?state=all")
    ).json()) as SessionListResult;
    expect(absent.total).toBe(FIXTURES.length);
  });

  it("agent token ignores ?repos= and cannot widen its scope (ACM-7.6)", async () => {
    const withParam = makeAgentParent(makeApp(), "agent-1", ["org/b"]);
    const without = makeAgentParent(makeApp(), "agent-1", ["org/b"]);
    const a = (await (
      await withParam.request(
        "/?state=all&repos=org%2Fa,org%2Fb,org%2Fc,org%2Fz",
      )
    ).json()) as SessionListResult;
    const b = (await (
      await without.request("/?state=all")
    ).json()) as SessionListResult;
    expect(a.sessions.map((s) => s.slug)).toEqual(
      b.sessions.map((s) => s.slug),
    );
  });

  it("?repo=org/b filters to sessions touching that repo", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=all&repo=org%2Fb");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.slug)).toEqual(["waiting-new"]);
  });

  it("?org=org filters to sessions touching a repo in that org", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=all&org=org");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    // Every fixture with a non-empty `repos` list lives under the "org" org
    // (e.g. "org/a", "org/b") — empty-1 has no repos so it's excluded.
    expect(body.sessions.map((s) => s.slug).sort()).toEqual(
      FIXTURES.filter((f) => f.repos.length > 0)
        .map((f) => f.slug)
        .sort(),
    );
  });

  it("?q=launch substring-matches title (case-insensitive)", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?q=launch");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.slug)).toEqual(["active-2"]);
  });

  it("?q= substring-matches slug", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=all&q=archived");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.slug)).toEqual(["archived-1"]);
  });

  it("agent-scoped token only sees sessions with a qualifying task", async () => {
    const parent = makeAgentParent(makeApp(), "agent-1", ["org/a"]);
    const res = await parent.request("/?state=all");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    // agent-1 is assignee on waiting-old/active-1/closed-1/archived-1 (all repo org/a).
    // waiting-new (agent-2/org/b), active-2 (repo org/c, no assignee match),
    // no-scope (agent-9/org/z), and empty-1 (zero tasks) must all be excluded.
    expect(body.sessions.map((s) => s.slug).sort()).toEqual(
      ["waiting-old", "active-1", "closed-1", "archived-1"].sort(),
    );
  });

  it("a session with zero qualifying tasks is absent from the scoped list", async () => {
    const parent = makeAgentParent(makeApp(), "agent-1", ["org/a"]);
    const res = await parent.request("/?state=all");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.slug)).not.toContain("empty-1");
  });

  it("agent token with an empty repo scope still sees sessions it is assigned to", async () => {
    // repos: [] is "scoped-but-unknown" (auth.ts fail-safe restrictive) — it must
    // degrade to assignee-only visibility, never to unrestricted admin visibility.
    const parent = makeAgentParent(makeApp(), "agent-2", []);
    const res = await parent.request("/?state=all");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.slug)).toEqual(["waiting-new"]);
    expect(body.total).toBe(1);
  });

  it("agent token with an empty repo scope and no assigned task sees zero sessions", async () => {
    const parent = makeAgentParent(makeApp(), "agent-unknown", []);
    const res = await parent.request("/?state=all");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions).toEqual([]);
    expect(body.total).toBe(0);
  });

  it("GET /sessions returns 401-shaped auth is enforced upstream — smoke here covers 200 shape: { sessions, total, limit }", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(Array.isArray(body.sessions)).toBe(true);
    expect(typeof body.total).toBe("number");
    expect(typeof body.limit).toBe("number");
    expect(body).not.toHaveProperty("offset");
  });
});

describe("GET /sessions/:slug (smoke)", () => {
  it("returns 200 with the flattened session+rollup shape for a visible session", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/waiting-old");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListItem;
    expect(body.slug).toBe("waiting-old");
    expect(body.state).toBe("waiting");
    expect(body.waitingSince).toBe("2026-01-01T00:00:00.000Z");
    expect(body.agentIds).toEqual(["agent-1"]);
    expect(body.repos).toEqual(["org/a"]);
    expect(body.waitingTasks).toEqual([
      { id: "t-1", kind: "hitl", title: "Task one" },
    ]);
    expect(body.archived).toBe(false);
    // Flattened — no nested "rollup" key.
    expect((body as unknown as { rollup?: unknown }).rollup).toBeUndefined();
  });

  it("returns 404 for a nonexistent slug", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/does-not-exist");
    expect(res.status).toBe(404);
  });

  it("returns 404 for an agent-scoped token with no qualifying task in that session", async () => {
    const parent = makeAgentParent(makeApp(), "agent-1", ["org/a"]);
    const res = await parent.request("/waiting-new");
    expect(res.status).toBe(404);
  });

  it("returns 200 for an agent-scoped token with a qualifying task in that session", async () => {
    const parent = makeAgentParent(makeApp(), "agent-1", ["org/a"]);
    const res = await parent.request("/active-1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListItem;
    expect(body.slug).toBe("active-1");
  });

  it("returns 200 for an agent token with an empty repo scope assigned to a task in that session", async () => {
    const parent = makeAgentParent(makeApp(), "agent-2", []);
    const res = await parent.request("/waiting-new");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListItem;
    expect(body.slug).toBe("waiting-new");
  });

  it("returns 404 for an agent token with an empty repo scope and no assigned task", async () => {
    // Would be 200 (unrestricted) if an empty repo scope skipped agentScope.
    const parent = makeAgentParent(makeApp(), "agent-unknown", []);
    const res = await parent.request("/active-1");
    expect(res.status).toBe(404);
  });
});

describe("PATCH /sessions/:slug (smoke)", () => {
  it.each([
    ["title string", { title: "x" }],
    ["title null", { title: null }],
    ["archived true", { archived: true }],
    ["archived false", { archived: false }],
  ])(
    "admin token, %s returns 400 (no longer supported) and writes nothing",
    async (_name, payload) => {
      const records = [makeRecord({ slug: "p-1", title: "keep" })];
      const parent = makeAdminParent(makeApp(records));
      const res = await parent.request("/p-1", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/no longer supported/);
      expect(records[0]?.title).toBe("keep");
      expect(records[0]?.archived).toBe(false);
    },
  );

  it("title/archived are rejected even alongside valid owner/homeRepo", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/active-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ owner: "a@example.com", archived: true }),
    });
    expect(res.status).toBe(400);
  });

  // The full agent write-scope matrix (real DB) lives in
  // sessions.write-scope.integration.test.ts; these cover the route wiring.
  it("agent-scoped token with the session's repo in scope can patch homeRepo", async () => {
    const parent = makeAgentParent(makeApp(), "agent-1", ["org/a"]);
    const res = await parent.request("/active-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ homeRepo: "org/a" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListItem;
    expect(body.homeRepo).toBe("org/a");
  });

  it("agent-scoped token receives 404 for a nonexistent slug", async () => {
    const parent = makeAgentParent(makeApp(), "agent-1", ["org/a"]);
    const res = await parent.request("/does-not-exist", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ homeRepo: "org/a" }),
    });
    expect(res.status).toBe(404);
  });

  it("admin token, nonexistent slug returns 404", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/does-not-exist", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ homeRepo: "org/a" }),
    });
    expect(res.status).toBe(404);
  });
});

// ─── SSP-6.7: account scoping ─────────────────────────────────────────────────

/** Same slug in two accounts, plus a default-account session. */
function accountFixtures(): FakeSessionRecord[] {
  return [
    makeRecord({
      slug: "shared",
      accountId: "acct-a",
      title: "A",
      scopeTasks: [{ assignee: "agent-a", repo: "org/a" }],
    }),
    makeRecord({
      slug: "shared",
      accountId: "acct-b",
      title: "B",
      scopeTasks: [{ assignee: "agent-b", repo: "org/b" }],
    }),
    makeRecord({ slug: "legacy", title: "default" }),
  ];
}

describe("/sessions account scoping (smoke, SSP-6.7)", () => {
  it("(AC4) admin token without ?accountId lists sessions for all accounts, each labeled by accountId", async () => {
    const parent = makeAdminParent(makeApp(accountFixtures()));
    const res = await parent.request("/?state=all");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.total).toBe(3);
    expect(body.sessions.map((s) => `${s.accountId}/${s.slug}`).sort()).toEqual(
      ["acct-a/shared", "acct-b/shared", "default/legacy"],
    );
  });

  it("admin token with ?accountId narrows the list to that account", async () => {
    const parent = makeAdminParent(makeApp(accountFixtures()));
    const res = await parent.request("/?state=all&accountId=acct-b");
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.title)).toEqual(["B"]);
  });

  it("agent token is pinned to its own account; ?accountId is ignored", async () => {
    const parent = makeAgentParent(
      makeApp(accountFixtures()),
      "agent-b",
      ["org/a", "org/b"],
      "acct-b",
    );
    const res = await parent.request("/?state=all&accountId=acct-a");
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((s) => s.accountId)).toEqual(["acct-b"]);
  });

  it("GET /:slug with admin ?accountId returns that account's row", async () => {
    const parent = makeAdminParent(makeApp(accountFixtures()));
    const res = await parent.request("/shared?accountId=acct-a");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListItem;
    expect(body.accountId).toBe("acct-a");
    expect(body.title).toBe("A");
  });

  it("GET /:slug with admin token and no ?accountId resolves the one account holding the slug; several is a 422", async () => {
    const parent = makeAdminParent(makeApp(accountFixtures()));
    expect((await parent.request("/legacy")).status).toBe(200);
    expect((await parent.request("/missing")).status).toBe(404);
    const shared = await parent.request("/shared");
    expect(shared.status).toBe(422);
    expect(
      ((await shared.json()) as { accountIds: string[] }).accountIds,
    ).toEqual(["acct-a", "acct-b"]);
  });

  it("GET /:slug with admin token, no ?accountId and no slug lookup is a 422 naming accountId (never the default account)", async () => {
    const { accountsForSlug: _omit, ...service } = fakeSessionService(
      accountFixtures(),
    );
    const parent = makeAdminParent(createSessionsRoutes(service));
    const res = await parent.request("/legacy");
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; reason: string };
    expect(body.error).toContain("accountId");
    expect(body.reason).toBe("account_required");
    expect((await parent.request("/legacy?accountId=default")).status).toBe(
      200,
    );
  });

  it("GET /:slug for an agent token resolves within its own account only", async () => {
    const parent = makeAgentParent(
      makeApp(accountFixtures()),
      "agent-a",
      ["org/a"],
      "acct-b",
    );
    // agent-a's qualifying task lives in acct-a; pinned to acct-b it sees nothing.
    const res = await parent.request("/shared?accountId=acct-a");
    expect(res.status).toBe(404);
  });

  it("PATCH /:slug with admin ?accountId only updates that account's session", async () => {
    const records = accountFixtures();
    const parent = makeAdminParent(makeApp(records));
    const res = await parent.request("/shared?accountId=acct-b", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ homeRepo: "org/b-home" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListItem;
    expect(body.accountId).toBe("acct-b");
    expect(body.homeRepo).toBe("org/b-home");

    const a = records.find(
      (r) => r.slug === "shared" && r.accountId === "acct-a",
    );
    expect(a?.homeRepo).not.toBe("org/b-home");
  });

  it("PATCH /:slug with admin token and no ?accountId on a slug in several accounts is a 422 and writes nothing", async () => {
    const records = accountFixtures();
    const parent = makeAdminParent(makeApp(records));
    const res = await parent.request("/shared", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ homeRepo: "org/x" }),
    });
    expect(res.status).toBe(422);
    expect(
      records.filter((r) => r.slug === "shared").map((r) => r.homeRepo),
    ).not.toContain("org/x");
  });
});

// ─── Unknown query parameters (PLU-1.1) ───────────────────────────────────────

describe("GET /sessions unknown query parameters (PLU-1.1)", () => {
  it("returns 400 naming an unrecognised parameter", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?bogus=1");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("bogus");
  });

  it("names every unrecognised parameter, even alongside valid ones", async () => {
    const parent = makeAdminParent(makeApp());
    const res = await parent.request("/?state=all&agent=a&tsak=b");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("agent");
    expect(body.error).toContain("tsak");
  });

  it("accepts every parameter documented in the OpenAPI schema", async () => {
    const spec = buildTaskStoreSpec() as {
      paths: Record<string, { get?: { parameters?: SpecParam[] } }>;
    };
    const params = spec.paths["/sessions"]?.get?.parameters ?? [];
    expect(params.length).toBeGreaterThan(0);
    for (const p of params) {
      const parent = makeAdminParent(makeApp());
      const res = await parent.request(
        `/?${encodeURIComponent(p.name)}=${encodeURIComponent(sampleValue(p))}`,
      );
      expect(`${p.name}:${res.status}`).toBe(`${p.name}:200`);
    }
  });
});

// ─── PLU-2.3: owner, home repo ───────────────────────────────

describe("session owner / homeRepo / repos (smoke, PLU-2.3)", () => {
  const records = () => [
    makeRecord({ slug: "mine", owner: "a@example.com", homeRepo: "org/home" }),
    makeRecord({ slug: "theirs", owner: "b@example.com" }),
    makeRecord({ slug: "unowned" }),
  ];

  it("GET /?owner= returns only that owner's sessions", async () => {
    const parent = makeAdminParent(makeApp(records()));
    const res = await parent.request("/?owner=a@example.com&state=all");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((x) => x.slug)).toEqual(["mine"]);
    expect(body.sessions[0].owner).toBe("a@example.com");
    expect(body.sessions[0].homeRepo).toBe("org/home");
    expect(body.sessions[0].documents).toEqual([]);
  });

  it("GET /?owner= reports ownerLookup ok for a resolvable owner", async () => {
    const parent = makeAdminParent(makeApp(records()));
    const res = await parent.request("/?owner=a@example.com&state=all");
    const body = (await res.json()) as SessionListResult;
    expect(body.ownerLookup).toBe("ok");
  });

  it("GET /?owner= reports ownerLookup unavailable for an unresolvable owner", async () => {
    const parent = makeAdminParent(makeApp(records()));
    const res = await parent.request("/?owner=ghost@example.com&state=all");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions).toEqual([]);
    expect(body.ownerLookup).toBe("unavailable");
  });

  it("GET / without owner omits ownerLookup and keeps existing fields", async () => {
    const parent = makeAdminParent(makeApp(records()));
    const res = await parent.request("/?state=all");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("ownerLookup");
    expect(Object.keys(body).sort()).toEqual([
      "limit",
      "nextCursor",
      "sessions",
      "total",
    ]);
  });

  it("GET /?ownerId= returns only that principal's sessions (ACM-3.3)", async () => {
    const parent = makeAdminParent(
      makeApp([
        makeRecord({ slug: "mine", ownerId: "mem_1" }),
        makeRecord({ slug: "theirs", ownerId: "mem_2" }),
        makeRecord({ slug: "unowned" }),
      ]),
    );
    const res = await parent.request("/?ownerId=mem_1&state=all");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(body.sessions.map((x) => x.slug)).toEqual(["mine"]);
  });

  it("PATCH accepts owner and homeRepo, and ignores a stale repos key", async () => {
    const parent = makeAdminParent(makeApp(records()));
    const res = await parent.request("/unowned", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        owner: "a@example.com",
        homeRepo: "org/home",
        repos: ["org/a", "org/b"],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListItem;
    expect(body.owner).toBe("a@example.com");
    expect(body.homeRepo).toBe("org/home");
    expect(body.repos).toEqual([]);
  });

  it("PATCH owner: null clears the owner", async () => {
    const parent = makeAdminParent(makeApp(records()));
    const res = await parent.request("/mine", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ owner: null }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as SessionListItem).owner).toBeNull();
  });

  it("PATCH rejects a non-string owner, non-string homeRepo", async () => {
    const parent = makeAdminParent(makeApp(records()));
    for (const body of [{ owner: 5 }, { homeRepo: false }]) {
      const res = await parent.request("/mine", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
    }
  });

  it("agent tokens get 404 on PATCH of a session outside their scope", async () => {
    const parent = makeAgentParent(makeApp(records()), "agent-9", ["org/zzz"]);
    const res = await parent.request("/mine", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ owner: "a@example.com" }),
    });
    expect(res.status).toBe(404);
  });
});

describe("planning lock routes (smoke)", () => {
  const post = (parent: ReturnType<typeof makeParent>, body?: unknown) =>
    parent.request("/active-1/lock", {
      method: "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const del = (parent: ReturnType<typeof makeParent>, body?: unknown) =>
    parent.request("/active-1/lock", {
      method: "DELETE",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it("acquire returns the lock; a second holder gets 409 naming holder and time", async () => {
    const parent = makeAdminParent(makeApp());
    const first = await post(parent, { holder: "pass-a" });
    expect(first.status).toBe(200);
    expect(((await first.json()) as PlanningLock).holder).toBe("pass-a");

    const second = await post(parent, { holder: "pass-b" });
    expect(second.status).toBe(409);
    const body = (await second.json()) as Record<string, string>;
    expect(body.holder).toBe("pass-a");
    expect(body.acquiredAt).toBe("2026-02-01T00:00:00.000Z");
    expect(body.error).toContain("pass-a");
  });

  it("release by the holder clears it; by someone else is 403", async () => {
    const parent = makeAdminParent(makeApp());
    await post(parent, { holder: "pass-a" });
    expect((await del(parent, { holder: "pass-b" })).status).toBe(403);
    const ok = await del(parent, { holder: "pass-a" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ released: true });
    expect((await post(parent, { holder: "pass-b" })).status).toBe(200);
  });

  it("holder defaults to the agent id, and unknown sessions 404", async () => {
    const parent = makeAgentParent(makeApp(), "agent-1", ["org/a"]);
    const res = await post(parent);
    expect(res.status).toBe(200);
    expect(((await res.json()) as PlanningLock).holder).toBe("agent-1");
    const missing = await parent.request("/nope/lock", { method: "POST" });
    expect(missing.status).toBe(404);
  });

  it("an agent token with the session out of scope gets 404", async () => {
    const parent = makeAgentParent(makeApp(), "agent-1", ["org/a"]);
    const res = await parent.request("/no-scope/lock", { method: "POST" });
    expect(res.status).toBe(404);
  });

  it("rejects a non-string holder", async () => {
    const parent = makeAdminParent(makeApp());
    expect((await post(parent, { holder: 5 })).status).toBe(400);
  });
});

describe("GET /preflight/scope (smoke)", () => {
  const get = (parent: ReturnType<typeof makeParent>, qs: string) =>
    parent.request(`/preflight/scope?${qs}`);

  it("returns the uncovered repos for a token lacking one", async () => {
    const parent = makeAgentParent(makeApp(), "agent-1", ["org/a"]);
    const res = await get(parent, "repo=org/a&repo=org/b");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      covered: ["org/a"],
      uncovered: ["org/b"],
    });
  });

  it("returns an empty uncovered list when all are covered", async () => {
    const parent = makeAgentParent(makeApp(), "agent-1", ["org/a", "org/b"]);
    const res = await get(parent, "repo=org/a&repo=org/b");
    expect(await res.json()).toEqual({
      covered: ["org/a", "org/b"],
      uncovered: [],
    });
  });

  it("admin tokens cover everything; an empty-scope agent covers nothing", async () => {
    const admin = await get(makeAdminParent(makeApp()), "repo=org/x");
    expect(await admin.json()).toEqual({ covered: ["org/x"], uncovered: [] });
    const none = await get(
      makeAgentParent(makeApp(), "agent-1", []),
      "repo=org/x",
    );
    expect(await none.json()).toEqual({ covered: [], uncovered: ["org/x"] });
  });

  it("400s without repo and on unknown params", async () => {
    const parent = makeAdminParent(makeApp());
    expect((await get(parent, "")).status).toBe(400);
    expect((await get(parent, "repo=org/a&bogus=1")).status).toBe(400);
  });
});

// ─── POST /sessions/:slug/plan slug validation (STI-1.2) ─────────────────────

describe("POST /sessions/:slug/plan new-slug validation (smoke)", () => {
  function planApp(existingSlug: string | null) {
    const tx = {
      session: {
        findFirst: async () =>
          existingSlug === null ? null : { slug: existingSlug },
        createMany: async () => ({ count: 1 }),
        updateMany: async () => ({ count: 1 }),
      },
    };
    const prisma = {
      $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
    };
    // biome-ignore lint/suspicious/noExplicitAny: minimal prisma double
    const planner = new SessionPlanService(prisma as any, {} as any, {} as any);
    const app = createSessionsRoutes(fakeSessionService([]), planner, {
      accountLookup: createStandaloneAccountLookup("default"),
    });
    const parent = makeAdminParent(app);
    parent.onError((err, c) => {
      if (err instanceof ApiError) {
        return c.json({ error: err.message }, err.statusCode as 400);
      }
      return c.json({ error: String(err) }, 500);
    });
    return parent;
  }

  const body = JSON.stringify({
    plan: { repo: "org/home", path: "p.md" },
    tasks: [],
    specs: [],
  });
  const post = (app: ReturnType<typeof planApp>, slug: string) =>
    app.request(`/${slug}/plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });

  it.each(["Upper", "1lead", "a".repeat(65)])(
    "400 with a rename-me message for new slug %p",
    async (slug) => {
      const res = await post(planApp(null), slug);
      expect(res.status).toBe(400);
      const json = (await res.json()) as { error: string };
      expect(json.error).toContain("please choose a different name");
    },
  );

  it("409 naming the existing slug for a case-variant", async () => {
    const res = await post(planApp("legacy"), "Legacy");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain(
      "'legacy'",
    );
  });

  it("an existing legacy slug (exact match) is grandfathered", async () => {
    const res = await post(planApp("Legacy"), "Legacy");
    expect(res.status).not.toBe(400);
    expect(res.status).not.toBe(409);
  });
});

describe("POST /sessions/:slug/plan request/response shapes (smoke)", () => {
  function recordingApp() {
    const inputs: unknown[] = [];
    const planner = {
      async plan(input: unknown) {
        inputs.push(input);
        return { planDocumentId: "doc1", inserted: 0 };
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: minimal planner double
    const app = createSessionsRoutes(fakeSessionService([]), planner as any, {
      accountLookup: createStandaloneAccountLookup("default"),
    });
    const parent = makeAdminParent(app);
    parent.onError((err, c) => {
      if (err instanceof ApiError) {
        return c.json({ error: err.message }, err.statusCode as 400);
      }
      return c.json({ error: String(err) }, 500);
    });
    return { app: parent, inputs };
  }
  const post = (app: ReturnType<typeof recordingApp>["app"], body: object) =>
    app.request("/s/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        plan: { repo: "org/home", path: "planning/s/PLAN.md" },
        tasks: [],
        ...body,
      }),
    });

  it("without holder/closes: releaseLock false, closes null", async () => {
    const { app, inputs } = recordingApp();
    const res = await post(app, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ planDocumentId: "doc1", inserted: 0 });
    expect(inputs[0]).toMatchObject({
      holder: "admin",
      releaseLock: false,
      closes: null,
    });
  });

  it("an explicit holder asks for the lock release; closes is forwarded", async () => {
    const { app, inputs } = recordingApp();
    const res = await post(app, {
      holder: "pass-1",
      closes: { taskId: "INI-1" },
    });
    expect(res.status).toBe(200);
    expect(inputs[0]).toMatchObject({
      holder: "pass-1",
      releaseLock: true,
      closes: { taskId: "INI-1" },
    });
  });

  it("forwards the plan's pluginVersion/model/ranBy stamp to the planner", async () => {
    const { app, inputs } = recordingApp();
    const stamp = {
      pluginVersion: "1.2.3",
      model: "m",
      ranBy: "agent_with_person",
    };
    const res = await app.request("/s/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        plan: { repo: "org/home", path: "planning/s/PLAN.md", ...stamp },
        tasks: [],
      }),
    });
    expect(res.status).toBe(200);
    expect((inputs[0] as { plan: object }).plan).toMatchObject(stamp);
  });

  it("an unknown plan ranBy is 400", async () => {
    const { app, inputs } = recordingApp();
    const res = await post(app, {
      plan: { repo: "org/home", path: "planning/s/PLAN.md", ranBy: "robot" },
    });
    expect(res.status).toBe(400);
    expect(inputs).toHaveLength(0);
  });

  it("a malformed closes is 400", async () => {
    const { app, inputs } = recordingApp();
    const res = await post(app, { closes: { taskId: 3 } });
    expect(res.status).toBe(400);
    expect(inputs).toHaveLength(0);
  });
});

describe("session documents derived fields (smoke)", () => {
  const documents = [
    { id: "d1", kind: "spec", number: 1, prState: "merged", planned: true },
    { id: "d2", kind: "plan", number: 1, prState: null, planned: null },
  ] as unknown as SessionListItem["documents"];
  const records = () => [makeRecord({ slug: "with-docs", documents })];

  it("GET / embeds documents with prState and planned", async () => {
    const parent = makeAdminParent(makeApp(records()));
    const res = await parent.request("/?state=all");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListResult;
    expect(
      body.sessions[0].documents.map((d) => [d.id, d.prState, d.planned]),
    ).toEqual([
      ["d1", "merged", true],
      ["d2", null, null],
    ]);
  });

  it("GET /:slug embeds documents with prState and planned", async () => {
    const parent = makeAdminParent(makeApp(records()));
    const res = await parent.request("/with-docs");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionListItem;
    expect(body.documents.map((d) => [d.id, d.prState, d.planned])).toEqual([
      ["d1", "merged", true],
      ["d2", null, null],
    ]);
  });
});

describe("POST /sessions/:slug/plan one-spec default link (smoke)", () => {
  function linkApp(specCount: number) {
    const bulked: Record<string, unknown>[][] = [];
    const tx = {
      session: {
        findFirst: async () => ({ slug: "s" }),
        createMany: async () => ({ count: 1 }),
        updateMany: async () => ({ count: 1 }),
      },
      planDocument: {
        findUnique: async ({
          where,
        }: {
          where: { accountId_session_kind_number: { number: number } };
        }) => ({ id: `spec-${where.accountId_session_kind_number.number}` }),
      },
    };
    const prisma = {
      $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
    };
    const taskService = {
      async bulk(_principal: unknown, rows: Record<string, unknown>[]) {
        bulked.push(rows);
        return { inserted: rows.length };
      },
    };
    const docs = { register: async () => ({ id: "plan-doc" }) };
    const planner = new SessionPlanService(
      // biome-ignore lint/suspicious/noExplicitAny: minimal doubles
      prisma as any,
      // biome-ignore lint/suspicious/noExplicitAny: minimal doubles
      taskService as any,
      // biome-ignore lint/suspicious/noExplicitAny: minimal doubles
      docs as any,
    );
    const app = createSessionsRoutes(fakeSessionService([]), planner, {
      accountLookup: createStandaloneAccountLookup("default"),
    });
    const specs = Array.from({ length: specCount }, (_, i) => i + 1);
    const post = (tasks: unknown[]) =>
      makeAdminParent(app).request("/s/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          plan: { repo: "org/home", path: "p.md" },
          tasks,
          specs,
        }),
      });
    return { bulked, post };
  }

  const t = (id: string, extra = {}) => ({
    id,
    title: id,
    status: "pending",
    repo: "org/a",
    ...extra,
  });

  it("links unnamed tasks to the only listed spec", async () => {
    const { bulked, post } = linkApp(1);
    const res = await post([t("A-1"), t("A-2", { specDocumentId: "x" })]);
    expect(res.status).toBe(200);
    expect(bulked[0].map((r) => r.specDocumentId)).toEqual(["spec-1", "x"]);
  });

  it("leaves unnamed tasks unlinked with several specs", async () => {
    const { bulked, post } = linkApp(2);
    const res = await post([
      t("A-1", { specNumber: 1 }),
      t("A-2", { specNumber: 2 }),
      t("A-3"),
    ]);
    expect(res.status).toBe(200);
    expect(bulked[0].map((r) => r.specDocumentId)).toEqual([
      "spec-1",
      "spec-2",
      undefined,
    ]);
  });
});

describe("principal builder (admin ?accountId= narrowing)", () => {
  it("GET /sessions narrows the list to the admin's ?accountId=", async () => {
    const app = makeAdminParent(makeApp());
    const all = (await (await app.request("/?state=all")).json()) as {
      sessions: { slug: string; accountId?: string }[];
    };
    const narrowed = (await (
      await app.request("/?state=all&accountId=no-such-account")
    ).json()) as { sessions: unknown[] };
    expect(all.sessions.length).toBeGreaterThan(0);
    expect(narrowed.sessions).toEqual([]);
  });

  it("POST /sessions/:slug/plan gives the planner a narrowed principal", async () => {
    const principals: Principal[] = [];
    const planner = {
      async plan(_input: unknown, principal: Principal) {
        principals.push(principal);
        return { planDocumentId: "doc1", inserted: 0 };
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: minimal planner double
    const app = createSessionsRoutes(fakeSessionService([]), planner as any, {
      accountLookup: createStandaloneAccountLookup("default"),
    });
    const res = await makeAdminParent(app).request(
      "/s/plan?accountId=default",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          plan: { repo: "org/home", path: "planning/s/PLAN.md" },
          tasks: [],
        }),
      },
    );
    expect(res.status).toBe(200);
    expect(principals[0].agentId).toBeNull();
    expect(principals[0].accountId).toBe("default");
  });
});
