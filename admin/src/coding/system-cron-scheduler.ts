/**
 * admin/src/coding/system-cron-scheduler.ts
 * The system-cron scheduler (SCR-1.3): the admin background pass that turns
 * the task-store's system-cron definitions into fired slots.
 *
 * Each tick:
 *   1. GET /system-crons?enabled=true.
 *   2. Per definition: read its last claimed slot (GET .../last-trigger) and
 *      compute the due slots strictly after the baseline and at or before
 *      now (system-cron-schedule.ts). Only the LATEST due slot is fired:
 *      earlier missed slots are skipped, not replayed, so an outage or a
 *      schedule edit (weekly to daily) yields one fire, not a burst. The
 *      claimed latest slot becomes the next baseline, so the following tick
 *      computes no due slots.
 *      baseline = max(last claimed slot, enabledAt):
 *        - never fired → the enable time, so enabling never fires a backlog
 *          and the first fire is the first slot after enabling;
 *        - re-enabled after a disabled stretch → slots from while it was
 *          disabled aren't replayed;
 *        - otherwise the last claimed slot, so after the admin was down only
 *          the latest missed slot is fired.
 *      enabledAt is null only for rows predating it; updatedAt stands in.
 *   3. Due definitions are grouped by their accountId (CRS-2.2); each
 *      account's repos are resolved ONCE per tick by the shared resolver
 *      (system-cron-repo-source.ts): the platform's lookup App listing
 *      (AdminPlatformServices.githubLookup.listRepositories(accountId)) when
 *      configured, otherwise the repos of the account's loop-enabled agents
 *      (no lookup App needed; archived repos are not filtered in that mode,
 *      'all' fires on every covered repo re-read each tick, 'selected' on the
 *      saved list narrowed to covered repos). With the lookup App the listing
 *      is cache-backed and per-account
 *      failures are tolerated: a never-synced lookup (syncing, no repos) or a
 *      rejected listing skips that account only (logged, nothing recorded);
 *      a stale snapshot is used with its age logged. A lookup problem never
 *      rejects the tick or blocks other accounts. Archived repos are
 *      dropped. The listing is then narrowed to repos covered by a
 *      loop-enabled agent in the same account (deps.coveredRepos, once per
 *      account per tick); a coverage error is logged with the account id and
 *      skips that account's definitions only. An empty narrowed set still
 *      fires, claiming the slot with taskCount 0 so agents added later cause
 *      no backlog.
 *      The tick status is 'fired' unless EVERY due definition was skipped
 *      (skipped-unconfigured).
 *   4. POST /system-crons/:id/fire {scheduledFor, repos} for that slot. The
 *      task-store claims each (id, scheduledFor) exactly once and rolls a
 *      failed fire back, so N admin replicas firing the same slot create one
 *      task set and a failed fire records no trigger; the next tick retries
 *      from the same baseline.
 *
 * A tick never overlaps itself in one process (a slow fire can outlast
 * the 60s interval); overlap across replicas is harmless (see 4).
 *
 * Dependency-free apart from type imports, so task-store's integration suite
 * can drive it against the real task-store app in-process.
 */

import type { Clock } from "@app-vitals/agent-admin/services";
import {
  CoverageResolutionError,
  resolveAccountRepos,
  resolveCronScope,
} from "./system-cron-repo-source.ts";
import { dueSlots, parseCronSchedule } from "./system-cron-schedule.ts";

export const SYSTEM_CRON_SCHEDULER_INTERVAL_MS = 60_000;
export const SYSTEM_CRON_SCHEDULER_LOG_PREFIX = "[system-cron-scheduler]";

/** The definition fields the scheduler reads (GET /system-crons). */
export interface SystemCronDefinitionView {
  id: string;
  schedule: string;
  timezone: string;
  enabled: boolean;
  enabledAt: string | null;
  updatedAt: string;
  /** CRS-2.2 — owning account; absent/null → the deployment-wide listing. */
  accountId?: string | null;
  /** CRS-1.1 — optional so older task-store responses still parse. */
  repoScope?: "all" | "selected";
  repos?: string[];
}

