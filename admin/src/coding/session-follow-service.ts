/**
 * admin/src/coding/session-follow-service.ts
 * SessionFollowService — CRUD over SessionFollow + UserNotificationPrefs
 * (the prefs half is member-keyed and delegated to the platform's
 * UserNotificationPrefsService: every prefs write goes through it, and this
 * file never reads or writes the table's email column)
 * (SessionAlertState is written by the future reminder job, not this
 * service; the model exists now so that job has a place to land state
 * without a follow-up migration). unfollow() is the one exception: it also
 * deletes the caller's SessionAlertState row for the slug, as a cleanup of
 * stale alert-cooldown state on unfollow, not a write of new alert state.
 *
 * Follows the push-service.ts Prisma-owner pattern: a narrow *PrismaLike
 * interface scoped to only the models/methods this service touches, so
 * tests can inject a plain object double instead of a real client.
 */

import { type Clock, SystemClock } from "@app-vitals/agent-admin/clock";
import { BadRequestError } from "@app-vitals/agent-admin/errors";
import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import { PrincipalLookupService } from "@app-vitals/agent-admin/principal-lookup";
import {
  type UserNotificationPrefsPatch,
  UserNotificationPrefsService,
} from "@app-vitals/agent-admin/user-notification-prefs";

export type { UserNotificationPrefsPatch };

// The narrow slice of PrismaClient this service touches. Injected so unit
// tests (and any future callers) can use a plain object double instead of a
// real client.
export interface SessionFollowPrismaLike {
  sessionFollow: {
    upsert(args: {
      where: {
        userEmail_sessionSlug: { userEmail: string; sessionSlug: string };
      };
      create: { userEmail: string; sessionSlug: string };
      update: { muted: boolean };
    }): Promise<SessionFollowRow>;
    deleteMany(args: {
      where: { userEmail: string; sessionSlug: string };
    }): Promise<{ count: number }>;
    findMany(args: {
      where: { userEmail: string };
    }): Promise<SessionFollowRow[]>;
  };
  sessionAlertState: {
    deleteMany(args: {
      where: { userEmail: string; sessionSlug: string };
    }): Promise<{ count: number }>;
  };
}

