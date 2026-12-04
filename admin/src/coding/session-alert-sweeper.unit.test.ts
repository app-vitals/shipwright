/**
 * admin/src/coding/session-alert-sweeper.unit.test.ts
 * Unit tests for SessionAlertSweeper orchestration (SESH-7.4).
 *
 * Everything the sweeper touches is injected: an in-memory Prisma double, a
 * recording pushService double, plain membership/agent doubles, a plain
 * async fetchSessions function, and a FixedClock. No mock.module(), no
 * global.fetch override, no real Prisma — per the repo's hard test-isolation
 * rule (CLAUDE.md).
 */

import { describe, expect, it } from "bun:test";
import type { CallerScopeResolver } from "@app-vitals/agent-admin/caller-scope";
import { FixedClock } from "@app-vitals/agent-admin/clock";
import type {
  PushDetailLevel,
  SessionNotificationKind,
} from "@app-vitals/agent-admin/push-content";
import {
  autoFollowBoundary,
  localDateKey,
  localHour,
  resolveWaitingAlertKind,
  type SessionAlertPrismaLike,
  type SessionAlertStateRow,
  SessionAlertSweeper,
  type SessionForAlert,
  startedWaitingBefore,
  type UserSessionKey,
} from "./session-alert-sweeper.ts";
import type {
  SessionFollowRow,
  UserPrefsRow,
} from "./session-follow-service.ts";

const TZ = "America/Los_Angeles";

// ─── Doubles ────────────────────────────────────────────────────────────────

interface SeedRows {
  follows?: Array<
    Partial<SessionFollowRow> & { userEmail: string; sessionSlug: string }
  >;
  alertStates?: Array<{
    userEmail: string;
    accountId?: string | null;
    sessionSlug: string;
    lastAlertedAt: Date | null;
  }>;
  /**
   * Prefs rows are member-keyed. `userEmail` is test-only shorthand for the
   * member's email: it becomes `memberId: mem_<email>` plus an AccountMember
   * the fake principal lookup resolves — unless `memberId` is given
   * explicitly (null = legacy row without one) or `unresolvable` is set
   * (memberId points at no member).
   */
  prefs?: Array<
    Partial<UserPrefsRow> & {
      userEmail: string;
      unresolvable?: boolean;
    }
  >;
}

interface FakeStore {
  members: Array<{ id: string; email: string }>;
  /** Number of AccountMember batch reads (one per sweep is the contract). */
  memberLookups: string[][];
  follows: SessionFollowRow[];
  alertStates: SessionAlertStateRow[];
  prefs: UserPrefsRow[];
}

const EPOCH = new Date("2020-01-01T00:00:00.000Z");

/** accountId filter semantics: undefined = any, otherwise exact (null = legacy). */
function accountMatches(
  row: { accountId?: string | null },
  accountId: string | null | undefined,
): boolean {
  return accountId === undefined || (row.accountId ?? null) === accountId;
}

function inAccounts(
  row: { accountId?: string | null },
  where: { OR?: Array<{ accountId: string | null }> },
): boolean {
  return !where.OR || where.OR.some((c) => accountMatches(row, c.accountId));
}

function matchesKey(
  row: { userEmail: string; sessionSlug: string; accountId?: string | null },
  where: UserSessionKey,
): boolean {
  if ("userEmail_accountId_sessionSlug" in where) {
    const k = where.userEmail_accountId_sessionSlug;
    return (
      row.userEmail === k.userEmail &&
      row.sessionSlug === k.sessionSlug &&
      row.accountId === k.accountId
    );
  }
  const k = where.userEmail_sessionSlug;
  return row.userEmail === k.userEmail && row.sessionSlug === k.sessionSlug;
}

function fakePrisma(seed: SeedRows = {}): {
  prisma: SessionAlertPrismaLike;
  store: FakeStore;
} {
  let nextId = 1;
  const members: FakeStore["members"] = [];
  const store: FakeStore = {
    members,
    memberLookups: [],
    follows: (seed.follows ?? []).map((f) => ({
      id: `flw_${nextId++}`,
      muted: false,
      createdAt: EPOCH,
      updatedAt: EPOCH,
      ...f,
    })),
    alertStates: (seed.alertStates ?? []).map((s) => ({
      id: `als_${nextId++}`,
      createdAt: EPOCH,
      updatedAt: EPOCH,
      ...s,
    })),
    prefs: (seed.prefs ?? []).map(
      ({ userEmail, unresolvable, ...p }): UserPrefsRow => {
        const memberId =
          p.memberId === undefined ? `mem_${userEmail}` : p.memberId;
        if (memberId && !unresolvable) {
          members.push({ id: memberId, email: userEmail });
        }
        return {
          memberId,
          autoFollowSessions: true,
          reminderHourLocal: 9,
          autoFollowSince: null,
          createdAt: EPOCH,
          updatedAt: EPOCH,
          ...p,
        };
      },
    ),
  };

  const prisma: SessionAlertPrismaLike = {
    sessionFollow: {
      findMany: async ({ where }) =>
        store.follows.filter(
          (f) => f.sessionSlug === where.sessionSlug && inAccounts(f, where),
        ),
      upsert: async ({ where, create }) => {
        const existing = store.follows.find((f) => matchesKey(f, where));
        if (existing) return existing;
        const row: SessionFollowRow = {
          id: `flw_${nextId++}`,
          userEmail: create.userEmail,
          accountId: create.accountId ?? null,
          sessionSlug: create.sessionSlug,
          muted: false,
          createdAt: EPOCH,
          updatedAt: EPOCH,
        };
        store.follows.push(row);
        return row;
      },
      deleteMany: async ({ where }) => {
        const before = store.follows.length;
        store.follows = store.follows.filter(
          (f) =>
            !(
              f.userEmail === where.userEmail &&
              f.sessionSlug === where.sessionSlug &&
              accountMatches(f, where.accountId)
            ),
        );
        return { count: before - store.follows.length };
      },
    },
    sessionAlertState: {
      findMany: async ({ where }) =>
        store.alertStates.filter(
          (s) => s.sessionSlug === where.sessionSlug && inAccounts(s, where),
        ),
      upsert: async ({ where, create, update }) => {
        const existing = store.alertStates.find((s) => matchesKey(s, where));
        if (existing) {
          existing.lastAlertedAt = update.lastAlertedAt;
          return existing;
        }
        const row: SessionAlertStateRow = {
          id: `als_${nextId++}`,
          userEmail: create.userEmail,
          accountId: create.accountId ?? null,
          sessionSlug: create.sessionSlug,
          lastAlertedAt: create.lastAlertedAt,
          createdAt: EPOCH,
          updatedAt: EPOCH,
        };
        store.alertStates.push(row);
        return row;
      },
      deleteMany: async ({ where }) => {
        const before = store.alertStates.length;
        store.alertStates = store.alertStates.filter(
          (s) =>
            !(
              s.userEmail === where.userEmail &&
              s.sessionSlug === where.sessionSlug &&
              accountMatches(s, where.accountId)
            ),
        );
        return { count: before - store.alertStates.length };
      },
    },
    userPrefs: {
      findMany: async () => store.prefs,
    },
    // Backs the default PrincipalLookupService.resolveMany the sweeper builds
    // from this client — one findMany per batch.
    accountMember: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        store.memberLookups.push(where.id.in);
        return store.members.filter((m) => where.id.in.includes(m.id));
      },
    },
    agent: { findMany: async () => [] },
  } as SessionAlertPrismaLike;

  return { prisma, store };
}