/** The task-store's system-cron surface the scheduler drives. */
export interface SystemCronStore {
  listEnabled(): Promise<SystemCronDefinitionView[]>;
  /** Max claimed slot (ISO), or null when the definition never fired. */
  lastTrigger(id: string, accountId: string): Promise<string | null>;
  fire(
    id: string,
    accountId: string,
    scheduledFor: string,
    repos: string[],
  ): Promise<{ claimed: boolean; taskIds: string[] }>;
}

/**
 * Structural match for @app-vitals/agent-admin's GithubLookupService
 * (AdminPlatformServices.githubLookup, 1.40.0+).
 */
export interface LookupRepositoryLister {
  listRepositories(accountId?: string | null): Promise<{
    configured: boolean;
    repos: { fullName: string; archived: boolean }[];
    /** Cache state; absent on older platform versions (treated as ready). */
    syncState?: "syncing" | "ready" | "stale" | "failed";
    fetchedAt?: string | number | Date | null;
  }>;
}

export interface SystemCronFire {
  cronId: string;
  scheduledFor: string;
  claimed: boolean;
  taskCount: number;
}

export interface SystemCronTickResult {
  status:
    | "busy"
    | "idle"
    | "skipped-unconfigured"
    | "skipped-no-repos" // retained for callers; no longer produced
    | "fired";
  fired: SystemCronFire[];
  errors: { cronId: string; error: string }[];
}

export interface SystemCronSchedulerDeps {
  store: SystemCronStore;
  /** Optional: with no lookup App the account's agent-covered repos are used. */
  lookup?: LookupRepositoryLister;
  /** Repos covered by a loop-enabled agent in the account (2.2). */
  coveredRepos: (accountId: string) => Promise<string[]>;
  clock?: Clock;
  log?: (message: string) => void;
  error?: (message: string, err?: unknown) => void;
}

const P = SYSTEM_CRON_SCHEDULER_LOG_PREFIX;

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Human-readable age of a cache snapshot, "age unknown" when untimed. */
function snapshotAge(
  fetchedAt: string | number | Date | null | undefined,
  now: Date,
): string {
  const t = fetchedAt == null ? NaN : new Date(fetchedAt).getTime();
  if (Number.isNaN(t)) return "age unknown";
  const mins = Math.max(0, Math.round((now.getTime() - t) / 60_000));
  return mins < 60
    ? `${mins}m old`
    : mins < 1440
      ? `${Math.round(mins / 60)}h old`
      : `${Math.round(mins / 1440)}d old`;
}

/** The catch-up baseline: max(last claimed slot, enable time). */
export function catchUpBaseline(
  def: Pick<SystemCronDefinitionView, "enabledAt" | "updatedAt">,
  lastTrigger: string | null,
): Date {
  const enabled = Date.parse(def.enabledAt ?? def.updatedAt);
  const last =
    lastTrigger === null ? Number.NEGATIVE_INFINITY : Date.parse(lastTrigger);
  return new Date(Math.max(enabled, last));
}

export class SystemCronScheduler {
  private readonly clock: Clock;
  private readonly log: (message: string) => void;
  private readonly error: (message: string, err?: unknown) => void;
  private inFlight = false;

  constructor(private readonly deps: SystemCronSchedulerDeps) {
    this.clock = deps.clock ?? { now: () => new Date() };
    this.log = deps.log ?? ((m) => console.log(m));
    this.error = deps.error ?? ((m, e) => console.error(m, e));
  }

  async tick(): Promise<SystemCronTickResult> {
    if (this.inFlight) return { status: "busy", fired: [], errors: [] };
    this.inFlight = true;
    try {
      return await this.run();
    } finally {
      this.inFlight = false;
    }
  }