export interface SessionFollowRow {
  id: string;
  userEmail: string;
  sessionSlug: string;
  muted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserNotificationPrefsRow {
  memberId: string | null;
  autoFollowSessions: boolean;
  reminderHourLocal: number;
  autoFollowSince: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The slice of UserNotificationPrefsService this service uses. */
export interface SessionFollowPrefsPort {
  getByMemberId(memberId: string): Promise<UserNotificationPrefsRow | null>;
  upsertByMemberId(
    memberId: string,
    patch: UserNotificationPrefsPatch,
  ): Promise<UserNotificationPrefsRow | null>;
}

/** The slice of PrincipalLookupService used to map an email to its member. */
export interface SessionFollowMemberLookup {
  findIdByEmail(email: string): Promise<{ id: string } | null>;
}

/** Fields updatePrefs() accepts. Omitted fields are left untouched. */
interface UpdatePrefsInput {
  autoFollowSessions?: boolean;
  reminderHourLocal?: number;
}

/**
 * Session slugs of the follows that are not muted, preserving input order.
 * A muted follow is still a row (so re-following un-mutes it) but is not an
 * active follow from the user's point of view.
 */
export function nonMutedSessionSlugs(rows: SessionFollowRow[]): string[] {
  return rows.filter((r) => !r.muted).map((r) => r.sessionSlug);
}

export class SessionFollowService {
  private readonly clock: Clock;
  private readonly prefs: SessionFollowPrefsPort;
  private readonly memberLookup: SessionFollowMemberLookup;

  /**
   * `deps` override the platform-backed prefs service / member lookup, which
   * are otherwise built from `prisma` (the real client; the narrow
   * SessionFollowPrismaLike is what the follow/alert-state methods need).
   */
  constructor(
    private readonly prisma: SessionFollowPrismaLike,
    clock?: Clock,
    deps: {
      prefs?: SessionFollowPrefsPort;
      memberLookup?: SessionFollowMemberLookup;
    } = {},
  ) {
    this.clock = clock ?? SystemClock();
    this.prefs =
      deps.prefs ??
      new UserNotificationPrefsService(prisma as unknown as PrismaClient);
    this.memberLookup =
      deps.memberLookup ??
      new PrincipalLookupService(prisma as unknown as PrismaClient);
  }

  /**
   * Follows a session for a user. Idempotent: re-following an already-
   * followed session un-mutes it rather than erroring, since the unique
   * constraint on [userEmail, sessionSlug] means there is exactly one row
   * per pair — upsert is the natural fit.
   */
  async follow(
    userEmail: string,
    sessionSlug: string,
  ): Promise<SessionFollowRow> {
    return this.prisma.sessionFollow.upsert({
      where: { userEmail_sessionSlug: { userEmail, sessionSlug } },
      create: { userEmail, sessionSlug },
      update: { muted: false },
    });
  }

  /**
   * Unfollows a session for a user. Idempotent: unfollowing a session the
   * user never followed (or already unfollowed) is a no-op, not an error —
   * deleteMany matches zero rows silently rather than throwing like delete()
   * would on a missing unique key. Also clears the user's SessionAlertState
   * row for this slug (if any) — a stale cooldown timestamp for a session
   * the user no longer follows shouldn't linger and affect a future re-follow;
   * deleteMany against the same [userEmail, sessionSlug] unique key is
   * idempotent here too.
   */
  async unfollow(userEmail: string, sessionSlug: string): Promise<void> {
    await Promise.all([
      this.prisma.sessionFollow.deleteMany({
        where: { userEmail, sessionSlug },
      }),
      this.prisma.sessionAlertState.deleteMany({
        where: { userEmail, sessionSlug },
      }),
    ]);
  }

  /** All sessions a user currently follows (muted or not). */
  async listByUser(userEmail: string): Promise<SessionFollowRow[]> {
    return this.prisma.sessionFollow.findMany({ where: { userEmail } });
  }

  /**
   * Returns the user's notification prefs, creating a default-valued row on
   * first call. The email is resolved to its AccountMember id; a user with no
   * member record gets `null` and nothing is created. Creation is an upsert
   * with an empty patch (inside UserNotificationPrefsService), so a concurrent
   * first call from two requests can't race into a duplicate-key error.
   */
  async getOrCreatePrefs(
    userEmail: string,
  ): Promise<UserNotificationPrefsRow | null> {
    const memberId = await this.memberIdFor(userEmail);
    if (!memberId) return null;
    return this.getOrCreateByMemberId(memberId);
  }

  /**
   * Updates (upserting if absent) a user's notification prefs. Validates
   * reminderHourLocal is an integer in [0, 23] — a local hour-of-day, so
   * anything outside that range is a client input error (400), not a server
   * failure. Returns `null` (writing nothing) when the email has no member
   * record.
   */
  async updatePrefs(
    userEmail: string,
    input: UpdatePrefsInput,
  ): Promise<UserNotificationPrefsRow | null> {
    if (input.reminderHourLocal !== undefined) {
      const hour = input.reminderHourLocal;
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
        throw new BadRequestError(
          `reminderHourLocal must be an integer in [0, 23], got ${hour}`,
        );
      }
    }

    const memberId = await this.memberIdFor(userEmail);
    if (!memberId) return null;

    const current = await this.getOrCreateByMemberId(memberId);
    if (!current) return null;

    // Stamp the opt-in moment the first time a user explicitly turns
    // auto-follow on. session-alert-sweeper.ts reads `autoFollowSince` as the
    // backfill boundary — without this write it would stay null forever and
    // the boundary could never apply. Only set on a genuine off→on (or
    // never-stamped) transition, so re-saving the form with the box already
    // ticked doesn't silently move the boundary forward.
    const stampAutoFollowSince =
      input.autoFollowSessions === true &&
      (!current.autoFollowSessions || current.autoFollowSince === null);

    return this.prefs.upsertByMemberId(memberId, {
      ...(input.autoFollowSessions !== undefined
        ? { autoFollowSessions: input.autoFollowSessions }
        : {}),
      ...(stampAutoFollowSince ? { autoFollowSince: this.clock.now() } : {}),
      ...(input.reminderHourLocal !== undefined
        ? { reminderHourLocal: input.reminderHourLocal }
        : {}),
    });
  }

  private async memberIdFor(userEmail: string): Promise<string | null> {
    return (await this.memberLookup.findIdByEmail(userEmail))?.id ?? null;
  }

  private async getOrCreateByMemberId(
    memberId: string,
  ): Promise<UserNotificationPrefsRow | null> {
    return (
      (await this.prefs.getByMemberId(memberId)) ??
      this.prefs.upsertByMemberId(memberId, {})
    );
  }
}