interface SentPush {
  slug: string;
  emails: string[];
  kind: SessionNotificationKind;
  level: PushDetailLevel;
  title?: string | null;
}

function fakePushService() {
  const sent: SentPush[] = [];
  return {
    sent,
    pushService: {
      notifySession: async (
        session: { slug: string; emails: string[]; title?: string | null },
        level: PushDetailLevel,
        kind: SessionNotificationKind,
      ) => {
        sent.push({
          slug: session.slug,
          emails: session.emails,
          kind,
          level,
          title: session.title,
        });
        return { delivered: session.emails.length, pruned: 0 };
      },
    },
  };
}

/** Membership + agent doubles: `email -> agentIds`, `agentId -> repos`. */
function fakeScopeServices(
  membershipsByEmail: Record<string, string[]>,
  reposByAgentId: Record<string, string[]> = {},
) {
  return {
    agentMemberService: {
      listByEmail: async (email: string) =>
        (membershipsByEmail[email] ?? []).map((agentId, i) => ({
          id: `mem_${i}`,
          agentId,
          email,
          memberId: null,
          createdAt: EPOCH,
        })),
    },
    agentService: {
      listByIds: async (ids: string[]) =>
        ids.map((id) => ({
          id,
          repos: reposByAgentId[id] ?? [],
        })),
    },
  };
}

const WAITING_SESSION: SessionForAlert = {
  slug: "sess-waiting",
  title: "Waiting session",
  agentIds: ["agt_1"],
  repos: ["org/repo"],
};

const CLOSED_SESSION: SessionForAlert = {
  slug: "sess-closed",
  title: "Closed session",
  agentIds: ["agt_1"],
  repos: ["org/repo"],
};

function fetchSessionsDouble(sessions: {
  waiting?: SessionForAlert[];
  closed?: SessionForAlert[];
}) {
  return async (state: "waiting" | "closed") =>
    state === "waiting" ? (sessions.waiting ?? []) : (sessions.closed ?? []);
}

// ─── Pure helpers ───────────────────────────────────────────────────────────

describe("localDateKey / localHour", () => {
  it("renders the local calendar date in the given timezone", () => {
    // 2026-03-02T04:00:00Z is still 2026-03-01 20:00 in Los Angeles.
    expect(localDateKey(new Date("2026-03-02T04:00:00Z"), TZ)).toBe(
      "2026-03-01",
    );
    expect(localDateKey(new Date("2026-03-02T04:00:00Z"), "UTC")).toBe(
      "2026-03-02",
    );
  });

  it("renders the local hour in 0–23 form, including midnight", () => {
    expect(localHour(new Date("2026-03-02T04:00:00Z"), TZ)).toBe(20);
    expect(localHour(new Date("2026-03-02T08:00:00Z"), TZ)).toBe(0);
    expect(localHour(new Date("2026-03-02T17:30:00Z"), TZ)).toBe(9);
  });
});

describe("resolveWaitingAlertKind", () => {
  it("returns 'immediate' when the user has never been alerted", () => {
    expect(
      resolveWaitingAlertKind(null, new Date("2026-03-02T17:00:00Z"), 9, TZ),
    ).toBe("immediate");
  });

  it("returns null on the same local day as the last alert", () => {
    expect(
      resolveWaitingAlertKind(
        new Date("2026-03-02T17:00:00Z"),
        new Date("2026-03-02T23:00:00Z"),
        9,
        TZ,
      ),
    ).toBeNull();
  });

  it("returns 'reminder' on a later local day at/after reminderHourLocal", () => {
    expect(
      resolveWaitingAlertKind(
        new Date("2026-03-02T17:00:00Z"),
        new Date("2026-03-03T17:00:00Z"), // 09:00 PT
        9,
        TZ,
      ),
    ).toBe("reminder");
  });

  it("returns null on a later local day before reminderHourLocal", () => {
    expect(
      resolveWaitingAlertKind(
        new Date("2026-03-02T17:00:00Z"),
        new Date("2026-03-03T15:00:00Z"), // 07:00 PT
        9,
        TZ,
      ),
    ).toBeNull();
  });
});

describe("startedWaitingBefore", () => {
  const since = new Date("2026-03-02T00:00:00Z");

  it("returns false when there is no boundary at all", () => {
    expect(
      startedWaitingBefore(
        { ...WAITING_SESSION, waitingSince: "2020-01-01T00:00:00.000Z" },
        null,
      ),
    ).toBe(false);
  });

  it("returns true for a session that was already waiting before the opt-in", () => {
    expect(
      startedWaitingBefore(
        { ...WAITING_SESSION, waitingSince: "2026-03-01T23:59:59.000Z" },
        since,
      ),
    ).toBe(true);
  });

  it("returns false for a session that started waiting at or after the opt-in", () => {
    expect(
      startedWaitingBefore(
        { ...WAITING_SESSION, waitingSince: "2026-03-02T00:00:00.000Z" },
        since,
      ),
    ).toBe(false);
    expect(
      startedWaitingBefore(
        { ...WAITING_SESSION, waitingSince: "2026-03-03T00:00:00.000Z" },
        since,
      ),
    ).toBe(false);
  });

  it("falls back to createdAt when waitingSince is absent or null", () => {
    expect(
      startedWaitingBefore(
        { ...WAITING_SESSION, createdAt: "2026-03-01T00:00:00.000Z" },
        since,
      ),
    ).toBe(true);
    expect(
      startedWaitingBefore(
        {
          ...WAITING_SESSION,
          waitingSince: null,
          createdAt: "2026-03-03T00:00:00.000Z",
        },
        since,
      ),
    ).toBe(false);
  });

  it("returns false (don't skip) when no usable timestamp is available", () => {
    expect(startedWaitingBefore(WAITING_SESSION, since)).toBe(false);
    expect(
      startedWaitingBefore({ ...WAITING_SESSION, waitingSince: "soon" }, since),
    ).toBe(false);
  });
});

// ─── autoFollowBoundary ─────────────────────────────────────────────────────