  private async run(): Promise<SystemCronTickResult> {
    const now = this.clock.now();
    const fired: SystemCronFire[] = [];
    const errors: SystemCronTickResult["errors"] = [];
    const fail = (cronId: string, what: string, err: unknown) => {
      errors.push({ cronId, error: message(err) });
      this.error(`${P} ${cronId}: ${what} failed:`, err);
    };

    const due: {
      id: string;
      accountId: string;
      slots: Date[];
      scope: Pick<SystemCronDefinitionView, "repoScope" | "repos">;
    }[] = [];
    for (const def of await this.deps.store.listEnabled()) {
      if (!def.accountId) {
        this.log(
          `${P} ${def.id}: definition has no accountId; skipping (nothing called)`,
        );
        continue;
      }
      try {
        const spec = parseCronSchedule(def.schedule);
        const last = await this.deps.store.lastTrigger(def.id, def.accountId);
        const slots = dueSlots(
          spec,
          def.timezone,
          catchUpBaseline(def, last),
          now,
        );
        if (slots.length > 0) {
          due.push({
            id: def.id,
            accountId: def.accountId,
            slots,
            scope: { repoScope: def.repoScope, repos: def.repos },
          });
        }
      } catch (err) {
        fail(def.id, "slot computation", err);
      }
    }
    if (due.length === 0) return { status: "idle", fired, errors };

    // One repo source per distinct account (system-cron-repo-source.ts): the
    // lookup App's listing when configured, else the account's agent-covered
    // repos. A problem with one account's lookup is a skip for that account
    // only; it never rejects the tick.
    const listings = new Map<
      string,
      | { unconfigured: true }
      | { coverageError: unknown }
      | { repos: string[]; covered?: Set<string> }
    >();
    for (const { accountId } of due) {
      if (listings.has(accountId)) continue;
      const label = accountId;
      let source: Awaited<ReturnType<typeof resolveAccountRepos>>;
      try {
        source = await resolveAccountRepos(accountId, this.deps);
      } catch (err) {
        if (err instanceof CoverageResolutionError) {
          listings.set(accountId, { coverageError: err.original });
          continue;
        }
        this.log(
          `${P} account ${label}: lookup listing failed (${message(err)}); skipping its definition(s) (nothing recorded)`,
        );
        listings.set(accountId, { unconfigured: true });
        continue;
      }
      if (source.source === "agents") {
        // No lookup App: every covered repo is the account's repo list.
        listings.set(accountId, {
          repos: source.repos,
          covered: new Set(source.repos),
        });
        continue;
      }
      const listing = source.listing;
      if (listing.syncState === "syncing" && listing.repos.length === 0) {
        this.log(
          `${P} account ${label}: lookup has not synced yet; skipping its definition(s) (nothing recorded)`,
        );
        listings.set(accountId, { unconfigured: true });
        continue;
      }
      if (listing.syncState === "stale" || listing.syncState === "failed") {
        this.log(
          `${P} account ${label}: using stale lookup snapshot (${snapshotAge(listing.fetchedAt, now)})`,
        );
      }
      const repos = listing.repos
        .filter((r) => !r.archived)
        .map((r) => r.fullName);
      listings.set(accountId, { repos });
    }

    let skippedUnconfigured = 0;
    for (const { id, accountId, slots, scope } of due) {
      const listing = listings.get(accountId);
      if (!listing || "unconfigured" in listing) {
        skippedUnconfigured++;
        continue;
      }
      if ("coverageError" in listing) {
        fail(id, `account ${accountId} coverage`, listing.coverageError);
        continue;
      }
      // Narrow to repos a loop-enabled agent in this account covers. An empty
      // result still claims the slot (taskCount 0), so agents added later
      // cause no backlog.
      let covered = listing.covered;
      if (!covered) {
        try {
          covered = new Set(await this.deps.coveredRepos(accountId));
        } catch (err) {
          fail(id, `account ${accountId} coverage`, err);
          continue;
        }
        listing.covered = covered;
      }
      // 'selected' → its saved repos intersected with the covered listing;
      // 'all' (or an older task-store response without repoScope) uses every
      // covered repo.
      const repos = resolveCronScope(scope, {
        state: "agents",
        repos: listing.repos
          .filter((r) => covered.has(r))
          .map((fullName) => ({ fullName, archived: false })),
      });
      const scheduledFor = slots[slots.length - 1].toISOString();
      try {
        const res = await this.deps.store.fire(
          id,
          accountId,
          scheduledFor,
          repos,
        );
        fired.push({
          cronId: id,
          scheduledFor,
          claimed: res.claimed,
          taskCount: res.taskIds.length,
        });
        if (res.claimed) {
          this.log(
            `${P} fired ${id} @ ${scheduledFor}: ${res.taskIds.length} task(s)` +
              (slots.length > 1
                ? ` (skipped ${slots.length - 1} earlier missed slot(s))`
                : ""),
          );
        }
      } catch (err) {
        fail(id, `fire @ ${scheduledFor}`, err);
      }
    }
    if (skippedUnconfigured === due.length) {
      return { status: "skipped-unconfigured", fired, errors };
    }
    return { status: "fired", fired, errors };
  }
}

