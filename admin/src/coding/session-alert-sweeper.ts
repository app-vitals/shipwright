/**
 * admin/src/coding/session-alert-sweeper.ts
 *
 * SessionAlertSweeper — the admin service's first background loop (SESH-7.4).
 * Every tick it:
 *
 *   1. Fetches the task-store's `waiting` and `closed` sessions (injected
 *      fetcher — the sessions live in the task-store service, not admin's DB).
 *   2. Materializes auto-follows for users with `autoFollowSessions = true`
 *      who can see a waiting session, don't already have a SessionFollow row,
 *      and whose auto-follow boundary — `autoFollowSince`, else the prefs row's
 *      `createdAt` — predates the session.
 *   3. Sends one `immediate` push the first time a follower is alerted about a
 *      waiting session, and at most one `reminder` per later local day once
 *      that user's `reminderHourLocal` has passed.
 *   4. Sends one `completed` push per follower of a closed session, then deletes
 *      that pair's SessionFollow + SessionAlertState rows so it never fires again.
 *   5. Prunes the SessionAlertState row of any follower who has lost visibility
 *      of the session (membership revoked / repo removed) — and sends them
 *      nothing.
 *
 * Structure mirrors the platform chat service's stall-reaper: an injected Clock, a per-row
 * try/catch so one bad session or follower can never abort the sweep, a
 * counted return value, and registration via `setInterval` in main.ts (NEVER
 * inside an app factory, which must stay side-effect-free).
 *
 * Re-entrancy note — unlike the stall reaper (whose sweep is idempotent and
 * therefore safe to run concurrently), this sweeper's dedup is a read-then-
 * write straddling network I/O: `sessionAlertState.findMany()` →
 * `pushService.notifySession()` → `stampAlertState()`. Two overlapping ticks
 * would both observe `lastAlertedAt = null` and both push, so `tick()` carries
 * an in-flight guard and returns an all-zero result rather than starting a
 * second concurrent sweep. (That guard is per-process; running more than one
 * admin replica needs a shared lock, which this task does not introduce.)
 *
 * Dedup design note — SessionAlertState carries exactly one nullable
 * `lastAlertedAt` column and deliberately has no "kind" column (see
 * admin/prisma/schema/). So the alert kind is *derived* rather than
 * stored: a null/absent `lastAlertedAt` means "never alerted" → immediate;
 * otherwise a reminder is due only once the local calendar day has advanced
 * past the day of `lastAlertedAt` AND the local hour has reached the user's
 * `reminderHourLocal`. Stamping `lastAlertedAt = now` after every send is what
 * makes "exactly one push per user per session per day" fall out for free, with
 * no migration needed.
 *
 * Known limitation: an explicit unfollow deletes the SessionFollow row
 * outright (SessionFollowService.unfollow), leaving no tombstone, so a user
 * with `autoFollowSessions = true` will be re-auto-followed on the next tick.
 * Distinguishing "never followed" from "explicitly unfollowed" needs a schema
 * column that doesn't exist yet; users who don't want that today turn
 * `autoFollowSessions` off.
 */

import type { CallerScopeResolver } from "@app-vitals/agent-admin/caller-scope";
import { type Clock, SystemClock } from "@app-vitals/agent-admin/clock";
import {
  type PrincipalLookupResult,
  PrincipalLookupService,
} from "@app-vitals/agent-admin/principal-lookup";
import type { PrismaClient } from "@app-vitals/agent-admin/prisma/client/client.ts";
import {
  type PushDetailLevel,
  resolveDetailLevel,
} from "@app-vitals/agent-admin/push-content";
import type { PushService } from "@app-vitals/agent-admin/push-service";
import type {
  SessionFollowRow,
  UserPrefsRow,
} from "./session-follow-service.ts";
import {
  accountIdFromCallerScope,
  agentIdScopeFromCallerScope,
  isSessionVisible,
  type VisibilityScope,
  visibleAgentIdsFor,
} from "./session-scope.ts";