describe("autoFollowBoundary", () => {
  const created = new Date("2026-03-01T00:00:00Z");
  const stamped = new Date("2026-03-02T12:00:00Z");

  it("prefers the explicit opt-in stamp when present", () => {
    expect(
      autoFollowBoundary({ autoFollowSince: stamped, createdAt: created }),
    ).toEqual(stamped);
  });

  it("falls back to the prefs row's createdAt when never explicitly stamped", () => {
    // `autoFollowSessions` defaults to true and a prefs row is created just by
    // loading the settings page, so most rows are never stamped. Returning
    // null here would mean "no boundary", letting the first sweep back-follow
    // and immediately push the whole pre-existing waiting backlog.
    expect(
      autoFollowBoundary({ autoFollowSince: null, createdAt: created }),
    ).toEqual(created);
  });

  it("returns null only when the user has no prefs row at all", () => {
    expect(autoFollowBoundary(undefined)).toBeNull();
  });
});

// ─── AC1: immediate alert, exactly once ─────────────────────────────────────

describe("SessionAlertSweeper.tick — waiting sessions (AC1)", () => {
  it("sends exactly one immediate push per subscribed follower, and none on the next tick", async () => {
    const { prisma, store } = fakePrisma({
      follows: [
        { userEmail: "dave@example.com", sessionSlug: "sess-waiting" },
        { userEmail: "dan@example.com", sessionSlug: "sess-waiting" },
      ],
      prefs: [
        { userEmail: "dave@example.com", autoFollowSessions: false },
        { userEmail: "dan@example.com", autoFollowSessions: false },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({
      "dave@example.com": ["agt_1"],
      "dan@example.com": ["agt_1"],
    });

    const sweeper = new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")), // 09:00 PT
      timezone: TZ,
    });

    const first = await sweeper.tick();
    expect(first).toEqual({
      immediate: 2,
      reminders: 0,
      completions: 0,
      pruned: 0,
    });
    expect(sent).toHaveLength(2);
    expect(sent.every((s) => s.kind === "immediate")).toBe(true);
    expect(sent.flatMap((s) => s.emails).sort()).toEqual([
      "dan@example.com",
      "dave@example.com",
    ]);
    // The session's title is forwarded through to notifySession so the push
    // payload can carry it (rather than only slug/emails).
    expect(sent.every((s) => s.title === WAITING_SESSION.title)).toBe(true);
    expect(store.alertStates).toHaveLength(2);

    const second = await sweeper.tick();
    expect(second).toEqual({
      immediate: 0,
      reminders: 0,
      completions: 0,
      pruned: 0,
    });
    expect(sent).toHaveLength(2);
  });

  it("materializes an auto-follow row for a visible autoFollowSessions user and alerts them", async () => {
    const { prisma, store } = fakePrisma({
      prefs: [{ userEmail: "dave@example.com", autoFollowSessions: true }],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });

    const sweeper = new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    });

    const result = await sweeper.tick();
    expect(result.immediate).toBe(1);
    expect(store.follows).toHaveLength(1);
    expect(store.follows[0]?.userEmail).toBe("dave@example.com");
    expect(sent).toHaveLength(1);
  });

  it("does not auto-follow (or alert) a user who cannot see the session", async () => {
    const { prisma, store } = fakePrisma({
      prefs: [{ userEmail: "outsider@example.com", autoFollowSessions: true }],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "outsider@example.com": [] });

    const sweeper = new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    });

    const result = await sweeper.tick();
    expect(result.immediate).toBe(0);
    expect(store.follows).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("skips muted followers entirely (no push, no alert state)", async () => {
    const { prisma, store } = fakePrisma({
      follows: [
        {
          userEmail: "dave@example.com",
          sessionSlug: "sess-waiting",
          muted: true,
        },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });

    const sweeper = new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    });

    const result = await sweeper.tick();
    expect(result.immediate).toBe(0);
    expect(sent).toHaveLength(0);
    expect(store.alertStates).toHaveLength(0);
  });
});

// ─── AC2: next-day reminder, exactly once per day ───────────────────────────

