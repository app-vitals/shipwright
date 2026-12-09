/**
 * admin/src/coding/session-follow-service.integration.test.ts
 * Integration tests for SessionFollowService against a real PostgreSQL DB.
 *
 * Requires DATABASE_URL_ADMIN_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { BadRequestError } from "@app-vitals/agent-admin/errors";
import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import { createAdminPrismaClient } from "@app-vitals/agent-admin/prisma-client";
import { legacyEmailKey } from "../platform-row-mocks.fixtures.ts";
import {
  isFollowingSession,
  SessionFollowService,
} from "./session-follow-service.ts";

const TEST_DB = process.env.DATABASE_URL_ADMIN_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createAdminPrismaClient(TEST_DB as string);
}

describeOrSkip("SessionFollowService (integration)", () => {
  let prisma: PrismaClient;
  let service: SessionFollowService;
  let daveMemberId: string;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.sessionFollow.deleteMany();
    await prisma.sessionAlertState.deleteMany();
    await prisma.userPrefs.deleteMany();
    await prisma.accountMember.deleteMany();
    await prisma.agent.deleteMany();
    await prisma.account.deleteMany();
    const account = await prisma.account.create({ data: { name: "Acme" } });
    const dave = await prisma.accountMember.create({
      data: {
        accountId: account.id,
        email: "dave@example.com",
        role: "member",
      },
    });
    daveMemberId = dave.id;
    service = new SessionFollowService(prisma);
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  // ─── follow ─────────────────────────────────────────────────────────────────

  it("follow() creates a SessionFollow row", async () => {
    const follow = await service.follow("dave@example.com", "sess-1");
    expect(follow.userEmail).toBe("dave@example.com");
    expect(follow.sessionSlug).toBe("sess-1");
    expect(follow.muted).toBe(false);
  });

  it("follow() is idempotent — following the same session twice does not error or duplicate", async () => {
    await service.follow("dave@example.com", "sess-1");
    await service.follow("dave@example.com", "sess-1");
    const rows = await service.listByUser("dave@example.com");
    expect(rows).toHaveLength(1);
  });

  it("follow() un-mutes a previously-muted follow on re-follow", async () => {
    const first = await service.follow("dave@example.com", "sess-1");
    await prisma.sessionFollow.update({
      where: { id: first.id },
      data: { muted: true },
    });
    const second = await service.follow("dave@example.com", "sess-1");
    expect(second.muted).toBe(false);
  });

  // ─── unfollow ───────────────────────────────────────────────────────────────

  it("unfollow() removes the SessionFollow row", async () => {
    await service.follow("dave@example.com", "sess-1");
    await service.unfollow("dave@example.com", "sess-1");
    const rows = await service.listByUser("dave@example.com");
    expect(rows).toHaveLength(0);
  });

  it("unfollow() of a non-existent follow is idempotent (no error)", async () => {
    await expect(
      service.unfollow("dave@example.com", "never-followed"),
    ).resolves.toBeUndefined();
  });

  it("unfollow() deletes the matching SessionAlertState row", async () => {
    await service.follow("dave@example.com", "sess-1");
    await prisma.sessionAlertState.create({
      data: {
        userEmail: "dave@example.com",
        sessionSlug: "sess-1",
        lastAlertedAt: new Date(),
      },
    });

    await service.unfollow("dave@example.com", "sess-1");

    const rows = await prisma.sessionAlertState.findMany({
      where: { userEmail: "dave@example.com", sessionSlug: "sess-1" },
    });
    expect(rows).toHaveLength(0);
  });

  it("unfollow() is idempotent when no SessionAlertState row exists for the slug", async () => {
    await service.follow("dave@example.com", "sess-1");
    // No SessionAlertState row seeded for this slug.

    await expect(
      service.unfollow("dave@example.com", "sess-1"),
    ).resolves.toBeUndefined();

    const rows = await prisma.sessionAlertState.findMany({
      where: { userEmail: "dave@example.com", sessionSlug: "sess-1" },
    });
    expect(rows).toHaveLength(0);
  });

  it("unfollow() does not delete another user's SessionAlertState row for the same slug", async () => {
    await service.follow("dave@example.com", "sess-1");
    await prisma.sessionAlertState.create({
      data: {
        userEmail: "dan@example.com",
        sessionSlug: "sess-1",
        lastAlertedAt: new Date(),
      },
    });

    await service.unfollow("dave@example.com", "sess-1");

    const rows = await prisma.sessionAlertState.findMany({
      where: { userEmail: "dan@example.com", sessionSlug: "sess-1" },
    });
    expect(rows).toHaveLength(1);
  });

  // ─── listByUser ─────────────────────────────────────────────────────────────

  it("listByUser() returns all sessions a user follows", async () => {
    await service.follow("dave@example.com", "sess-1");
    await service.follow("dave@example.com", "sess-2");
    await service.follow("dan@example.com", "sess-3");

    const rows = await service.listByUser("dave@example.com");
    expect(rows).toHaveLength(2);
    const slugs = rows.map((r) => r.sessionSlug).sort();
    expect(slugs).toEqual(["sess-1", "sess-2"]);
  });

  it("listByUser() returns [] for a user with no follows", async () => {
    expect(await service.listByUser("nobody@example.com")).toEqual([]);
  });

  // ─── account-aware paths ────────────────────────────────────────────────────

  // NOTE: the legacy (userEmail, sessionSlug) unique indexes still exist
  // (removal is a phase 3 item), so two accounts cannot yet hold rows for the
  // same user and slug; these tests cover account scoping within that limit.
  it("follow() with accountId stores the account and listByUser() filters by it", async () => {
    const row = await service.follow("dave@example.com", "sess-1", "acc-a");
    expect(row.accountId).toBe("acc-a");
    expect(await service.listByUser("dave@example.com", "acc-a")).toHaveLength(
      1,
    );
    expect(await service.listByUser("dave@example.com", "acc-b")).toHaveLength(
      0,
    );
    expect(await service.listByUser("dave@example.com")).toHaveLength(1);
  });

  it("follow() with accountId is idempotent and un-mutes", async () => {
    const first = await service.follow("dave@example.com", "sess-1", "acc-a");
    await prisma.sessionFollow.update({
      where: { id: first.id },
      data: { muted: true },
    });
    const second = await service.follow("dave@example.com", "sess-1", "acc-a");
    expect(second.id).toBe(first.id);
    expect(second.muted).toBe(false);
  });

  it("unfollow() with accountId only removes that account's follow and alert state", async () => {
    await service.follow("dave@example.com", "sess-1", "acc-a");
    await prisma.sessionAlertState.create({
      data: {
        userEmail: "dave@example.com",
        sessionSlug: "sess-1",
        accountId: "acc-a",
      },
    });
    await service.unfollow("dave@example.com", "sess-1", "acc-b");
    expect(await prisma.sessionFollow.count()).toBe(1);
    expect(await prisma.sessionAlertState.count()).toBe(1);
    await service.unfollow("dave@example.com", "sess-1", "acc-a");
    expect(await prisma.sessionFollow.count()).toBe(0);
    expect(await prisma.sessionAlertState.count()).toBe(0);
  });

  it("unfollow() with accountId also removes a legacy (account-less) follow and alert state", async () => {
    // The legacy (userEmail, sessionSlug) unique index forbids a legacy row
    // and another account's row for the same user and slug, so the
    // other-account rows that must survive sit on a different user (same
    // slug) and on a different slug (same user).
    await service.follow("dave@example.com", "sess-1");
    await service.follow("erin@example.com", "sess-1", "acc-b");
    await service.follow("dave@example.com", "sess-2", "acc-b");
    for (const data of [
      { userEmail: "dave@example.com", sessionSlug: "sess-1" },
      {
        userEmail: "erin@example.com",
        sessionSlug: "sess-1",
        accountId: "acc-b",
      },
      {
        userEmail: "dave@example.com",
        sessionSlug: "sess-2",
        accountId: "acc-b",
      },
    ]) {
      await prisma.sessionAlertState.create({ data });
    }
    expect(
      isFollowingSession(
        await service.listByUser("dave@example.com"),
        "sess-1",
        "acc-a",
      ),
    ).toBe(true);

    await service.unfollow("dave@example.com", "sess-1", "acc-a");

    expect(
      isFollowingSession(
        await service.listByUser("dave@example.com"),
        "sess-1",
        "acc-a",
      ),
    ).toBe(false);
    const remaining = (
      rows: Array<{
        userEmail: string;
        sessionSlug: string;
        accountId: string | null;
      }>,
    ) =>
      rows.map((r) => `${r.userEmail}/${r.sessionSlug}/${r.accountId}`).sort();
    const expected = [
      "dave@example.com/sess-2/acc-b",
      "erin@example.com/sess-1/acc-b",
    ];
    expect(remaining(await prisma.sessionFollow.findMany())).toEqual(expected);
    expect(remaining(await prisma.sessionAlertState.findMany())).toEqual(
      expected,
    );
  });

  it("two accounts sharing a slug keep independent follow and alert state", async () => {
    await service.follow("dave@example.com", "shared", "acc-a");
    await service.follow("erin@example.com", "shared", "acc-b");
    for (const [userEmail, accountId] of [
      ["dave@example.com", "acc-a"],
      ["erin@example.com", "acc-b"],
    ] as const) {
      await prisma.sessionAlertState.create({
        data: { userEmail, sessionSlug: "shared", accountId },
      });
    }

    expect(
      isFollowingSession(
        await service.listByUser("dave@example.com"),
        "shared",
        "acc-a",
      ),
    ).toBe(true);
    expect(
      isFollowingSession(
        await service.listByUser("dave@example.com"),
        "shared",
        "acc-b",
      ),
    ).toBe(false);

    await service.unfollow("dave@example.com", "shared", "acc-a");
    const left = await prisma.sessionFollow.findMany();
    expect(left.map((r) => [r.userEmail, r.accountId])).toEqual([
      ["erin@example.com", "acc-b"],
    ]);
    const alerts = await prisma.sessionAlertState.findMany();
    expect(alerts.map((r) => r.accountId)).toEqual(["acc-b"]);
  });

  it("unfollow() without accountId removes only legacy (account-less) follow and alert state", async () => {
    // Account-scoped rows: dave on sess-1 in acc-a, erin on sess-1 in acc-b.
    // Legacy row: dave on sess-2. The legacy (userEmail, sessionSlug) unique
    // index forbids a legacy row beside an account row for the same user and
    // slug, so the legacy row sits on its own slug.
    await service.follow("dave@example.com", "sess-1", "acc-a");
    await service.follow("erin@example.com", "sess-1", "acc-b");
    await service.follow("dave@example.com", "sess-2");
    for (const data of [
      {
        userEmail: "dave@example.com",
        sessionSlug: "sess-1",
        accountId: "acc-a",
      },
      {
        userEmail: "erin@example.com",
        sessionSlug: "sess-1",
        accountId: "acc-b",
      },
      { userEmail: "dave@example.com", sessionSlug: "sess-2" },
    ]) {
      await prisma.sessionAlertState.create({ data });
    }
    const remaining = (
      rows: Array<{
        userEmail: string;
        sessionSlug: string;
        accountId: string | null;
      }>,
    ) =>
      rows.map((r) => `${r.userEmail}/${r.sessionSlug}/${r.accountId}`).sort();
    const accountRows = [
      "dave@example.com/sess-1/acc-a",
      "erin@example.com/sess-1/acc-b",
    ];

    // No account given: dave's account-scoped sess-1 row is left alone.
    await service.unfollow("dave@example.com", "sess-1");
    expect(remaining(await prisma.sessionFollow.findMany())).toEqual([
      "dave@example.com/sess-1/acc-a",
      "dave@example.com/sess-2/null",
      "erin@example.com/sess-1/acc-b",
    ]);
    expect(remaining(await prisma.sessionAlertState.findMany())).toEqual([
      "dave@example.com/sess-1/acc-a",
      "dave@example.com/sess-2/null",
      "erin@example.com/sess-1/acc-b",
    ]);

    // The legacy row is what an account-less unfollow removes.
    await service.unfollow("dave@example.com", "sess-2");
    expect(remaining(await prisma.sessionFollow.findMany())).toEqual(
      accountRows,
    );
    expect(remaining(await prisma.sessionAlertState.findMany())).toEqual(
      accountRows,
    );
  });

  it("legacy path (no accountId) still works and leaves accountId null", async () => {
    const row = await service.follow("dave@example.com", "sess-1");
    expect(row.accountId ?? null).toBeNull();
    await service.unfollow("dave@example.com", "sess-1");
    expect(await service.listByUser("dave@example.com")).toHaveLength(0);
  });

  // ─── getOrCreatePrefs (member-keyed) ────────────────────────────────────────

  it("getOrCreatePrefs() creates a default-valued row carrying the memberId", async () => {
    const prefs = await service.getOrCreatePrefs("dave@example.com");
    expect(prefs?.memberId).toBe(daveMemberId);
    expect(prefs?.autoFollowSessions).toBe(true);
    expect(prefs?.reminderHourLocal).toBe(9);
    expect(prefs?.autoFollowSince).toBeNull();
  });

  it("getOrCreatePrefs() resolves the email case-insensitively", async () => {
    const prefs = await service.getOrCreatePrefs("Dave@Example.com");
    expect(prefs?.memberId).toBe(daveMemberId);
  });

  it("getOrCreatePrefs() returns the existing row on subsequent calls, not a fresh default", async () => {
    await service.updatePrefs("dave@example.com", { reminderHourLocal: 14 });
    const prefs = await service.getOrCreatePrefs("dave@example.com");
    expect(prefs?.reminderHourLocal).toBe(14);

    const rows = await prisma.userPrefs.findMany({
      where: { memberId: daveMemberId },
    });
    expect(rows).toHaveLength(1);
  });

  it("getOrCreatePrefs() returns a pre-existing member-keyed row instead of duplicating it", async () => {
    await prisma.userPrefs.create({
      data: {
        ...legacyEmailKey(prisma.userPrefs, "userEmail", "dave@example.com"),
        memberId: daveMemberId,
        reminderHourLocal: 6,
      },
    });
    const prefs = await service.getOrCreatePrefs("dave@example.com");
    expect(prefs?.memberId).toBe(daveMemberId);
    expect(prefs?.reminderHourLocal).toBe(6);
    expect(await prisma.userPrefs.count()).toBe(1);
  });

  it("getOrCreatePrefs() returns null and creates no row for a user with no member record", async () => {
    expect(await service.getOrCreatePrefs("stranger@example.com")).toBeNull();
    expect(await prisma.userPrefs.count()).toBe(0);
  });

  // ─── updatePrefs ────────────────────────────────────────────────────────────

  it("updatePrefs() upserts prefs for a member with no existing row", async () => {
    const prefs = await service.updatePrefs("dave@example.com", {
      autoFollowSessions: false,
    });
    expect(prefs?.memberId).toBe(daveMemberId);
    expect(prefs?.autoFollowSessions).toBe(false);
    expect(prefs?.reminderHourLocal).toBe(9); // default, untouched
  });

  it("updatePrefs() returns null and saves nothing for a user with no member record", async () => {
    const prefs = await service.updatePrefs("stranger@example.com", {
      autoFollowSessions: false,
    });
    expect(prefs).toBeNull();
    expect(await prisma.userPrefs.count()).toBe(0);
  });

  it("updatePrefs() persists reminderHourLocal = 7", async () => {
    const prefs = await service.updatePrefs("dave@example.com", {
      reminderHourLocal: 7,
    });
    expect(prefs?.reminderHourLocal).toBe(7);

    const reloaded = await service.getOrCreatePrefs("dave@example.com");
    expect(reloaded?.reminderHourLocal).toBe(7);
  });

  it("updatePrefs() rejects reminderHourLocal = 25 with BadRequestError and does not persist it", async () => {
    await service.getOrCreatePrefs("dave@example.com");
    await expect(
      service.updatePrefs("dave@example.com", { reminderHourLocal: 25 }),
    ).rejects.toBeInstanceOf(BadRequestError);

    const reloaded = await service.getOrCreatePrefs("dave@example.com");
    expect(reloaded?.reminderHourLocal).toBe(9);
  });

  it("updatePrefs() rejects a negative reminderHourLocal", async () => {
    await expect(
      service.updatePrefs("dave@example.com", { reminderHourLocal: -1 }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  it("updatePrefs() rejects a non-integer reminderHourLocal", async () => {
    await expect(
      service.updatePrefs("dave@example.com", { reminderHourLocal: 9.5 }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });
});
