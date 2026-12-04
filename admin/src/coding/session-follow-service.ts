/**
 * admin/src/coding/session-follow-service.ts
 * SessionFollowService — CRUD over SessionFollow + the per-user prefs table
 * (the prefs half is member-keyed and delegated to the platform's
 * UserPrefsService: every prefs write goes through it, and this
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
import { PrincipalLookupService } from "@app-vitals/agent-admin/principal-lookup";
import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import {
  type UserPrefsPatch,
  UserPrefsService,
} from "@app-vitals/agent-admin/user-prefs";

export type { UserPrefsPatch };

// The narrow slice of PrismaClient this service touches. Injected so unit
// tests (and any future callers) can use a plain object double instead of a
// real client.
/**
 * Rows unfollow() deletes: the user's rows for a slug, narrowed to that
 * account's row plus any legacy row with no account when an account is given,
 * or to the legacy row with no account alone when none is.
 */
export interface UnfollowWhere {
  userEmail: string;
  sessionSlug: string;
  accountId?: null;
  OR?: Array<{ accountId: string | null }>;
}

export interface SessionFollowPrismaLike {
  sessionFollow: {
    upsert(args: {
      where:
        | {
            userEmail_sessionSlug: { userEmail: string; sessionSlug: string };
          }
        | {
            userEmail_accountId_sessionSlug: {
              userEmail: string;
              accountId: string;
              sessionSlug: string;
            };
          };
      create: { userEmail: string; sessionSlug: string; accountId?: string };
      update: { muted: boolean };
    }): Promise<SessionFollowRow>;
    deleteMany(args: { where: UnfollowWhere }): Promise<{ count: number }>;
    findMany(args: {
      where: { userEmail: string; accountId?: string };
    }): Promise<SessionFollowRow[]>;
  };
  sessionAlertState: {
    deleteMany(args: { where: UnfollowWhere }): Promise<{ count: number }>;
  };
}

export interface SessionFollowRow {
  id: string;
  userEmail: string;
  /** Null on legacy rows not yet scoped to an account. */
  accountId?: string | null;
  sessionSlug: string;
  muted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserPrefsRow {
  memberId: string | null;
  autoFollowSessions: boolean;
  reminderHourLocal: number;
  autoFollowSince: Date | null;
  /** The user's saved IANA display timezone; null falls back to the deployment default. */
  timezone?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The slice of UserPrefsService this service uses. */
export interface SessionFollowPrefsPort {
  getByMemberId(memberId: string): Promise<UserPrefsRow | null>;
  upsertByMemberId(
    memberId: string,
    patch: UserPrefsPatch,
  ): Promise<UserPrefsRow | null>;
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

/**
 * Whether `rows` hold a follow of the session `slug` in `accountId`. Rows are
 * keyed on account + slug, so another account's same-slug follow never
 * matches; a legacy row with no account matches any account's session, and an
 * unknown session account (undefined) matches on slug alone.
 */
export function isFollowingSession(
  rows: Array<Pick<SessionFollowRow, "sessionSlug" | "accountId">>,
  slug: string,
  accountId?: string | null,
): boolean {
  return rows.some(
    (r) =>
      r.sessionSlug === slug &&
      (!accountId || !r.accountId || r.accountId === accountId),
  );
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
      deps.prefs ?? new UserPrefsService(prisma as unknown as PrismaClient);
    this.memberLookup =
      deps.memberLookup ??
      new PrincipalLookupService(prisma as unknown as PrismaClient);
  }

  /**
   * Follows a session for a user. Idempotent: re-following an already-
   * followed session un-mutes it rather than erroring, since the unique
   * constraint on [userEmail, sessionSlug] means there is exactly one row
   * per pair — upsert is the natural fit. When `accountId` is given the
   * account-specific row (unique on [userEmail, accountId, sessionSlug]) is
   * addressed instead; omitted, the legacy [userEmail, sessionSlug] key is used.
   */
  async follow(
    userEmail: string,
    sessionSlug: string,
    accountId?: string,
  ): Promise<SessionFollowRow> {
    return this.prisma.sessionFollow.upsert({
      where: accountId
        ? {
            userEmail_accountId_sessionSlug: {
              userEmail,
              accountId,
              sessionSlug,
            },
          }
        : { userEmail_sessionSlug: { userEmail, sessionSlug } },
      create: accountId
        ? { userEmail, sessionSlug, accountId }
        : { userEmail, sessionSlug },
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
   * idempotent here too. When `accountId` is given, that account's rows and
   * any legacy row with no account are deleted — the legacy row still counts
   * as following the account's session (isFollowingSession and the sweeper
   * both match it), so leaving it would make the unfollow a no-op. When
   * `accountId` is omitted, only the legacy row with no account is deleted.
   * Either way, other accounts' rows for the same slug are untouched — a
   * caller that means a specific account must name it.
   */
  async unfollow(
    userEmail: string,
    sessionSlug: string,
    accountId?: string,
  ): Promise<void> {
    const where: UnfollowWhere = accountId
      ? {
          userEmail,
          sessionSlug,
          OR: [{ accountId }, { accountId: null }],
        }
      : { userEmail, sessionSlug, accountId: null };
    await Promise.all([
      this.prisma.sessionFollow.deleteMany({ where }),
      this.prisma.sessionAlertState.deleteMany({ where }),
    ]);
  }

  /**
   * All sessions a user currently follows (muted or not). When `accountId` is
   * given, only that account's follows are returned.
   */
  async listByUser(
    userEmail: string,
    accountId?: string,
  ): Promise<SessionFollowRow[]> {
    return this.prisma.sessionFollow.findMany({
      where: accountId ? { userEmail, accountId } : { userEmail },
    });
  }

  /**
   * Returns the user's notification prefs, creating a default-valued row on
   * first call. The email is resolved to its AccountMember id; a user with no
   * member record gets `null` and nothing is created. Creation is an upsert
   * with an empty patch (inside UserPrefsService), so a concurrent
   * first call from two requests can't race into a duplicate-key error.
   */
  async getOrCreatePrefs(userEmail: string): Promise<UserPrefsRow | null> {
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
  ): Promise<UserPrefsRow | null> {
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
  ): Promise<UserPrefsRow | null> {
    return (
      (await this.prefs.getByMemberId(memberId)) ??
      this.prefs.upsertByMemberId(memberId, {})
    );
  }
}