describe("SessionAlertSweeper.tick — reminders (AC2)", () => {
  it("sends one reminder the next local day past reminderHourLocal and none on a second same-day tick", async () => {
    const { prisma } = fakePrisma({
      follows: [{ userEmail: "dave@example.com", sessionSlug: "sess-waiting" }],
      alertStates: [
        {
          userEmail: "dave@example.com",
          sessionSlug: "sess-waiting",
          // 2026-03-02 09:00 PT
          lastAlertedAt: new Date("2026-03-02T17:00:00Z"),
        },
      ],
      prefs: [
        {
          userEmail: "dave@example.com",
          autoFollowSessions: false,
          reminderHourLocal: 9,
        },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });

    const deps = {
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      timezone: TZ,
    };

    // Same local day, later hour → nothing.
    const sameDay = await new SessionAlertSweeper({
      ...deps,
      clock: FixedClock(new Date("2026-03-02T23:00:00Z")), // 15:00 PT same day
    }).tick();
    expect(sameDay.reminders).toBe(0);
    expect(sent).toHaveLength(0);

    // Next local day but before 09:00 PT → still nothing.
    const earlyNextDay = await new SessionAlertSweeper({
      ...deps,
      clock: FixedClock(new Date("2026-03-03T15:00:00Z")), // 07:00 PT
    }).tick();
    expect(earlyNextDay.reminders).toBe(0);
    expect(sent).toHaveLength(0);

    // Next local day at 09:00 PT → exactly one reminder.
    const reminderTick = await new SessionAlertSweeper({
      ...deps,
      clock: FixedClock(new Date("2026-03-03T17:00:00Z")), // 09:00 PT
    }).tick();
    expect(reminderTick).toEqual({
      immediate: 0,
      reminders: 1,
      completions: 0,
      pruned: 0,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.kind).toBe("reminder");

    // Second tick the same (new) day → nothing further.
    const secondSameDay = await new SessionAlertSweeper({
      ...deps,
      clock: FixedClock(new Date("2026-03-03T21:00:00Z")), // 13:00 PT
    }).tick();
    expect(secondSameDay.reminders).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("honors a per-user reminderHourLocal other than the default", async () => {
    const { prisma } = fakePrisma({
      follows: [{ userEmail: "dan@example.com", sessionSlug: "sess-waiting" }],
      alertStates: [
        {
          userEmail: "dan@example.com",
          sessionSlug: "sess-waiting",
          lastAlertedAt: new Date("2026-03-02T17:00:00Z"),
        },
      ],
      prefs: [
        {
          userEmail: "dan@example.com",
          autoFollowSessions: false,
          reminderHourLocal: 18,
        },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dan@example.com": ["agt_1"] });

    const deps = {
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      timezone: TZ,
    };

    // 09:00 PT the next day is before their 18:00 preference.
    const early = await new SessionAlertSweeper({
      ...deps,
      clock: FixedClock(new Date("2026-03-03T17:00:00Z")),
    }).tick();
    expect(early.reminders).toBe(0);
    expect(sent).toHaveLength(0);

    // 18:00 PT the next day clears their threshold.
    const late = await new SessionAlertSweeper({
      ...deps,
      clock: FixedClock(new Date("2026-03-04T02:00:00Z")), // 18:00 PT on 03-03
    }).tick();
    expect(late.reminders).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it("evaluates reminderHourLocal and the day boundary in the user's own timezone", async () => {
    const { prisma } = fakePrisma({
      follows: [{ userEmail: "dan@example.com", sessionSlug: "sess-waiting" }],
      alertStates: [
        {
          userEmail: "dan@example.com",
          sessionSlug: "sess-waiting",
          lastAlertedAt: new Date("2026-03-02T17:00:00Z"),
        },
      ],
      prefs: [
        {
          userEmail: "dan@example.com",
          autoFollowSessions: false,
          reminderHourLocal: 12,
          timezone: "America/New_York",
        },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dan@example.com": ["agt_1"] });
    // 17:00Z is 09:00 PT (deployment default, before 12) but 12:00 ET.
    const result = await new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      timezone: TZ,
      clock: FixedClock(new Date("2026-03-03T17:00:00Z")),
    }).tick();
    expect(result.reminders).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it("falls back to the deployment timezone when the user has none saved", async () => {
    const { prisma } = fakePrisma({
      follows: [{ userEmail: "dan@example.com", sessionSlug: "sess-waiting" }],
      alertStates: [
        {
          userEmail: "dan@example.com",
          sessionSlug: "sess-waiting",
          lastAlertedAt: new Date("2026-03-02T17:00:00Z"),
        },
      ],
      prefs: [
        {
          userEmail: "dan@example.com",
          autoFollowSessions: false,
          reminderHourLocal: 12,
          timezone: null,
        },
      ],
    });
    const { pushService } = fakePushService();
    const scope = fakeScopeServices({ "dan@example.com": ["agt_1"] });
    const result = await new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      timezone: TZ,
      clock: FixedClock(new Date("2026-03-03T17:00:00Z")), // 09:00 PT < 12
    }).tick();
    expect(result.reminders).toBe(0);
  });

  it("defaults reminderHourLocal to 9 when the user has no prefs row", async () => {
    const { prisma } = fakePrisma({
      follows: [
        { userEmail: "nobody@example.com", sessionSlug: "sess-waiting" },
      ],
      alertStates: [
        {
          userEmail: "nobody@example.com",
          sessionSlug: "sess-waiting",
          lastAlertedAt: new Date("2026-03-02T17:00:00Z"),
        },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "nobody@example.com": ["agt_1"] });

    const result = await new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-03T17:00:00Z")), // 09:00 PT next day
      timezone: TZ,
    }).tick();

    expect(result.reminders).toBe(1);
    expect(sent).toHaveLength(1);
  });
});

// ─── AC3: completion notices + fetch failure ────────────────────────────────

describe("SessionAlertSweeper.tick — closed sessions (AC3)", () => {
  it("sends exactly one completed push per follower, then cleans up so later ticks send nothing", async () => {
    const { prisma, store } = fakePrisma({
      follows: [{ userEmail: "dave@example.com", sessionSlug: "sess-closed" }],
      alertStates: [
        {
          userEmail: "dave@example.com",
          sessionSlug: "sess-closed",
          lastAlertedAt: new Date("2026-03-02T17:00:00Z"),
        },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });

    const sweeper = new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ closed: [CLOSED_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T20:00:00Z")),
      timezone: TZ,
    });

    const first = await sweeper.tick();
    expect(first).toEqual({
      immediate: 0,
      reminders: 0,
      completions: 1,
      pruned: 0,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.kind).toBe("completed");
    expect(sent[0]?.title).toBe(CLOSED_SESSION.title);
    expect(store.follows).toHaveLength(0);
    expect(store.alertStates).toHaveLength(0);

    const second = await sweeper.tick();
    expect(second.completions).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("returns all-zero counters and sends nothing when the sessions fetch rejects", async () => {
    const { prisma } = fakePrisma({
      follows: [{ userEmail: "dave@example.com", sessionSlug: "sess-waiting" }],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });

    const result = await new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: () => Promise.reject(new Error("boom")),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    }).tick();

    expect(result).toEqual({
      immediate: 0,
      reminders: 0,
      completions: 0,
      pruned: 0,
    });
    expect(sent).toHaveLength(0);
  });
});

// ─── AC4: visibility loss prunes state ──────────────────────────────────────

describe("SessionAlertSweeper.tick — visibility loss (AC4)", () => {
  it("sends no push and prunes the alert-state row of a follower who lost visibility", async () => {
    const { prisma, store } = fakePrisma({
      follows: [
        { userEmail: "dave@example.com", sessionSlug: "sess-waiting" },
        { userEmail: "gone@example.com", sessionSlug: "sess-waiting" },
      ],
      alertStates: [
        {
          userEmail: "gone@example.com",
          sessionSlug: "sess-waiting",
          lastAlertedAt: new Date("2026-03-01T17:00:00Z"),
        },
      ],
    });
    const { pushService, sent } = fakePushService();
    // dave keeps membership on agt_1; gone@ has no memberships at all.
    const scope = fakeScopeServices({
      "dave@example.com": ["agt_1"],
      "gone@example.com": [],
    });

    const result = await new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    }).tick();

    expect(result.pruned).toBe(1);
    expect(result.immediate).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.emails).toEqual(["dave@example.com"]);
    expect(
      store.alertStates.some((s) => s.userEmail === "gone@example.com"),
    ).toBe(false);
  });

  it("prunes a closed-session follower who lost visibility instead of notifying them", async () => {
    const { prisma, store } = fakePrisma({
      follows: [{ userEmail: "gone@example.com", sessionSlug: "sess-closed" }],
      alertStates: [
        {
          userEmail: "gone@example.com",
          sessionSlug: "sess-closed",
          lastAlertedAt: new Date("2026-03-01T17:00:00Z"),
        },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "gone@example.com": [] });

    const result = await new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ closed: [CLOSED_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    }).tick();

    expect(result.completions).toBe(0);
    expect(result.pruned).toBe(1);
    expect(sent).toHaveLength(0);
    expect(store.alertStates).toHaveLength(0);
  });

  it("matches visibility on repo overlap when the agent id does not match", async () => {
    const { prisma } = fakePrisma({
      follows: [{ userEmail: "dave@example.com", sessionSlug: "sess-waiting" }],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices(
      { "dave@example.com": ["agt_other"] },
      { agt_other: ["org/repo"] },
    );

    const result = await new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    }).tick();

    expect(result.immediate).toBe(1);
    expect(sent).toHaveLength(1);
  });
});

// ─── Resilience: one bad row never aborts the sweep ─────────────────────────

describe("SessionAlertSweeper.tick — per-row resilience", () => {
  it("keeps sweeping after a per-follower failure", async () => {
    const { prisma } = fakePrisma({
      follows: [
        { userEmail: "boom@example.com", sessionSlug: "sess-waiting" },
        { userEmail: "dave@example.com", sessionSlug: "sess-waiting" },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({
      "boom@example.com": ["agt_1"],
      "dave@example.com": ["agt_1"],
    });
    const failingMembers = {
      listByEmail: async (email: string) => {
        if (email === "boom@example.com") throw new Error("membership lookup");
        return scope.agentMemberService.listByEmail(email);
      },
    };

    const result = await new SessionAlertSweeper({
      prisma,
      pushService,
      agentMemberService: failingMembers,
      agentService: scope.agentService,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    }).tick();

    expect(result.immediate).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.emails).toEqual(["dave@example.com"]);
  });

  it("keeps sweeping later sessions after one session's follow lookup fails", async () => {
    const { prisma } = fakePrisma({
      follows: [{ userEmail: "dave@example.com", sessionSlug: "sess-waiting" }],
    });
    const brokenPrisma: SessionAlertPrismaLike = {
      ...prisma,
      sessionFollow: {
        ...prisma.sessionFollow,
        findMany: async (args) => {
          if (args.where.sessionSlug === "sess-broken") {
            throw new Error("db down");
          }
          return prisma.sessionFollow.findMany(args);
        },
      },
    };
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });

    const result = await new SessionAlertSweeper({
      prisma: brokenPrisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({
        waiting: [
          { slug: "sess-broken", agentIds: ["agt_1"], repos: [] },
          WAITING_SESSION,
        ],
      }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    }).tick();

    expect(result.immediate).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it("resolves each follower's scope at most once per tick", async () => {
    const { prisma } = fakePrisma({
      follows: [
        { userEmail: "dave@example.com", sessionSlug: "sess-waiting" },
        { userEmail: "dave@example.com", sessionSlug: "sess-waiting-2" },
      ],
    });
    const { pushService } = fakePushService();
    let calls = 0;
    const countingMembers = {
      listByEmail: async (email: string) => {
        calls++;
        return [
          {
            id: "mem_1",
            agentId: "agt_1",
            email,
            memberId: null,
            createdAt: EPOCH,
          },
        ];
      },
    };
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });

    await new SessionAlertSweeper({
      prisma,
      pushService,
      agentMemberService: countingMembers,
      agentService: scope.agentService,
      fetchSessions: fetchSessionsDouble({
        waiting: [
          WAITING_SESSION,
          { slug: "sess-waiting-2", agentIds: ["agt_1"], repos: [] },
        ],
      }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    }).tick();

    expect(calls).toBe(1);
  });
});

// ─── Auto-follow opt-in boundary ────────────────────────────────────────────

// The toggle turns auto-follow on *from now on*: opting in must not retro-follow
// (and immediately push) the entire pre-existing backlog of waiting sessions.
describe("SessionAlertSweeper.tick — auto-follow opt-in boundary", () => {
  const OLD_SESSION: SessionForAlert = {
    ...WAITING_SESSION,
    slug: "sess-old",
    waitingSince: "2026-02-01T00:00:00.000Z",
  };
  const NEW_SESSION: SessionForAlert = {
    ...WAITING_SESSION,
    slug: "sess-new",
    waitingSince: "2026-03-02T16:00:00.000Z",
  };

  function sweeperFor(autoFollowSince: Date | null, createdAt: Date = EPOCH) {
    const { prisma, store } = fakePrisma({
      prefs: [
        {
          userEmail: "dave@example.com",
          autoFollowSessions: true,
          autoFollowSince,
          createdAt,
        },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });
    return {
      store,
      sent,
      sweeper: new SessionAlertSweeper({
        prisma,
        pushService,
        ...scope,
        fetchSessions: fetchSessionsDouble({
          waiting: [OLD_SESSION, NEW_SESSION],
        }),
        clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
        timezone: TZ,
      }),
    };
  }

  it("skips sessions that were already waiting before the user opted in", async () => {
    const { sweeper, store, sent } = sweeperFor(
      new Date("2026-03-02T12:00:00Z"),
    );

    const result = await sweeper.tick();

    expect(result.immediate).toBe(1);
    expect(store.follows.map((f) => f.sessionSlug)).toEqual(["sess-new"]);
    expect(sent.map((s) => s.slug)).toEqual(["sess-new"]);
  });

  it("auto-follows everything visible when the prefs row predates every waiting session", async () => {
    // autoFollowSince null + a prefs row created long before both sessions:
    // the createdAt fallback boundary is older than the backlog, so nothing is
    // skipped. This is the unstamped ("always on") user, correctly following.
    const { sweeper, store, sent } = sweeperFor(null);

    const result = await sweeper.tick();

    expect(result.immediate).toBe(2);
    expect(store.follows.map((f) => f.sessionSlug).sort()).toEqual([
      "sess-new",
      "sess-old",
    ]);
    expect(sent).toHaveLength(2);
  });

  it("falls back to the prefs row's createdAt when autoFollowSince was never stamped", async () => {
    // The gap the explicit-opt-in boundary alone leaves open: a user who never
    // re-saved the toggle (autoFollowSince still null) would otherwise have no
    // boundary, so the first sweep after their prefs row appears would
    // back-follow and immediately push the entire pre-existing backlog.
    const { sweeper, store, sent } = sweeperFor(
      null,
      new Date("2026-03-02T12:00:00Z"),
    );

    const result = await sweeper.tick();

    expect(result.immediate).toBe(1);
    expect(store.follows.map((f) => f.sessionSlug)).toEqual(["sess-new"]);
    expect(sent.map((s) => s.slug)).toEqual(["sess-new"]);
  });

  it("still alerts an existing explicit follow on a pre-opt-in session", async () => {
    const { prisma } = fakePrisma({
      follows: [{ userEmail: "dave@example.com", sessionSlug: "sess-old" }],
      prefs: [
        {
          userEmail: "dave@example.com",
          autoFollowSessions: true,
          autoFollowSince: new Date("2026-03-02T12:00:00Z"),
        },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });

    const result = await new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [OLD_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    }).tick();

    // The boundary gates *materializing* an auto-follow, never an alert on a
    // follow the user (or a previous tick) already created.
    expect(result.immediate).toBe(1);
    expect(sent.map((s) => s.slug)).toEqual(["sess-old"]);
  });
});

// ─── Re-entrancy guard ──────────────────────────────────────────────────────

// main.ts drives tick() from a setInterval, so a sweep slower than the interval
// would otherwise overlap the next one. The dedup here is a read-then-write
// across network I/O, so two concurrent sweeps would both see
// `lastAlertedAt = null` and both push — breaking AC1 at runtime.
describe("SessionAlertSweeper.tick — re-entrancy", () => {
  it("returns all-zero and sends nothing when a sweep is already in flight", async () => {
    const { prisma, store } = fakePrisma({
      follows: [{ userEmail: "dave@example.com", sessionSlug: "sess-waiting" }],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });

    let releaseFetch: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const sweeper = new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: async (state) => {
        await gate;
        return state === "waiting" ? [WAITING_SESSION] : [];
      },
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    });

    // First tick parks on the gated fetch; the guard is set synchronously
    // before the first await, so the second call sees it.
    const first = sweeper.tick();
    const overlapping = await sweeper.tick();
    expect(overlapping).toEqual({
      immediate: 0,
      reminders: 0,
      completions: 0,
      pruned: 0,
    });
    expect(sent).toHaveLength(0);

    releaseFetch();
    expect(await first).toEqual({
      immediate: 1,
      reminders: 0,
      completions: 0,
      pruned: 0,
    });
    expect(sent).toHaveLength(1);
    expect(store.alertStates).toHaveLength(1);
  });

  it("releases the guard after a sweep, so the next tick runs normally", async () => {
    const { prisma } = fakePrisma({
      follows: [{ userEmail: "dave@example.com", sessionSlug: "sess-waiting" }],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });

    const sweeper = new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      // Rejecting input fetch → tick() short-circuits, but must still clear
      // the in-flight flag so a transient task-store outage can't wedge the
      // sweeper permanently.
      fetchSessions: async () => {
        throw new Error("task-store down");
      },
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    });

    expect(await sweeper.tick()).toEqual({
      immediate: 0,
      reminders: 0,
      completions: 0,
      pruned: 0,
    });

    const recovered = new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    });
    expect((await recovered.tick()).immediate).toBe(1);

    // And the same instance can tick again after its own failed sweep.
    expect(await sweeper.tick()).toEqual({
      immediate: 0,
      reminders: 0,
      completions: 0,
      pruned: 0,
    });
    expect(sent).toHaveLength(1);
  });
});

// ─── Detail level ───────────────────────────────────────────────────────────

// `detailLevel` is the operator's SHIPWRIGHT_ADMIN_PUSH_MAX_DETAIL ceiling,
// threaded through from main.ts. Hardcoding "title" here would cap session
// pushes below the operator's configured ceiling.
describe("SessionAlertSweeper — detailLevel", () => {
  async function tickWith(detailLevel?: string) {
    const { prisma } = fakePrisma({
      follows: [{ userEmail: "dave@example.com", sessionSlug: "sess-waiting" }],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "dave@example.com": ["agt_1"] });

    await new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
      ...(detailLevel === undefined ? {} : { detailLevel }),
    }).tick();

    return sent;
  }

  it("passes the configured ceiling through to notifySession", async () => {
    expect((await tickWith("preview"))[0]?.level).toBe("preview");
    expect((await tickWith("generic"))[0]?.level).toBe("generic");
  });

  it("falls back to 'title' when unset or not a known level", async () => {
    expect((await tickWith())[0]?.level).toBe("title");
    expect((await tickWith("everything"))[0]?.level).toBe("title");
  });
});

// ─── Admin allowlist fast path + outcome logging ─────────────────────────────
//
// An operator on SHIPWRIGHT_ADMIN_ALLOWED_EMAILS sees every session in the UI
// and can follow any of them, so the sweeper must alert them without an
// AgentMember row. Before this path existed, an admin with no memberships
// could follow a session and never be pushed — silently.

describe("SessionAlertSweeper — admin allowlist", () => {
  it("alerts an allowlisted admin who holds no agent memberships", async () => {
    const { prisma } = fakePrisma({
      follows: [
        { userEmail: "admin@example.com", sessionSlug: WAITING_SESSION.slug },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({}); // no memberships for anyone
    const lines: string[] = [];

    const sweeper = new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      adminAllowedEmails: ["Admin@Example.com"], // case-insensitive, like the UI
      log: (line) => lines.push(line),
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    });

    const result = await sweeper.tick();
    expect(result.immediate).toBe(1);
    expect(sent).toEqual([
      {
        slug: WAITING_SESSION.slug,
        emails: ["admin@example.com"],
        kind: "immediate",
        level: "title",
        title: WAITING_SESSION.title,
      },
    ]);
    expect(lines).toEqual([
      `[session-alert-sweeper] immediate → admin@example.com for ${WAITING_SESSION.slug}: delivered=1 pruned=0`,
    ]);
  });

  it("still skips a non-admin follower with no covering membership, and says so in the log", async () => {
    const { prisma } = fakePrisma({
      follows: [
        { userEmail: "member@example.com", sessionSlug: WAITING_SESSION.slug },
      ],
    });
    const { pushService, sent } = fakePushService();
    const scope = fakeScopeServices({ "member@example.com": [] });
    const lines: string[] = [];

    const sweeper = new SessionAlertSweeper({
      prisma,
      pushService,
      ...scope,
      adminAllowedEmails: ["admin@example.com"],
      log: (line) => lines.push(line),
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    });

    const result = await sweeper.tick();
    expect(result.immediate).toBe(0);
    expect(sent).toHaveLength(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      "skip member@example.com for sess-waiting: not visible",
    );
  });

  it("never consults memberships for an allowlisted admin", async () => {
    const { prisma } = fakePrisma({
      follows: [
        { userEmail: "admin@example.com", sessionSlug: WAITING_SESSION.slug },
      ],
    });
    const { pushService } = fakePushService();
    let membershipLookups = 0;
    const sweeper = new SessionAlertSweeper({
      prisma,
      pushService,
      agentMemberService: {
        listByEmail: async () => {
          membershipLookups++;
          return [];
        },
      },
      agentService: { listByIds: async () => [] },
      adminAllowedEmails: ["admin@example.com"],
      log: () => {},
      fetchSessions: fetchSessionsDouble({ waiting: [WAITING_SESSION] }),
      clock: FixedClock(new Date("2026-03-02T17:00:00Z")),
      timezone: TZ,
    });

    const result = await sweeper.tick();
    expect(result.immediate).toBe(1);
    expect(membershipLookups).toBe(0);
  });
});

describe("SessionAlertSweeper — account-scoped follows and the member repo rule", () => {
  // Two accounts reuse one slug, one agent id and one repo string, so only
  // the accountId (and, for a member, the repo rule) tells them apart.
  const A_SESSION: SessionForAlert = {
    slug: "shared-slug",
    title: "A's session",
    agentIds: ["agt_a"],
    repos: ["org/shared"],
    accountId: "acct-a",
  };
  const B_SESSION: SessionForAlert = {
    slug: "shared-slug",
    title: "B's session",
    agentIds: ["agt_a"],
    repos: ["org/shared"],
    accountId: "acct-b",
  };
  const A_OTHER_REPO: SessionForAlert = {
    slug: "a-other-repo",
    title: "A, other repo",
    agentIds: ["agt_a"],
    repos: ["org/hidden"],
    accountId: "acct-a",
  };
  const B_ONLY: SessionForAlert = {
    slug: "b-only",
    title: "B only",
    agentIds: ["agt_a"],
    repos: ["org/shared"],
    accountId: "acct-b",
  };
  const NOW = FixedClock(new Date("2026-03-02T17:00:00Z"));
  const REPOS = { agt_a: ["org/shared"] };

  const callerScopeResolver: CallerScopeResolver = async (email, isAdmin) => {
    if (isAdmin) return { kind: "all" };
    if (email === "a-member@example.com")
      return {
        kind: "scoped",
        accountId: "acct-a",
        agentIds: ["agt_a"],
        role: "member",
      };
    if (email === "a-owner@example.com")
      return {
        kind: "scoped",
        accountId: "acct-a",
        agentIds: ["agt_a"],
        role: "owner",
      };
    if (email === "b-owner@example.com")
      return {
        kind: "scoped",
        accountId: "acct-b",
        agentIds: ["agt_a"],
        role: "owner",
      };
    return { kind: "scoped", accountId: null, agentIds: [] };
  };

  function sweeperFor(
    prisma: SessionAlertPrismaLike,
    pushService: ReturnType<typeof fakePushService>["pushService"],
    sessions: { waiting?: SessionForAlert[]; closed?: SessionForAlert[] },
    extra: { adminAllowedEmails?: string[] } = {},
  ) {
    return new SessionAlertSweeper({
      prisma,
      pushService,
      ...fakeScopeServices({}, REPOS),
      callerScopeResolver,
      fetchSessions: fetchSessionsDouble(sessions),
      clock: NOW,
      timezone: TZ,
      log: () => {},
      ...extra,
    });
  }

  it("alerts a member only for sessions whose repos are all in their agents' repos, within their account", async () => {
    const { prisma } = fakePrisma({
      follows: [
        {
          userEmail: "a-member@example.com",
          accountId: "acct-a",
          sessionSlug: "shared-slug",
        },
        {
          userEmail: "a-member@example.com",
          accountId: "acct-a",
          sessionSlug: "a-other-repo",
        },
        {
          userEmail: "a-member@example.com",
          accountId: "acct-b",
          sessionSlug: "b-only",
        },
      ],
      prefs: [{ userEmail: "a-member@example.com", autoFollowSessions: false }],
    });
    const { pushService, sent } = fakePushService();
    await sweeperFor(prisma, pushService, {
      waiting: [A_SESSION, A_OTHER_REPO, B_ONLY],
    }).tick();

    // Account A's repo-hidden session and account B's session are both
    // invisible to the member even though the agent id overlaps.
    expect(sent.map((s) => s.title)).toEqual(["A's session"]);
  });

  it("keeps follow and alert state independent when two accounts share a slug", async () => {
    const { prisma, store } = fakePrisma({
      follows: [
        {
          userEmail: "a-owner@example.com",
          accountId: "acct-a",
          sessionSlug: "shared-slug",
        },
        {
          userEmail: "b-owner@example.com",
          accountId: "acct-b",
          sessionSlug: "shared-slug",
        },
      ],
      prefs: [
        { userEmail: "a-owner@example.com", autoFollowSessions: false },
        { userEmail: "b-owner@example.com", autoFollowSessions: false },
      ],
    });
    const { pushService, sent } = fakePushService();
    const sweeper = sweeperFor(prisma, pushService, {
      waiting: [A_SESSION, B_SESSION],
    });

    const first = await sweeper.tick();
    expect(first).toMatchObject({ immediate: 2, pruned: 0 });
    expect(sent.map((s) => `${s.emails[0]}:${s.title}`).sort()).toEqual([
      "a-owner@example.com:A's session",
      "b-owner@example.com:B's session",
    ]);
    expect(
      store.alertStates.map((s) => `${s.userEmail}:${s.accountId}`).sort(),
    ).toEqual(["a-owner@example.com:acct-a", "b-owner@example.com:acct-b"]);

    // Each account's dedup stamp holds: nothing re-fires.
    expect((await sweeper.tick()).immediate).toBe(0);
    expect(sent).toHaveLength(2);
  });

  it("prunes only the losing account's alert state, not a same-slug session's stamp", async () => {
    const { prisma, store } = fakePrisma({
      follows: [
        {
          userEmail: "a-member@example.com",
          accountId: "acct-a",
          sessionSlug: "a-other-repo",
        },
      ],
      alertStates: [
        {
          userEmail: "a-member@example.com",
          accountId: "acct-a",
          sessionSlug: "a-other-repo",
          lastAlertedAt: new Date("2026-03-02T00:00:00Z"),
        },
        {
          userEmail: "a-member@example.com",
          accountId: "acct-b",
          sessionSlug: "a-other-repo",
          lastAlertedAt: new Date("2026-03-02T00:00:00Z"),
        },
      ],
      prefs: [{ userEmail: "a-member@example.com", autoFollowSessions: false }],
    });
    const { pushService, sent } = fakePushService();
    const result = await sweeperFor(prisma, pushService, {
      waiting: [A_OTHER_REPO],
    }).tick();

    expect(sent).toHaveLength(0);
    expect(result.pruned).toBe(1);
    expect(store.alertStates.map((s) => s.accountId)).toEqual(["acct-b"]);
  });

  it("prunes a legacy (account-less) alert-state row along with the account's row", async () => {
    const { prisma, store } = fakePrisma({
      follows: [
        {
          userEmail: "a-member@example.com",
          accountId: "acct-a",
          sessionSlug: "a-other-repo",
        },
      ],
      alertStates: [
        {
          userEmail: "a-member@example.com",
          accountId: "acct-a",
          sessionSlug: "a-other-repo",
          lastAlertedAt: new Date("2026-03-02T00:00:00Z"),
        },
        {
          userEmail: "a-member@example.com",
          accountId: null,
          sessionSlug: "a-other-repo",
          lastAlertedAt: new Date("2026-03-02T00:00:00Z"),
        },
        {
          userEmail: "a-member@example.com",
          accountId: "acct-b",
          sessionSlug: "a-other-repo",
          lastAlertedAt: new Date("2026-03-02T00:00:00Z"),
        },
      ],
      prefs: [{ userEmail: "a-member@example.com", autoFollowSessions: false }],
    });
    const { pushService, sent } = fakePushService();
    const result = await sweeperFor(prisma, pushService, {
      waiting: [A_OTHER_REPO],
    }).tick();

    expect(sent).toHaveLength(0);
    expect(result.pruned).toBe(2);
    expect(store.alertStates.map((s) => s.accountId)).toEqual(["acct-b"]);
  });

  it("auto-follows a member only into visible sessions of their own account, keyed by account", async () => {
    const { prisma, store } = fakePrisma({
      prefs: [{ userEmail: "a-member@example.com", autoFollowSessions: true }],
    });
    const { pushService } = fakePushService();
    await sweeperFor(prisma, pushService, {
      waiting: [B_ONLY, A_OTHER_REPO, A_SESSION],
    }).tick();

    expect(store.follows.map((f) => `${f.accountId}:${f.sessionSlug}`)).toEqual(
      ["acct-a:shared-slug"],
    );
  });

  it("completes a closed session for its own account only", async () => {
    const { prisma, store } = fakePrisma({
      follows: [
        {
          userEmail: "a-owner@example.com",
          accountId: "acct-a",
          sessionSlug: "shared-slug",
        },
        {
          userEmail: "b-owner@example.com",
          accountId: "acct-b",
          sessionSlug: "shared-slug",
        },
      ],
    });
    const { pushService, sent } = fakePushService();
    const result = await sweeperFor(prisma, pushService, {
      closed: [A_SESSION],
    }).tick();

    expect(result.completions).toBe(1);
    expect(sent.map((s) => s.emails[0])).toEqual(["a-owner@example.com"]);
    // B's same-slug follow is untouched.
    expect(store.follows.map((f) => f.accountId)).toEqual(["acct-b"]);
  });

  it("still honors a legacy follow row with no account", async () => {
    const { prisma, store } = fakePrisma({
      follows: [{ userEmail: "ops@example.com", sessionSlug: "b-only" }],
      prefs: [{ userEmail: "ops@example.com", autoFollowSessions: false }],
    });
    const { pushService, sent } = fakePushService();
    const sweeper = sweeperFor(
      prisma,
      pushService,
      { waiting: [B_ONLY] },
      { adminAllowedEmails: ["ops@example.com"] },
    );
    await sweeper.tick();
    expect(sent).toHaveLength(1);
    expect((await sweeper.tick()).immediate).toBe(0);
    expect(store.alertStates.map((s) => s.accountId)).toEqual(["acct-b"]);
  });
});

// ─── Prefs keyed by memberId (ACM-9.4) ──────────────────────────────────────

describe("SessionAlertSweeper — prefs keyed by memberId", () => {
  function makeSweeper(
    seed: SeedRows,
    memberships: Record<string, string[]>,
    sessions: { waiting?: SessionForAlert[] } = { waiting: [WAITING_SESSION] },
    now = "2026-03-02T17:00:00Z",
  ) {
    const { prisma, store } = fakePrisma(seed);
    const { pushService, sent } = fakePushService();
    const sweeper = new SessionAlertSweeper({
      prisma,
      pushService,
      ...fakeScopeServices(memberships),
      fetchSessions: fetchSessionsDouble(sessions),
      clock: FixedClock(new Date(now)),
      timezone: TZ,
      log: () => {},
    });
    return { sweeper, store, sent };
  }

  it("resolves every member's email in ONE batch lookup per sweep", async () => {
    const { sweeper, store } = makeSweeper(
      {
        prefs: [
          { userEmail: "dave@example.com", autoFollowSessions: true },
          { userEmail: "dan@example.com", autoFollowSessions: false },
        ],
      },
      { "dave@example.com": ["agt_1"], "dan@example.com": ["agt_1"] },
      { waiting: [WAITING_SESSION, { ...WAITING_SESSION, slug: "sess-2" }] },
    );

    await sweeper.tick();

    expect(store.memberLookups).toHaveLength(1);
    expect([...(store.memberLookups[0] ?? [])].sort()).toEqual([
      "mem_dan@example.com",
      "mem_dave@example.com",
    ]);
  });

  it("auto-follows a member whose prefs row is keyed by memberId", async () => {
    const { sweeper, store, sent } = makeSweeper(
      { prefs: [{ userEmail: "dave@example.com", autoFollowSessions: true }] },
      { "dave@example.com": ["agt_1"] },
    );

    const result = await sweeper.tick();

    expect(result.immediate).toBe(1);
    expect(store.follows.map((f) => f.userEmail)).toEqual(["dave@example.com"]);
    expect(sent.flatMap((s) => s.emails)).toEqual(["dave@example.com"]);
  });

  it("keeps the reminder hour for an opted-out member who follows manually", async () => {
    // 2026-03-03T17:00Z is 09:00 PT; the member's reminder hour is 10 so no
    // reminder yet, while a 9 would fire. Opted-out rows must still be read.
    const base = {
      follows: [{ userEmail: "dan@example.com", sessionSlug: "sess-waiting" }],
      alertStates: [
        {
          userEmail: "dan@example.com",
          sessionSlug: "sess-waiting",
          lastAlertedAt: new Date("2026-03-02T17:00:00Z"),
        },
      ],
    };
    const late = makeSweeper(
      {
        ...base,
        prefs: [
          {
            userEmail: "dan@example.com",
            autoFollowSessions: false,
            reminderHourLocal: 10,
          },
        ],
      },
      { "dan@example.com": ["agt_1"] },
      { waiting: [WAITING_SESSION] },
      "2026-03-03T17:00:00Z",
    );
    expect((await late.sweeper.tick()).reminders).toBe(0);

    const onTime = makeSweeper(
      {
        ...base,
        prefs: [
          {
            userEmail: "dan@example.com",
            autoFollowSessions: false,
            reminderHourLocal: 9,
          },
        ],
      },
      { "dan@example.com": ["agt_1"] },
      { waiting: [WAITING_SESSION] },
      "2026-03-03T17:00:00Z",
    );
    const result = await onTime.sweeper.tick();
    expect(result.reminders).toBe(1);
    expect(onTime.store.follows).toHaveLength(1); // not auto-followed again
  });

  it("skips rows without a memberId and rows whose member no longer resolves", async () => {
    const { sweeper, store, sent } = makeSweeper(
      {
        prefs: [
          {
            userEmail: "legacy@example.com",
            memberId: null,
            autoFollowSessions: true,
          },
          {
            userEmail: "gone@example.com",
            unresolvable: true,
            autoFollowSessions: true,
          },
        ],
      },
      { "legacy@example.com": ["agt_1"], "gone@example.com": ["agt_1"] },
    );

    const result = await sweeper.tick();

    expect(result.immediate).toBe(0);
    expect(store.follows).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("does not read the prefs table's email column", async () => {
    const { sweeper, store } = makeSweeper(
      { prefs: [{ userEmail: "dave@example.com", autoFollowSessions: true }] },
      { "dave@example.com": ["agt_1"] },
    );
    // A row shaped like the post-ACM-5.1 table: no userEmail at all.
    for (const row of store.prefs)
      delete (row as { userEmail?: string }).userEmail;

    expect((await sweeper.tick()).immediate).toBe(1);
  });
});
