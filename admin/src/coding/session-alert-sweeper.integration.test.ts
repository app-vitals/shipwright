/**
 * admin/src/coding/session-alert-sweeper.integration.test.ts
 * Integration test: SessionAlertSweeper reads member-keyed
 * UserPrefs rows (via the prisma.userPrefs delegate, @@map UserPrefs)
 * from a real PostgreSQL DB and resolves emails
 * through the platform PrincipalLookupService (ACM-9.4).
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { FixedClock } from "@app-vitals/agent-admin/clock";
import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import { createAdminPrismaClient } from "@app-vitals/agent-admin/prisma-client";
import { legacyEmailKey } from "../platform-row-mocks.fixtures.ts";
import {
  SessionAlertSweeper,
  type SessionForAlert,
} from "./session-alert-sweeper.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const SESSION: SessionForAlert = {
  slug: "sess-waiting",
  title: "Waiting session",
  agentIds: ["agt_1"],
  repos: ["org/repo"],
};

describeOrSkip("SessionAlertSweeper (integration) — prefs by memberId", () => {
  let prisma: PrismaClient;
  let sent: Array<{ emails: string[]; kind: string }>;

  beforeEach(async () => {
    prisma = createAdminPrismaClient(TEST_DB as string);
    await prisma.sessionFollow.deleteMany();
    await prisma.sessionAlertState.deleteMany();
    await prisma.userPrefs.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.account.deleteMany();
    sent = [];
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  function sweeper(memberships: Record<string, string[]>) {
    return new SessionAlertSweeper({
      prisma: prisma as never,
      pushService: {
        notifySession: async (session, _level, kind) => {
          sent.push({ emails: session.emails, kind });
          return { delivered: session.emails.length, pruned: 0 };
        },
      },
      agentMemberService: {
        listByEmail: async (email: string) =>
          (memberships[email] ?? []).map((agentId) => ({ agentId })),
      },
      agentService: { listByIds: async () => [] },
      fetchSessions: async (state) => (state === "waiting" ? [SESSION] : []),
      clock: FixedClock(new Date("2026-03-03T17:00:00Z")), // 09:00 PT
      timezone: "America/Los_Angeles",
      log: () => {},
    });
  }

  async function member(email: string) {
    const account =
      (await prisma.account.findFirst()) ??
      (await prisma.account.create({ data: { name: "Acme" } }));
    return prisma.accountMember.create({
      data: { accountId: account.id, email, role: "member" },
    });
  }

  it("auto-follows an opted-in member and alerts them, resolving email from the member record", async () => {
    const dave = await member("dave@example.com");
    await prisma.userPrefs.create({
      data: {
        ...legacyEmailKey(prisma.userPrefs, "userEmail", "dave@example.com"),
        memberId: dave.id,
        autoFollowSessions: true,
        createdAt: new Date("2020-01-01"),
      },
    });

    const result = await sweeper({ "dave@example.com": ["agt_1"] }).tick();

    expect(result.immediate).toBe(1);
    expect(sent).toEqual([{ emails: ["dave@example.com"], kind: "immediate" }]);
    expect(await prisma.sessionFollow.count()).toBe(1);
  });

  it("keeps the reminder hour for an opted-out member who already follows", async () => {
    const dan = await member("dan@example.com");
    await prisma.userPrefs.create({
      data: {
        ...legacyEmailKey(prisma.userPrefs, "userEmail", "dan@example.com"),
        memberId: dan.id,
        autoFollowSessions: false,
        reminderHourLocal: 10, // now is 09:00 PT -> no reminder yet
      },
    });
    await prisma.sessionFollow.create({
      data: { userEmail: "dan@example.com", sessionSlug: SESSION.slug },
    });
    await prisma.sessionAlertState.create({
      data: {
        userEmail: "dan@example.com",
        sessionSlug: SESSION.slug,
        lastAlertedAt: new Date("2026-03-02T17:00:00Z"),
      },
    });

    expect(
      (await sweeper({ "dan@example.com": ["agt_1"] }).tick()).reminders,
    ).toBe(0);

    await prisma.userPrefs.updateMany({
      where: { memberId: dan.id },
      data: { reminderHourLocal: 9 },
    });
    expect(
      (await sweeper({ "dan@example.com": ["agt_1"] }).tick()).reminders,
    ).toBe(1);
  });

  it("fires the reminder at reminderHourLocal in the member's own timezone", async () => {
    const erin = await member("erin@example.com");
    await prisma.userPrefs.create({
      data: {
        ...legacyEmailKey(prisma.userPrefs, "userEmail", "erin@example.com"),
        memberId: erin.id,
        autoFollowSessions: false,
        reminderHourLocal: 12,
        timezone: "America/New_York", // 17:00Z is 12:00 ET, but 09:00 PT
      },
    });
    await prisma.sessionFollow.create({
      data: { userEmail: "erin@example.com", sessionSlug: SESSION.slug },
    });
    await prisma.sessionAlertState.create({
      data: {
        userEmail: "erin@example.com",
        sessionSlug: SESSION.slug,
        lastAlertedAt: new Date("2026-03-02T17:00:00Z"),
      },
    });

    const result = await sweeper({ "erin@example.com": ["agt_1"] }).tick();

    expect(result.reminders).toBe(1);
    expect(sent).toEqual([{ emails: ["erin@example.com"], kind: "reminder" }]);
  });

  // ─── Account + member repo rule ───────────────────────────────────────────

  describe("account-scoped follows", () => {
    const A: SessionForAlert = {
      slug: "shared-slug",
      title: "A session",
      agentIds: ["agt_1"],
      repos: ["org/shared"],
      accountId: "acct-a",
    };
    const B: SessionForAlert = {
      ...A,
      title: "B session",
      accountId: "acct-b",
    };
    const A_HIDDEN: SessionForAlert = {
      ...A,
      slug: "a-hidden",
      title: "A hidden",
      repos: ["org/other"],
    };

    function scopedSweeper(sessions: SessionForAlert[]) {
      return new SessionAlertSweeper({
        prisma: prisma as never,
        pushService: {
          notifySession: async (session, _level, kind) => {
            sent.push({ emails: session.emails, kind });
            return { delivered: session.emails.length, pruned: 0 };
          },
        },
        agentMemberService: { listByEmail: async () => [] },
        agentService: {
          listByIds: async (ids: string[]) =>
            ids.map((id) => ({ id, repos: ["org/shared"] })) as never,
        },
        callerScopeResolver: async (email) => ({
          kind: "scoped",
          accountId: email.startsWith("a-") ? "acct-a" : "acct-b",
          agentIds: ["agt_1"],
          role: "member",
        }),
        fetchSessions: async (state) => (state === "waiting" ? sessions : []),
        clock: FixedClock(new Date("2026-03-03T17:00:00Z")),
        timezone: "America/Los_Angeles",
        log: () => {},
      });
    }

    it("alerts each account's follower for their own session of a shared slug, and only member-visible repos", async () => {
      for (const [userEmail, accountId, sessionSlug] of [
        ["a-dave@example.com", "acct-a", "shared-slug"],
        ["b-erin@example.com", "acct-b", "shared-slug"],
        ["a-dave@example.com", "acct-a", "a-hidden"],
      ] as const) {
        await prisma.sessionFollow.create({
          data: { userEmail, accountId, sessionSlug },
        });
      }

      const result = await scopedSweeper([A, B, A_HIDDEN]).tick();

      expect(result.immediate).toBe(2);
      expect(sent.map((s) => s.emails[0]).sort()).toEqual([
        "a-dave@example.com",
        "b-erin@example.com",
      ]);
      const states = await prisma.sessionAlertState.findMany();
      expect(
        states
          .map((s) => `${s.userEmail}:${s.accountId}:${s.sessionSlug}`)
          .sort(),
      ).toEqual([
        "a-dave@example.com:acct-a:shared-slug",
        "b-erin@example.com:acct-b:shared-slug",
      ]);

      // Dedup stamps hold per account on the next tick.
      sent.length = 0;
      expect((await scopedSweeper([A, B, A_HIDDEN]).tick()).immediate).toBe(0);
    });
  });
});
