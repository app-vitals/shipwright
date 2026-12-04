/**
 * admin/src/coding/session-follow-service.unit.test.ts
 * Unit tests for the pure decision logic in SessionFollowService.updatePrefs —
 * specifically when `autoFollowSince` is stamped. The full CRUD surface is
 * covered against a real DB in session-follow-service.integration.test.ts;
 * this layer exists because the stamping rule is a branch on the *existing*
 * row, which is far cheaper to pin down with an injected Prisma double and a
 * FixedClock than with a live Postgres.
 */

import { describe, expect, it } from "bun:test";
import { FixedClock } from "@app-vitals/agent-admin/clock";
import {
  isFollowingSession,
  nonMutedSessionSlugs,
  type SessionFollowPrismaLike,
  type SessionFollowRow,
  SessionFollowService,
  type UserPrefsPatch,
  type UserPrefsRow,
} from "./session-follow-service.ts";

const NOW = new Date("2026-03-02T17:00:00.000Z");
const EPOCH = new Date("2020-01-01T00:00:00.000Z");

const MEMBER_IDS: Record<string, string> = {
  "dave@example.com": "mem_dave",
};

function defaultRow(
  memberId: string,
  overrides: Partial<UserPrefsRow> = {},
): UserPrefsRow {
  return {
    memberId,
    autoFollowSessions: true,
    reminderHourLocal: 9,
    autoFollowSince: null,
    createdAt: EPOCH,
    updatedAt: EPOCH,
    ...overrides,
  };
}

/**
 * Doubles for the two platform ports the service delegates to: the
 * member-keyed prefs service and the email -> member lookup. Records every
 * upsert so tests can assert on what was written.
 */
function fakePorts(seed?: UserPrefsRow) {
  let row = seed ? { ...seed } : undefined;
  const upserts: Array<{
    memberId: string;
    patch: UserPrefsPatch;
  }> = [];
  const prefs = {
    getByMemberId: async (memberId: string) =>
      row && row.memberId === memberId ? row : null,
    upsertByMemberId: async (memberId: string, patch: UserPrefsPatch) => {
      upserts.push({ memberId, patch });
      row = { ...(row ?? defaultRow(memberId)), ...patch };
      return row;
    },
  };
  const memberLookup = {
    findIdByEmail: async (email: string) => {
      const id = MEMBER_IDS[email];
      return id ? { id } : null;
    },
  };
  return { prefs, memberLookup, upserts, current: () => row };
}

function makeService(seed?: UserPrefsRow) {
  const ports = fakePorts(seed);
  const service = new SessionFollowService(
    {} as SessionFollowPrismaLike,
    FixedClock(NOW),
    {
      prefs: ports.prefs,
      memberLookup: ports.memberLookup,
    },
  );
  return { service, ...ports };
}

describe("SessionFollowService.updatePrefs — autoFollowSince", () => {
  it("stamps the opt-in moment when a user turns auto-follow on", async () => {
    const { service } = makeService(
      defaultRow("mem_dave", { autoFollowSessions: false }),
    );

    const prefs = await service.updatePrefs("dave@example.com", {
      autoFollowSessions: true,
    });

    expect(prefs?.autoFollowSessions).toBe(true);
    expect(prefs?.autoFollowSince).toEqual(NOW);
  });

  it("stamps on first explicit opt-in even when the row already defaulted to on", async () => {
    // A never-touched row is `autoFollowSessions: true, autoFollowSince: null`
    // — the "always on" cohort. Ticking the box explicitly gives the sweeper a
    // boundary so the pre-existing backlog isn't back-followed.
    const { service } = makeService(defaultRow("mem_dave"));

    const prefs = await service.updatePrefs("dave@example.com", {
      autoFollowSessions: true,
    });

    expect(prefs?.autoFollowSince).toEqual(NOW);
  });

  it("does not move an existing boundary when re-saving with auto-follow already on", async () => {
    const earlier = new Date("2026-01-01T00:00:00.000Z");
    const { service } = makeService(
      defaultRow("mem_dave", { autoFollowSince: earlier }),
    );

    const prefs = await service.updatePrefs("dave@example.com", {
      autoFollowSessions: true,
      reminderHourLocal: 14,
    });

    expect(prefs?.autoFollowSince).toEqual(earlier);
    expect(prefs?.reminderHourLocal).toBe(14);
  });

  it("leaves autoFollowSince untouched when turning auto-follow off", async () => {
    const earlier = new Date("2026-01-01T00:00:00.000Z");
    const { service } = makeService(
      defaultRow("mem_dave", { autoFollowSince: earlier }),
    );

    const prefs = await service.updatePrefs("dave@example.com", {
      autoFollowSessions: false,
    });

    expect(prefs?.autoFollowSessions).toBe(false);
    expect(prefs?.autoFollowSince).toEqual(earlier);
  });

  it("does not stamp when only reminderHourLocal changes", async () => {
    const { service } = makeService(defaultRow("mem_dave"));

    const prefs = await service.updatePrefs("dave@example.com", {
      reminderHourLocal: 7,
    });

    expect(prefs?.autoFollowSince).toBeNull();
    expect(prefs?.reminderHourLocal).toBe(7);
  });
});