// ─── HTTP store ───────────────────────────────────────────────────────────────

const READ_TIMEOUT_MS = 10_000;
/** A 500-repo fire runs one long transaction on the task-store side. */
const FIRE_TIMEOUT_MS = 120_000;

export interface HttpSystemCronStoreConfig {
  url: string;
  adminToken: string;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

/**
 * The task-store system-cron routes over HTTP, with the admin token.
 * last-trigger and fire carry the definition's ?accountId=; the listing stays
 * deployment-wide (every account's definitions). Any non-2xx throws — including /fire's 409 for a
 * definition disabled mid-tick. A client-side timeout on /fire is safe: if
 * the task-store committed anyway, the next tick's last-trigger read sees it.
 */
export function createHttpSystemCronStore(
  config: HttpSystemCronStoreConfig,
): SystemCronStore {
  const doFetch = config.fetch ?? ((input, init) => fetch(input, init));
  const headers = { Authorization: `Bearer ${config.adminToken}` };
  const base = `${config.url}/system-crons`;

  async function call<T>(
    label: string,
    url: string,
    init: RequestInit,
  ): Promise<T> {
    const res = await doFetch(url, init);
    if (!res.ok) throw new Error(`task-store ${label} → ${res.status}`);
    return (await res.json()) as T;
  }

  return {
    async listEnabled() {
      const body = await call<{ systemCrons?: SystemCronDefinitionView[] }>(
        "GET /system-crons",
        `${base}?enabled=true`,
        { headers, signal: AbortSignal.timeout(READ_TIMEOUT_MS) },
      );
      return body.systemCrons ?? [];
    },
    async lastTrigger(id, accountId) {
      const body = await call<{ scheduledFor: string | null }>(
        `GET /system-crons/${id}/last-trigger`,
        `${base}/${encodeURIComponent(id)}/last-trigger?accountId=${encodeURIComponent(accountId)}`,
        { headers, signal: AbortSignal.timeout(READ_TIMEOUT_MS) },
      );
      return body.scheduledFor;
    },
    async fire(id, accountId, scheduledFor, repos) {
      const body = await call<{ claimed: boolean; taskIds: string[] }>(
        `POST /system-crons/${id}/fire`,
        `${base}/${encodeURIComponent(id)}/fire?accountId=${encodeURIComponent(accountId)}`,
        {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ scheduledFor, repos }),
          signal: AbortSignal.timeout(FIRE_TIMEOUT_MS),
        },
      );
      return { claimed: body.claimed, taskIds: body.taskIds ?? [] };
    },
  };
}