// ─── Types ──────────────────────────────────────────────────────────────────

/** A SessionAlertState row (admin/prisma/schema/). */
export interface SessionAlertStateRow {
  id: string;
  userEmail: string;
  /** Null on legacy rows not yet scoped to an account. */
  accountId?: string | null;
  sessionSlug: string;
  lastAlertedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Follow/alert rows of one session: its slug, narrowed to the session's
 * account (plus legacy rows with no account yet) when it has one — the same
 * slug in two accounts is two sessions.
 */
export interface SessionRowsWhere {
  sessionSlug: string;
  OR?: Array<{ accountId: string | null }>;
}

/** Unique key of a follow/alert row: account-keyed when the session has an account. */
export type UserSessionKey =
  | { userEmail_sessionSlug: { userEmail: string; sessionSlug: string } }
  | {
      userEmail_accountId_sessionSlug: {
        userEmail: string;
        accountId: string;
        sessionSlug: string;
      };
    };

function sessionRowsWhere(session: SessionForAlert): SessionRowsWhere {
  return session.accountId
    ? {
        sessionSlug: session.slug,
        OR: [{ accountId: session.accountId }, { accountId: null }],
      }
    : { sessionSlug: session.slug };
}

function userSessionKey(
  userEmail: string,
  session: SessionForAlert,
): UserSessionKey {
  return session.accountId
    ? {
        userEmail_accountId_sessionSlug: {
          userEmail,
          accountId: session.accountId,
          sessionSlug: session.slug,
        },
      }
    : { userEmail_sessionSlug: { userEmail, sessionSlug: session.slug } };
}

/**
 * One row per user: an account-keyed row wins over a legacy (no account) row
 * for the same user, so a follower is alerted once per session.
 */
function preferAccountRows<
  T extends { userEmail: string; accountId?: string | null },
>(rows: T[]): T[] {
  const byEmail = new Map<string, T>();
  for (const row of rows) {
    const existing = byEmail.get(row.userEmail);
    if (!existing || (!existing.accountId && row.accountId)) {
      byEmail.set(row.userEmail, row);
    }
  }
  return [...byEmail.values()];
}

/**
 * The narrow slice of PrismaClient this sweeper touches — same *PrismaLike
 * pattern as push-service.ts / session-follow-service.ts, so tests inject a
 * plain object double instead of a real client.
 */
export interface SessionAlertPrismaLike {
  sessionFollow: {
    findMany(args: { where: SessionRowsWhere }): Promise<SessionFollowRow[]>;
    upsert(args: {
      where: UserSessionKey;
      create: { userEmail: string; sessionSlug: string; accountId?: string };
      update: Record<string, never>;
    }): Promise<SessionFollowRow>;
    deleteMany(args: {
      where: {
        userEmail: string;
        sessionSlug: string;
        accountId?: string | null;
      };
    }): Promise<{ count: number }>;
  };
  sessionAlertState: {
    findMany(args: {
      where: SessionRowsWhere;
    }): Promise<SessionAlertStateRow[]>;
    upsert(args: {
      where: UserSessionKey;
      create: {
        userEmail: string;
        sessionSlug: string;
        accountId?: string;
        lastAlertedAt: Date;
      };
      update: { lastAlertedAt: Date };
    }): Promise<SessionAlertStateRow>;
    deleteMany(args: {
      where: {
        userEmail: string;
        sessionSlug: string;
        accountId?: string | null;
      };
    }): Promise<{ count: number }>;
  };
  /**
   * Read directly (not via UserPrefsService) because the sweeper
   * needs every row, including opted-out ones, for their reminder hour.
   * Rows are keyed by `memberId`; the table's email column is never read.
   */
  userPrefs: { findMany(): Promise<UserPrefsRow[]> };
}

/** The one PrincipalLookupService method the sweeper calls. */
interface PrincipalResolver {
  resolveMany(ids: string[]): Promise<PrincipalLookupResult>;
}

/**
 * The fields of a task-store Session (task-store/src/openapi-schemas.ts's
 * SessionSchema) the sweeper actually needs. Declared locally rather than
 * imported so admin keeps no compile-time dependency on the task-store package.
 */
export interface SessionForAlert {
  slug: string;
  title?: string | null;
  agentIds: string[];
  repos: string[];
  /** The session's account (SSP-6.7); account users see only their own. */
  accountId?: string;
  /**
   * ISO timestamps the auto-follow opt-in boundary is measured against —
   * `waitingSince` when the task-store has one, `createdAt` otherwise. Both
   * optional so a caller (or fixture) that omits them simply opts out of the
   * boundary check rather than being rejected.
   */
  waitingSince?: string | null;
  createdAt?: string | null;
}

/** Per-tick counters, also the value `tick()` resolves to. */
interface SessionAlertSweepResult {
  immediate: number;
  reminders: number;
  completions: number;
  pruned: number;
}

/**
 * The one method of AgentMemberService the sweeper calls, narrowed to the one
 * field it reads off each row. Structural (rather than
 * `Pick<AgentMemberService, "listByEmail">`) for the same reason
 * session-scope.ts declares its own MembershipForScope: the real service
 * satisfies it, and test doubles don't have to fabricate a full AgentMember.
 */
interface MembershipLookup {
  listByEmail(email: string): Promise<Array<{ agentId: string }>>;
}

/** Likewise for AgentService.listByIds — only `repos` is read. */
interface AgentReposLookup {
  listByIds(ids: string[]): Promise<Array<{ repos?: string[] }>>;
}

interface SessionAlertSweeperDeps {
  prisma: SessionAlertPrismaLike;
  pushService: Pick<PushService, "notifySession">;
  /**
   * Resolves prefs memberIds to emails in one batch per sweep. Defaults to a
   * PrincipalLookupService over `prisma` (the real client in production).
   */
  principalLookup?: PrincipalResolver;
  agentMemberService: MembershipLookup;
  agentService: AgentReposLookup;
  /**
   * Account-aware caller-scope resolver (SSP-2.1/SSP-6.8) — the same one the
   * admin UI uses. When given, an account user's alerts cover exactly their
   * account's sessions. Absent → the AgentMember-only rule.
   */
  callerScopeResolver?: CallerScopeResolver;
  /**
   * Fetches the task-store sessions in the given state. Injected (rather than
   * calling fetch() in here) so tests use a plain async function and never
   * touch global.fetch.
   */
  fetchSessions: (state: "waiting" | "closed") => Promise<SessionForAlert[]>;
  clock?: Clock;
  /** Deployment-default IANA timezone, used for users with no saved timezone. */
  timezone?: string;
  /**
   * Per-call detail ceiling handed to PushService.notifySession. Typed
   * `| string` because main.ts threads the raw
   * `SHIPWRIGHT_ADMIN_PUSH_MAX_DETAIL` env value straight through (exactly as
   * PushService receives it); the constructor normalizes it.
   */
  detailLevel?: PushDetailLevel | string;
  /**
   * The operator allowlist (`SHIPWRIGHT_ADMIN_ALLOWED_EMAILS`). A follower on
   * it can see every session, exactly as the Sessions tab and the Follow
   * button already treat them, so their alerts never depend on holding an
   * `AgentMember` row. Optional: omitted means "nobody is an admin here".
   */
  adminAllowedEmails?: string[];
  /**
   * Line logger for per-follower outcomes (a push sent, a follower skipped
   * for visibility). Injected so tests can assert on it without touching
   * `console`; defaults to `console.log`.
   */
  log?: (line: string) => void;
}

/** Matches UserNotificationPrefs.reminderHourLocal's schema default. */
const DEFAULT_REMINDER_HOUR_LOCAL = 9;

/** Matches admin-ui-pages.ts's default for the same SHIPWRIGHT_ADMIN_TZ concept. */
const DEFAULT_ALERT_TIMEZONE = "America/Los_Angeles";

// ─── Pure helpers ───────────────────────────────────────────────────────────

/**
 * The `YYYY-MM-DD` local calendar date of `date` in `timezone`. Two timestamps
 * sharing a key fall on the same local day, which is the whole dedup rule for
 * daily reminders. `en-CA` is the locale whose short date format is already
 * ISO-ordered, so no part re-assembly is needed.
 */
export function localDateKey(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/**
 * The local hour-of-day (0–23) of `date` in `timezone`. The `% 24` normalizes
 * the "24" some ICU builds emit for midnight under `hour12: false`.
 */
export function localHour(date: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const raw = parts.find((part) => part.type === "hour")?.value ?? "0";
  return (Number.parseInt(raw, 10) || 0) % 24;
}

/**
 * Decide which alert (if any) a waiting-session follower is due, given only
 * the single `lastAlertedAt` timestamp the schema stores:
 *
 *   - never alerted            → "immediate"
 *   - alerted earlier today    → null (already covered this local day)
 *   - alerted on an earlier day, local hour >= reminderHourLocal → "reminder"
 *   - alerted on an earlier day, but too early in the day        → null
 */
export function resolveWaitingAlertKind(
  lastAlertedAt: Date | null,
  now: Date,
  reminderHourLocal: number,
  timezone: string,
): "immediate" | "reminder" | null {
  if (!lastAlertedAt) return "immediate";
  if (localDateKey(lastAlertedAt, timezone) === localDateKey(now, timezone)) {
    return null;
  }
  return localHour(now, timezone) >= reminderHourLocal ? "reminder" : null;
}

/**
 * Whether `session` was already waiting before a user's auto-follow opt-in,
 * i.e. whether auto-follow should skip it as pre-opt-in backlog.
 *
 * Returns `false` (don't skip) whenever the question can't be answered:
 * `since` is null (no prefs row at all — such a user is never in
 * `autoFollowEmails` to begin with), or the task-store gave us no usable
 * timestamp. Erring toward following preserves the pre-existing behavior for
 * those cases rather than silently dropping follows on unparseable input.
 */
export function startedWaitingBefore(
  session: SessionForAlert,
  since: Date | null,
): boolean {
  if (!since) return false;
  const startedAt = session.waitingSince ?? session.createdAt;
  if (!startedAt) return false;
  const ts = new Date(startedAt).getTime();
  if (Number.isNaN(ts)) return false;
  return ts < since.getTime();
}

/**
 * The auto-follow boundary for a user: the moment from which auto-follow
 * applies. `autoFollowSince` when the user explicitly toggled auto-follow on;
 * otherwise the prefs row's own `createdAt`.
 *
 * The `createdAt` fallback matters because `autoFollowSessions` defaults to
 * true and a prefs row is created merely by loading the settings page — so
 * most rows are never explicitly stamped. Treating those as "no boundary"
 * would let the first sweep after the row appears back-follow (and immediately
 * push) the entire pre-existing waiting backlog. The row's creation is the
 * earliest moment auto-follow can meaningfully be "on" for that user, so it is
 * the correct implicit boundary. Rows that predate the sweeper are stamped
 * once by the 20260911000000_backfill_auto_follow_since migration, which pins
 * their boundary at deploy time rather than at row creation.
 */
export function autoFollowBoundary(
  prefs: Pick<UserPrefsRow, "autoFollowSince" | "createdAt"> | undefined,
): Date | null {
  if (!prefs) return null;
  return prefs.autoFollowSince ?? prefs.createdAt;
}

// ─── Sweeper ────────────────────────────────────────────────────────────────

export class SessionAlertSweeper {
  private readonly clock: Clock;
  private readonly timezone: string;
  private readonly detailLevel: PushDetailLevel;
  /** True while a sweep is running — see the re-entrancy note in the header. */
  private sweeping = false;

  private readonly adminEmails: ReadonlySet<string>;
  private readonly principalLookup: PrincipalResolver;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: SessionAlertSweeperDeps) {
    this.clock = deps.clock ?? SystemClock();
    this.timezone = deps.timezone ?? DEFAULT_ALERT_TIMEZONE;
    this.adminEmails = new Set(
      (deps.adminAllowedEmails ?? []).map((email) => email.toLowerCase()),
    );
    this.principalLookup =
      deps.principalLookup ??
      new PrincipalLookupService(deps.prisma as unknown as PrismaClient);
    this.log = deps.log ?? ((line) => console.log(line));
    // `detailLevel` may be an unvalidated env string. resolveDetailLevel with
    // the most permissive opt-in returns the ceiling itself when it's a valid
    // level and DEFAULT_MAX_DETAIL ("title") when it's unset or garbage — the
    // same fallback PushService applies internally.
    this.detailLevel = resolveDetailLevel(deps.detailLevel, "preview");
  }

  /**
   * One sweep. Never throws: input-gathering failures short-circuit to an
   * all-zero result (sending nothing), and every per-session / per-follower
   * step is individually try/caught so one bad row can't abort the rest.
   *
   * Not re-entrant by design: if a previous sweep is still in flight (a slow
   * task-store fetch under a short `SHIPWRIGHT_ADMIN_SESSION_ALERT_INTERVAL_MS`
   * is the realistic trigger), this call returns all-zero immediately rather
   * than racing it. Skipping is safe — the next tick picks up whatever the
   * in-flight sweep leaves behind.
   */
  async tick(): Promise<SessionAlertSweepResult> {
    if (this.sweeping) {
      console.warn(
        "[session-alert-sweeper] previous tick still in flight — skipping",
      );
      return { immediate: 0, reminders: 0, completions: 0, pruned: 0 };
    }
    this.sweeping = true;
    try {
      return await this.sweep();
    } finally {
      this.sweeping = false;
    }
  }

  private async sweep(): Promise<SessionAlertSweepResult> {
    const result: SessionAlertSweepResult = {
      immediate: 0,
      reminders: 0,
      completions: 0,
      pruned: 0,
    };

    let waiting: SessionForAlert[];
    let closed: SessionForAlert[];
    let prefsByEmail: Map<string, UserPrefsRow>;
    try {
      // Gathered together because none of them is optional: without the
      // session lists there is nothing to sweep, and without prefs we cannot
      // honor auto-follow or per-user reminder hours. Any failure here means
      // the tick does nothing at all rather than acting on partial inputs.
      let prefs: UserPrefsRow[];
      [waiting, closed, prefs] = await Promise.all([
        this.deps.fetchSessions("waiting"),
        this.deps.fetchSessions("closed"),
        this.deps.prisma.userPrefs.findMany(),
      ]);
      prefsByEmail = await this.keyPrefsByEmail(prefs);
    } catch (err) {
      console.error("[session-alert-sweeper] input fetch failed:", err);
      return result;
    }

    const autoFollowEmails = [...prefsByEmail]
      .filter(([, row]) => row.autoFollowSessions)
      .map(([email]) => email);
    // One membership/repo resolution per email per tick, not per session.
    const scopeCache = new Map<string, VisibilityScope>();
    const now = this.clock.now();

    for (const session of waiting) {
      try {
        await this.sweepWaitingSession(session, {
          now,
          result,
          prefsByEmail,
          autoFollowEmails,
          scopeCache,
        });
      } catch (err) {
        console.error(
          `[session-alert-sweeper] waiting session ${session.slug} failed:`,
          err,
        );
      }
    }

    for (const session of closed) {
      try {
        await this.sweepClosedSession(session, { result, scopeCache });
      } catch (err) {
        console.error(
          `[session-alert-sweeper] closed session ${session.slug} failed:`,
          err,
        );
      }
    }

    const sent = result.immediate + result.reminders + result.completions;
    if (sent > 0 || result.pruned > 0) {
      console.log(
        `[session-alert-sweeper] immediate=${result.immediate} reminders=${result.reminders} completions=${result.completions} pruned=${result.pruned}`,
      );
    }

    return result;
  }

  /**
   * Keys the member-keyed prefs rows by their member's email — the follow and
   * alert-state rows (and push delivery) still speak email. One batch
   * `resolveMany` call covers every row; rows without a memberId, or whose
   * member no longer resolves to a user, are skipped.
   */
  private async keyPrefsByEmail(
    prefs: UserPrefsRow[],
  ): Promise<Map<string, UserPrefsRow>> {
    const memberIds = prefs.flatMap((row) =>
      row.memberId ? [row.memberId] : [],
    );
    const { principals } = await this.principalLookup.resolveMany(memberIds);
    const emailByMemberId = new Map<string, string>();
    for (const principal of principals) {
      if (principal.type === "user" && principal.email) {
        emailByMemberId.set(principal.id, principal.email);
      }
    }
    const byEmail = new Map<string, UserPrefsRow>();
    for (const row of prefs) {
      const email = row.memberId
        ? emailByMemberId.get(row.memberId)
        : undefined;
      if (email) byEmail.set(email, row);
    }
    return byEmail;
  }

  // ─── Waiting sessions ─────────────────────────────────────────────────────

  private async sweepWaitingSession(
    session: SessionForAlert,
    ctx: {
      now: Date;
      result: SessionAlertSweepResult;
      prefsByEmail: Map<string, UserPrefsRow>;
      autoFollowEmails: string[];
      scopeCache: Map<string, VisibilityScope>;
    },
  ): Promise<void> {
    const [followRows, alertRows] = await Promise.all([
      this.deps.prisma.sessionFollow.findMany({
        where: sessionRowsWhere(session),
      }),
      this.deps.prisma.sessionAlertState.findMany({
        where: sessionRowsWhere(session),
      }),
    ]);

    const alertByEmail = new Map(
      preferAccountRows(alertRows).map((row) => [row.userEmail, row]),
    );
    const followers = preferAccountRows(followRows).map((row) => ({
      userEmail: row.userEmail,
      muted: row.muted,
    }));
    const followedEmails = new Set(followers.map((f) => f.userEmail));

    // Materialize auto-follows for users who can see this session.
    for (const userEmail of ctx.autoFollowEmails) {
      if (followedEmails.has(userEmail)) continue;
      // Opt-in boundary: a user is never retro-followed onto sessions that
      // were already waiting before auto-follow started applying to them —
      // `autoFollowSince` if they explicitly toggled it on, else their prefs
      // row's `createdAt` (see autoFollowBoundary). Every auto-follow user has
      // a boundary, so no cohort gets the whole backlog pushed at once.
      if (
        startedWaitingBefore(
          session,
          autoFollowBoundary(ctx.prefsByEmail.get(userEmail)),
        )
      ) {
        continue;
      }
      try {
        if (!(await this.canSee(userEmail, session, ctx.scopeCache))) continue;
        await this.deps.prisma.sessionFollow.upsert({
          where: userSessionKey(userEmail, session),
          create: {
            userEmail,
            sessionSlug: session.slug,
            ...(session.accountId ? { accountId: session.accountId } : {}),
          },
          update: {},
        });
        followers.push({ userEmail, muted: false });
        followedEmails.add(userEmail);
      } catch (err) {
        console.error(
          `[session-alert-sweeper] auto-follow ${userEmail} → ${session.slug} failed:`,
          err,
        );
      }
    }

    for (const follower of followers) {
      try {
        if (
          !(await this.isVisibleOrPrune(
            follower.userEmail,
            session,
            ctx.result,
            ctx.scopeCache,
          ))
        ) {
          continue;
        }
        // Muted means "I still follow this, just don't ping me" — no push and
        // no lastAlertedAt stamp, so un-muting later still yields an immediate.
        if (follower.muted) continue;

        const userPrefs = ctx.prefsByEmail.get(follower.userEmail);
        const reminderHour =
          userPrefs?.reminderHourLocal ?? DEFAULT_REMINDER_HOUR_LOCAL;
        // The reminder hour and the local-day boundary are both evaluated in
        // the user's own timezone, else the deployment default.
        const userTimezone = userPrefs?.timezone || this.timezone;
        const kind = resolveWaitingAlertKind(
          alertByEmail.get(follower.userEmail)?.lastAlertedAt ?? null,
          ctx.now,
          reminderHour,
          userTimezone,
        );
        if (!kind) continue;

        const sent = await this.deps.pushService.notifySession(
          {
            slug: session.slug,
            title: session.title,
            emails: [follower.userEmail],
          },
          this.detailLevel,
          kind,
        );
        // `delivered: 0` with no error is the "followed, but never enabled
        // push on any device" case — worth a line, since nothing else says so.
        this.log(
          `[session-alert-sweeper] ${kind} → ${follower.userEmail} for ${session.slug}: delivered=${sent.delivered} pruned=${sent.pruned}`,
        );
        await this.stampAlertState(follower.userEmail, session, ctx.now);
        if (kind === "immediate") ctx.result.immediate++;
        else ctx.result.reminders++;
      } catch (err) {
        console.error(
          `[session-alert-sweeper] alert ${follower.userEmail} → ${session.slug} failed:`,
          err,
        );
      }
    }
  }

  // ─── Closed sessions ──────────────────────────────────────────────────────

  private async sweepClosedSession(
    session: SessionForAlert,
    ctx: {
      result: SessionAlertSweepResult;
      scopeCache: Map<string, VisibilityScope>;
    },
  ): Promise<void> {
    // No auto-follow materialization here: a user who never followed a session
    // has no reason to learn it finished.
    const followRows = await this.deps.prisma.sessionFollow.findMany({
      where: sessionRowsWhere(session),
    });

    for (const follower of preferAccountRows(followRows)) {
      try {
        if (
          !(await this.isVisibleOrPrune(
            follower.userEmail,
            session,
            ctx.result,
            ctx.scopeCache,
          ))
        ) {
          continue;
        }
        if (!follower.muted) {
          await this.deps.pushService.notifySession(
            {
              slug: session.slug,
              title: session.title,
              emails: [follower.userEmail],
            },
            this.detailLevel,
            "completed",
          );
          ctx.result.completions++;
        }
        // Terminal cleanup: the session is closed, so the follow and its alert
        // state are dead weight — and removing them is what guarantees no
        // further pushes on subsequent ticks.
        // An account session clears the account's row and any legacy row (no
        // account) for the same slug; the other accounts' rows are untouched.
        const accountKeys: Array<string | null | undefined> = session.accountId
          ? [session.accountId, null]
          : [undefined];
        const where = (accountId: string | null | undefined) => ({
          userEmail: follower.userEmail,
          sessionSlug: session.slug,
          ...(accountId === undefined ? {} : { accountId }),
        });
        await Promise.all(
          accountKeys.flatMap((accountId) => [
            this.deps.prisma.sessionFollow.deleteMany({
              where: where(accountId),
            }),
            this.deps.prisma.sessionAlertState.deleteMany({
              where: where(accountId),
            }),
          ]),
        );
      } catch (err) {
        console.error(
          `[session-alert-sweeper] completion ${follower.userEmail} → ${session.slug} failed:`,
          err,
        );
      }
    }
  }

  // ─── Shared steps ─────────────────────────────────────────────────────────

  private async stampAlertState(
    userEmail: string,
    session: SessionForAlert,
    now: Date,
  ): Promise<void> {
    await this.deps.prisma.sessionAlertState.upsert({
      where: userSessionKey(userEmail, session),
      create: {
        userEmail,
        sessionSlug: session.slug,
        ...(session.accountId ? { accountId: session.accountId } : {}),
        lastAlertedAt: now,
      },
      update: { lastAlertedAt: now },
    });
  }

  /** Deletes a stale alert-state row, returning how many rows went away. */
  private async pruneAlertState(
    userEmail: string,
    session: SessionForAlert,
  ): Promise<number> {
    // An account session prunes the account's row and any legacy row (no
    // account) for the slug — the same pair the completion cleanup deletes.
    const accountKeys: Array<string | null | undefined> = session.accountId
      ? [session.accountId, null]
      : [undefined];
    const counts = await Promise.all(
      accountKeys.map((accountId) =>
        this.deps.prisma.sessionAlertState.deleteMany({
          where: {
            userEmail,
            sessionSlug: session.slug,
            ...(accountId === undefined ? {} : { accountId }),
          },
        }),
      ),
    );
    return counts.reduce((sum, { count }) => sum + count, 0);
  }

  /**
   * The shared guard both sweep loops open with: if `userEmail` can no longer
   * see `session`, prune their stale alert-state row (counting it in
   * `result.pruned`) and report `false` so the caller sends nothing; otherwise
   * report `true` so the caller proceeds.
   */
  private async isVisibleOrPrune(
    userEmail: string,
    session: SessionForAlert,
    result: SessionAlertSweepResult,
    cache: Map<string, VisibilityScope>,
  ): Promise<boolean> {
    if (await this.canSee(userEmail, session, cache)) return true;
    // Alert-state rows are keyed by account + slug, so this prunes only the
    // rows belonging to this session (its account's row plus any legacy row);
    // a same-slug session in another account keeps its own dedup stamp.
    result.pruned += await this.pruneAlertState(userEmail, session);
    return false;
  }

  /**
   * Whether `userEmail` can still see `session` — the same rule the Sessions
   * tab and admin-ui-session-follow.ts's memberCanSeeSession() apply: an
   * email on the operator allowlist sees everything, anyone else sees the
   * sessions their `AgentMember` rows cover. The allowlist fast path matters:
   * without it an operator who holds no memberships (the common case — the
   * allowlist *is* their access) could follow a session in the UI and never
   * receive a single push, with nothing logged.
   */
  private async canSee(
    userEmail: string,
    session: SessionForAlert,
    cache: Map<string, VisibilityScope>,
  ): Promise<boolean> {
    const scope = await this.scopeFor(userEmail, cache);
    const visible = isSessionVisible(session, scope);
    if (!visible) {
      this.log(
        `[session-alert-sweeper] skip ${userEmail} for ${session.slug}: not visible (no admin allowlist entry or agent membership covers it)`,
      );
    }
    return visible;
  }

  private async scopeFor(
    userEmail: string,
    cache: Map<string, VisibilityScope>,
  ): Promise<VisibilityScope> {
    const key = userEmail.toLowerCase();
    const cached = cache.get(key);
    if (cached) return cached;

    const isAdmin = this.adminEmails.has(key);
    if (this.deps.callerScopeResolver) {
      const callerScope = await this.deps.callerScopeResolver(key, isAdmin);
      const accountId = accountIdFromCallerScope(callerScope);
      const agentIds = agentIdScopeFromCallerScope(callerScope);
      // A member sees sessions by repo only, within their account (same rule
      // as the Sessions list); other account users are account-wide.
      const isMember =
        callerScope.kind === "scoped" && callerScope.role === "member";
      const agents =
        (accountId !== null && !isMember) ||
        agentIds === "all" ||
        agentIds.length === 0
          ? []
          : await this.deps.agentService.listByIds(agentIds);
      const scope: VisibilityScope = {
        agentIds,
        repos: agents.flatMap((agent) => agent.repos ?? []),
        accountId,
        ...(isMember ? { repoOnly: true } : {}),
      };
      cache.set(key, scope);
      return scope;
    }
    const memberships = isAdmin
      ? []
      : await this.deps.agentMemberService.listByEmail(key);
    const agentIds = visibleAgentIdsFor(isAdmin, memberships);
    const agents =
      memberships.length === 0
        ? []
        : await this.deps.agentService.listByIds(
            memberships.map((membership) => membership.agentId),
          );
    const scope: VisibilityScope = {
      agentIds,
      repos: agents.flatMap((agent) => agent.repos ?? []),
    };
    cache.set(key, scope);
    return scope;
  }
}