describe("SessionFollowService prefs — keyed by memberId", () => {
  it("writes through upsertByMemberId with the resolved memberId", async () => {
    const { service, upserts } = makeService();

    await service.updatePrefs("dave@example.com", { reminderHourLocal: 7 });

    expect(upserts.length).toBeGreaterThan(0);
    expect(upserts.every((u) => u.memberId === "mem_dave")).toBe(true);
    expect(upserts.at(-1)?.patch).toEqual({ reminderHourLocal: 7 });
  });

  it("getOrCreatePrefs creates a default row carrying the memberId", async () => {
    const { service, upserts, current } = makeService();

    const prefs = await service.getOrCreatePrefs("dave@example.com");

    expect(prefs?.memberId).toBe("mem_dave");
    expect(upserts).toEqual([{ memberId: "mem_dave", patch: {} }]);
    expect(current()?.memberId).toBe("mem_dave");
  });

  it("getOrCreatePrefs returns null and writes nothing for a user with no member record", async () => {
    const { service, upserts } = makeService();

    expect(await service.getOrCreatePrefs("stranger@example.com")).toBeNull();
    expect(upserts).toEqual([]);
  });

  it("updatePrefs returns null and writes nothing for a user with no member record", async () => {
    const { service, upserts } = makeService();

    const result = await service.updatePrefs("stranger@example.com", {
      autoFollowSessions: true,
    });

    expect(result).toBeNull();
    expect(upserts).toEqual([]);
  });

  it("updatePrefs still rejects an out-of-range hour before resolving the member", async () => {
    const { service } = makeService();

    await expect(
      service.updatePrefs("stranger@example.com", { reminderHourLocal: 25 }),
    ).rejects.toThrow();
  });
});

describe("nonMutedSessionSlugs", () => {
  const row = (sessionSlug: string, muted: boolean): SessionFollowRow => ({
    id: `id-${sessionSlug}`,
    userEmail: "u@example.com",
    sessionSlug,
    muted,
    createdAt: EPOCH,
    updatedAt: EPOCH,
  });

  it("keeps only non-muted follows, in input order", () => {
    expect(
      nonMutedSessionSlugs([row("a", false), row("b", true), row("c", false)]),
    ).toEqual(["a", "c"]);
  });

  it("returns [] for no rows or all-muted rows", () => {
    expect(nonMutedSessionSlugs([])).toEqual([]);
    expect(nonMutedSessionSlugs([row("a", true)])).toEqual([]);
  });
});

describe("SessionFollowService — accountId arguments", () => {
  function recordingPrisma() {
    const calls: Array<{ op: string; args: unknown }> = [];
    const rec = (op: string, ret: unknown) => async (args: unknown) => {
      calls.push({ op, args });
      return ret;
    };
    const prisma = {
      sessionFollow: {
        upsert: rec("upsert", {}),
        deleteMany: rec("follow.deleteMany", { count: 0 }),
        findMany: rec("findMany", []),
      },
      sessionAlertState: {
        deleteMany: rec("alert.deleteMany", { count: 0 }),
      },
    } as unknown as SessionFollowPrismaLike;
    return { calls, service: new SessionFollowService(prisma) };
  }

  it("follow() uses the account-specific key when accountId is given", async () => {
    const { calls, service } = recordingPrisma();
    await service.follow("a@x.com", "s", "acc1");
    expect(calls[0]?.args).toEqual({
      where: {
        userEmail_accountId_sessionSlug: {
          userEmail: "a@x.com",
          accountId: "acc1",
          sessionSlug: "s",
        },
      },
      create: { userEmail: "a@x.com", sessionSlug: "s", accountId: "acc1" },
      update: { muted: false },
    });
  });

  it("follow() keeps the legacy key when accountId is omitted", async () => {
    const { calls, service } = recordingPrisma();
    await service.follow("a@x.com", "s");
    expect(calls[0]?.args).toEqual({
      where: {
        userEmail_sessionSlug: { userEmail: "a@x.com", sessionSlug: "s" },
      },
      create: { userEmail: "a@x.com", sessionSlug: "s" },
      update: { muted: false },
    });
  });

  it("unfollow() scopes both deletes to the account plus legacy rows, or to legacy rows alone", async () => {
    const { calls, service } = recordingPrisma();
    await service.unfollow("a@x.com", "s", "acc1");
    await service.unfollow("a@x.com", "s");
    const wheres = calls.map((c) => (c.args as { where: unknown }).where);
    const accountWhere = {
      userEmail: "a@x.com",
      sessionSlug: "s",
      OR: [{ accountId: "acc1" }, { accountId: null }],
    };
    expect(wheres).toEqual([
      accountWhere,
      accountWhere,
      { userEmail: "a@x.com", sessionSlug: "s", accountId: null },
      { userEmail: "a@x.com", sessionSlug: "s", accountId: null },
    ]);
  });

  it("listByUser() filters by accountId only when given", async () => {
    const { calls, service } = recordingPrisma();
    await service.listByUser("a@x.com", "acc1");
    await service.listByUser("a@x.com");
    expect(calls.map((c) => c.args)).toEqual([
      { where: { userEmail: "a@x.com", accountId: "acc1" } },
      { where: { userEmail: "a@x.com" } },
    ]);
  });
});

describe("isFollowingSession", () => {
  const rows = [
    { sessionSlug: "shared", accountId: "acct-a" },
    { sessionSlug: "legacy", accountId: null },
  ];

  it("matches on account + slug, never another account's same slug", () => {
    expect(isFollowingSession(rows, "shared", "acct-a")).toBe(true);
    expect(isFollowingSession(rows, "shared", "acct-b")).toBe(false);
  });

  it("matches a legacy row with no account in any account, and slug-only when the account is unknown", () => {
    expect(isFollowingSession(rows, "legacy", "acct-b")).toBe(true);
    expect(isFollowingSession(rows, "shared")).toBe(true);
    expect(isFollowingSession(rows, "other", "acct-a")).toBe(false);
  });
});
