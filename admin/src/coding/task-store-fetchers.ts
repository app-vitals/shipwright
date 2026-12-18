/**
 * admin/src/coding/task-store-fetchers.ts
 *
 * The admin UI's task-store HTTP fetchers (extracted from main.ts, SSP-6.8).
 * Every call uses the single task-store admin token. An optional trailing
 * `accountId` is forwarded as `?accountId=`, which the task-store honors for
 * admin tokens only (task-store/src/account-scope.ts): omitted means every
 * account, set means exactly that account — so an account user's views are
 * filtered server-side rather than in admin.
 *
 * Deliberately dependency-free (only `fetch`, injectable) so it stays
 * unit-testable with a recording double and can be driven against the real
 * task-store app in-process by task-store's integration suite.
 *
 * Response bodies are typed by the caller (`<T>`), exactly as the previous
 * inline `res.json()` returns were; admin-ui.ts's AdminUIDeps pins the shapes.
 */

import type { ReviewPassRecord } from "./review-posted-comment.ts";

interface TaskStoreFetchersConfig {
  url: string;
  adminToken: string;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

/** Copy of `params` with `accountId` set when given (never mutates input). */
function withAccountId(
  params: URLSearchParams,
  accountId?: string,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (accountId) next.set("accountId", accountId);
  return next;
}

/**
 * Multi-agent scope for `GET /tasks` (admin token only): tasks assigned to any
 * of `agentIds` OR in any of `repos`. Sets both params even when empty, so an
 * empty scope reaches the task-store as an empty scope (empty list) rather than
 * silently becoming unscoped. Returns a copy; never mutates `params`.
 */
export function withTaskScope(
  params: URLSearchParams,
  scope: { agentIds: string[]; repos: string[] },
): URLSearchParams {
  const next = new URLSearchParams(params);
  next.set("scopeAgentIds", scope.agentIds.join(","));
  next.set("scopeRepos", scope.repos.join(","));
  return next;
}

function query(params: URLSearchParams): string {
  return params.size > 0 ? `?${params}` : "";
}

/** Lifecycle timestamps of a task (GET /tasks/:id), for adherence checks. */
export interface TaskLifecycle {
  repo: string | null;
  startedAt: string | null;
  pr: number | null;
  prCreatedAt: string | null;
  mergedAt: string | null;
  deployedAt: string | null;
  /** CI fix attempts recorded on the task (DTA-8.2); null when unrecorded. */
  ciFixAttempts: number | null;
  /** Simplify fix count recorded at Step 10 (proves Step 6 ran). */
  simplifyTotal?: number | null;
}

/** A task/PR audit event row (GET /tasks|prs/:id/events). */
interface EventRow {
  field: string;
  method: string;
  oldValue: string | null;
  newValue: string | null;
  at: string;
}

/** The CI/outcome fields of a PR record (GET /prs?repo=&prNumber=). */
export interface PrOutcome {
  /** PR record id; keys GET /prs/:id/events. */
  id?: string;
  state: string;
  mergedAt: string | null;
  prCreatedAt: string | null;
  commitCount: number | null;
  commitsCiFix: number | null;
  patchCycles: number;
  reviewCycles: number;
  /** Head commit SHA recorded by claim()/patch() (DTA-9.2 push proof). */
  commitSha?: string | null;
  /** CI-failure streak (DTA-9.3 patch guardrail); 0 = none reported. */
  consecutiveCiFailureCount?: number | null;
  /** Review completion proof (DTA-10.2 Step 11b). */
  reviewState?: string | null;
  reviewedCommitSha?: string | null;
  agentId?: string | null;
}

/** Page size of the bulk adherence reads (getAdherenceFacts). */
export const ADHERENCE_FACTS_PAGE_LIMIT = 1000;

/**
 * Columns of the bulk task / PR reads (`?fields=` projection, which lifts the
 * page limit to 1000): only what enrichmentsFromFacts and the outcome metrics
 * read, so a long window moves a fraction of the bytes in a fifth of the pages.
 */
export const ADHERENCE_FACT_TASK_FIELDS = [
  "repo",
  "startedAt",
  "pr",
  "prCreatedAt",
  "mergedAt",
  "deployedAt",
  "ciFixAttempts",
  "simplifyTotal",
  "docsSkipReason",
  "blockedReason",
  "blockedReasonCode",
  "specComplianceResult",
  "ciGateResult",
].join(",");
export const ADHERENCE_FACT_PR_FIELDS = [
  "repo",
  "prNumber",
  "accountId",
  "state",
  "mergedAt",
  "prCreatedAt",
  "commitCount",
  "commitsCiFix",
  "patchCycles",
  "reviewCycles",
  "commitSha",
  "consecutiveCiFailureCount",
  "reviewState",
  "reviewedCommitSha",
  "agentId",
].join(",");
/**
 * Max pages per bulk adherence read. Bounds the request count of one report
 * (four reads, so at most 4 × this) whatever the number of runs; a window
 * with more rows than fit is flagged `truncated` and the rest go unenriched.
 */
export const ADHERENCE_FACTS_MAX_PAGES = 25;

/** A task row of the bulk adherence read (GET /tasks). */
export type AdherenceFactTask = TaskLifecycle & { id: string };
/** A PR record row of the bulk adherence read (GET /prs). */
export type AdherenceFactPr = PrOutcome & {
  repo: string;
  prNumber: number;
  accountId?: string;
};
/** A verification-check row of the bulk adherence read. */
export interface AdherenceFactCheck {
  taskId: string | null;
  status: string;
  checkName?: string;
}

/**
 * A PR gate event of the bulk adherence read (GET /gate-events), keyed to its
 * PR by repo and number.
 */
export interface AdherenceFactGateEvent {
  repo: string;
  prNumber: number;
  field: string;
  method: string | null;
  newValue: string | null;
  at: string | null;
}

/**
 * Task-store facts the adherence report needs for a window, read in bulk:
 * tasks and PR records updated since the window start, verification
 * checks recorded since it and the PR gate events recorded since it.
 */
export interface AdherenceFacts {
  tasks: AdherenceFactTask[];
  prs: AdherenceFactPr[];
  checks: AdherenceFactCheck[];
  /**
   * Gate events of PR records. Empty when the task store has no such route
   * (404, admin deployed first) or the read failed: the report then judges
   * review dispatch without them.
   */
  gateEvents: AdherenceFactGateEvent[];
  /** True when a read hit ADHERENCE_FACTS_MAX_PAGES with more pages left. */
  truncated: boolean;
}

/**
 * multi-account-3.2: the task-store refused an admin create because it could
 * not choose the account (422) or its account lookup failed (503). The
 * caller should ask the user to pick one of `accountIds` (may be empty).
 */
export class AccountChoiceRequiredError extends Error {
  constructor(
    message: string,
    public readonly accountIds: string[],
  ) {
    super(message);
    this.name = "AccountChoiceRequiredError";
  }
}

/** The task-store's 422/503 "choose an account" body, or null. */
async function accountChoiceError(
  res: Response,
): Promise<AccountChoiceRequiredError | null> {
  if (res.status !== 422 && res.status !== 503) return null;
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return null;
  }
  const b = body as { error?: unknown; reason?: unknown; accountIds?: unknown };
  if (typeof b?.reason !== "string") return null;
  const accountIds = Array.isArray(b.accountIds)
    ? b.accountIds.filter((a): a is string => typeof a === "string")
    : [];
  return new AccountChoiceRequiredError(
    typeof b.error === "string" ? b.error : "choose an account",
    accountIds,
  );
}

/** A system-cron write the task store refused: carries its status and message. */
export class SystemCronRejectedError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SystemCronRejectedError";
  }
}

async function systemCronRejection(
  res: Response,
  what: string,
): Promise<SystemCronRejectedError> {
  const body = (await res.json().catch(() => null)) as {
    error?: unknown;
  } | null;
  const detail = typeof body?.error === "string" ? `: ${body.error}` : "";
  return new SystemCronRejectedError(
    res.status,
    `task-store ${what} → ${res.status}${detail}`,
  );
}

export function createTaskStoreFetchers(config: TaskStoreFetchersConfig) {
  const doFetch = config.fetch ?? ((input, init) => fetch(input, init));
  const auth = { Authorization: `Bearer ${config.adminToken}` };

  const path = (p: string, params: URLSearchParams, accountId?: string) =>
    `${config.url}${p}${query(withAccountId(params, accountId))}`;

  async function getJson<T>(
    p: string,
    params: URLSearchParams,
    accountId: string | undefined,
    label: string,
  ): Promise<T> {
    const res = await doFetch(path(p, params, accountId), { headers: auth });
    if (!res.ok) throw new Error(`task-store GET ${label} → ${res.status}`);
    return res.json() as Promise<T>;
  }

  /** GET by id: a 404 (missing, or another account's row) maps to null. */
  async function getJsonOrNull<T>(
    p: string,
    accountId: string | undefined,
  ): Promise<T | null> {
    const res = await doFetch(path(p, new URLSearchParams(), accountId), {
      headers: auth,
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`task-store GET ${p} → ${res.status}`);
    return res.json() as Promise<T>;
  }

  const EVENT_PAGE_LIMIT = "200";
  const EVENT_MAX_PAGES = 10;

  /** Pages a `{events, nextCursor}` listing, bounded; oldest first. */
  async function getAllEvents(
    p: string,
    accountId: string | undefined,
  ): Promise<EventRow[]> {
    const out: EventRow[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < EVENT_MAX_PAGES; page++) {
      const params = new URLSearchParams({ limit: EVENT_PAGE_LIMIT });
      if (cursor) params.set("cursor", cursor);
      const body: {
        events: EventRow[];
        nextCursor?: string | null;
      } = await getJson(p, params, accountId, p);
      out.push(...body.events);
      cursor = body.nextCursor ?? null;
      if (!cursor) break;
    }
    return out;
  }

  /**
   * Pages a list route by nextCursor up to ADHERENCE_FACTS_MAX_PAGES;
   * `truncated` when the cap stopped it with pages left.
   */
  async function getPagedRows<T>(
    p: string,
    key: string,
    params: URLSearchParams,
    accountId: string | undefined,
  ): Promise<{ rows: T[]; truncated: boolean }> {
    const rows: T[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < ADHERENCE_FACTS_MAX_PAGES; page++) {
      const next = new URLSearchParams(params);
      next.set("limit", String(ADHERENCE_FACTS_PAGE_LIMIT));
      if (cursor) next.set("cursor", cursor);
      const body = await getJson<Record<string, unknown>>(
        p,
        next,
        accountId,
        p,
      );
      rows.push(...((body[key] as T[] | undefined) ?? []));
      cursor = (body.nextCursor as string | null | undefined) ?? null;
      if (!cursor) return { rows, truncated: false };
    }
    return { rows, truncated: true };
  }

  return {
    /**
     * Bulk adherence reads for a window (metrics-quality-tab 4.4): tasks and
     * PR records updated since `since`, and verification checks recorded
     * since it, and PR gate events recorded since it (optional), each paged and capped, so the request count does not grow
     * with the number of runs. A run in the window updates its task or PR
     * record (claim) at or after its start, so `updatedSince` covers it.
     * No `since` reads every row (checks since the epoch). Throws on any
     * failed read.
     */
    getAdherenceFacts: async (
      window: { since?: string },
      accountId?: string,
    ): Promise<AdherenceFacts> => {
      const updated = (fields: string) =>
        new URLSearchParams({
          ...(window.since ? { updatedSince: window.since } : {}),
          fields,
        });
      const [tasks, prs, checks, gateEvents] = await Promise.all([
        getPagedRows<AdherenceFactTask>(
          "/tasks",
          "tasks",
          updated(ADHERENCE_FACT_TASK_FIELDS),
          accountId,
        ),
        getPagedRows<AdherenceFactPr>(
          "/prs",
          "prs",
          updated(ADHERENCE_FACT_PR_FIELDS),
          accountId,
        ),
        getPagedRows<AdherenceFactCheck>(
          "/verification-checks",
          "checks",
          new URLSearchParams({
            since: window.since ?? new Date(0).toISOString(),
          }),
          accountId,
        ),
        // Optional: a missing route (404) or a failed read leaves the report
        // without gate events, never without the report.
        getPagedRows<AdherenceFactGateEvent>(
          "/gate-events",
          "events",
          new URLSearchParams(window.since ? { since: window.since } : {}),
          accountId,
        ).catch(() => ({
          rows: [] as AdherenceFactGateEvent[],
          truncated: false,
        })),
      ]);
      return {
        tasks: tasks.rows,
        prs: prs.rows,
        checks: checks.rows,
        gateEvents: gateEvents.rows,
        truncated:
          tasks.truncated ||
          prs.truncated ||
          checks.truncated ||
          gateEvents.truncated,
      };
    },

    fetchTaskStoreTasks: <T>(params: URLSearchParams, accountId?: string) =>
      getJson<T>("/tasks", params, accountId, "/tasks"),

    fetchTaskStoreTask: <T>(id: string, accountId?: string) =>
      getJsonOrNull<T>(`/tasks/${encodeURIComponent(id)}`, accountId),

    releaseTask: async (id: string, accountId?: string): Promise<void> => {
      const res = await doFetch(
        path(
          `/tasks/${encodeURIComponent(id)}/release`,
          new URLSearchParams(),
          accountId,
        ),
        { method: "POST", headers: auth },
      );
      if (!res.ok)
        throw new Error(`task-store POST /tasks/${id}/release → ${res.status}`);
    },

    /**
     * POST /tasks — resolves the created task; throws on any non-2xx
     * (AccountChoiceRequiredError when the task-store asks for an account).
     */
    createTask: async (
      body: Record<string, unknown>,
      accountId?: string,
    ): Promise<unknown> => {
      const res = await doFetch(
        path("/tasks", new URLSearchParams(), accountId),
        {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (!res.ok) {
        throw (
          (await accountChoiceError(res)) ??
          new Error(`task-store POST /tasks → ${res.status}`)
        );
      }
      return res.json();
    },

    /** PATCH /tasks/:id — resolves null on 404; throws on any other non-2xx. */
    patchTask: async (
      id: string,
      patch: Record<string, unknown>,
      accountId?: string,
    ): Promise<unknown> => {
      const res = await doFetch(
        path(
          `/tasks/${encodeURIComponent(id)}`,
          new URLSearchParams(),
          accountId,
        ),
        {
          method: "PATCH",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        },
      );
      if (res.status === 404) return null;
      if (!res.ok)
        throw new Error(`task-store PATCH /tasks/${id} → ${res.status}`);
      return res.json();
    },

    fetchDistinctTaskValues: (accountId?: string) =>
      getJson<{ sessions: string[]; repos: string[]; orgs: string[] }>(
        "/tasks/distinct",
        new URLSearchParams(),
        accountId,
        "/tasks/distinct",
      ),

    fetchTaskStorePrs: <T>(params: URLSearchParams, accountId?: string) =>
      getJson<T>("/prs", params, accountId, "/prs"),

    fetchTaskStorePrById: <T>(id: string, accountId?: string) =>
      getJsonOrNull<T>(`/prs/${encodeURIComponent(id)}`, accountId),

    fetchVerificationChecks: <T>(params: URLSearchParams, accountId?: string) =>
      getJson<T>(
        "/verification-checks",
        params,
        accountId,
        "/verification-checks",
      ),

    /** Lifecycle fields of a task by id; null when it doesn't exist. */
    getTask: (itemId: string, accountId?: string) =>
      getJsonOrNull<TaskLifecycle>(
        `/tasks/${encodeURIComponent(itemId)}`,
        accountId,
      ),

    /**
     * A PR record by repo + PR number via the existing /prs list lookup;
     * null when no such PR exists (an empty list, mirroring getJsonOrNull).
     */
    getPrByNumber: async (
      repo: string,
      pr: number,
      accountId?: string,
    ): Promise<PrOutcome | null> => {
      const { prs } = await getJson<{ prs: PrOutcome[] }>(
        "/prs",
        new URLSearchParams({ repo, prNumber: String(pr) }),
        accountId,
        "/prs",
      );
      return prs[0] ?? null;
    },

    /** Recorded review passes of a PR record, oldest first. */
    getReviewPasses: async (
      prId: string,
      accountId?: string,
    ): Promise<ReviewPassRecord[]> => {
      const { passes } = await getJson<{ passes: ReviewPassRecord[] }>(
        `/prs/${encodeURIComponent(prId)}/review-passes`,
        new URLSearchParams(),
        accountId,
        "/prs/:id/review-passes",
      );
      return passes;
    },

    /** Every audit event of a task, oldest first (follows nextCursor). */
    getTaskEvents: (itemId: string, accountId?: string) =>
      getAllEvents(`/tasks/${encodeURIComponent(itemId)}/events`, accountId),

    /** A PR record's repo and number by record id; null when absent. */
    getPrById: (prId: string, accountId?: string) =>
      getJsonOrNull<{ repo: string; prNumber: number }>(
        `/prs/${encodeURIComponent(prId)}`,
        accountId,
      ),

    /** Every audit event of a PR record, oldest first (follows nextCursor). */
    getPrEvents: (prId: string, accountId?: string) =>
      getAllEvents(`/prs/${encodeURIComponent(prId)}/events`, accountId),

    /** Verification-check rows recorded against a task, oldest first. */
    getVerificationChecks: async <T = unknown>(
      itemId: string,
      accountId?: string,
    ): Promise<T[]> => {
      const { checks } = await getJson<{ checks: T[] }>(
        "/verification-checks",
        new URLSearchParams({ taskId: itemId }),
        accountId,
        "/verification-checks",
      );
      return checks;
    },

    fetchTaskStoreSessions: <T>(params: URLSearchParams, accountId?: string) =>
      getJson<T>("/sessions", params, accountId, "/sessions"),

    fetchTaskStoreSession: <T>(slug: string, accountId?: string) =>
      getJsonOrNull<T>(`/sessions/${encodeURIComponent(slug)}`, accountId),

    /**
     * PATCH /sessions/:slug. Resolves null on 404 — the slug doesn't exist in
     * the addressed account (for an account user: someone else's session).
     */
    patchTaskStoreSession: async (
      slug: string,
      patch: { owner?: string },
      accountId?: string,
    ): Promise<unknown> => {
      const res = await doFetch(
        path(
          `/sessions/${encodeURIComponent(slug)}`,
          new URLSearchParams(),
          accountId,
        ),
        {
          method: "PATCH",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        },
      );
      if (res.status === 404) return null;
      if (!res.ok)
        throw new Error(`task-store PATCH /sessions/${slug} → ${res.status}`);
      return res.json();
    },

    /** GET /system-crons (SCR-1.1, admin-only) → { systemCrons }. */
    fetchSystemCrons: <T>(accountId?: string) =>
      getJson<T>(
        "/system-crons",
        new URLSearchParams(),
        accountId,
        "/system-crons",
      ),

    /** GET /system-crons/:id/triggers?limit=N (SCR-1.9, admin-only) → { triggers }. */
    fetchSystemCronTriggers: <T>(
      id: string,
      limit: number,
      accountId?: string,
    ) =>
      getJson<T>(
        `/system-crons/${encodeURIComponent(id)}/triggers`,
        new URLSearchParams({ limit: String(limit) }),
        accountId,
        "/system-crons/:id/triggers",
      ),

    /** GET /cron-runs/latest-by-repo?cronId= → { runs }, newest run per repo; machineState omitted. */
    fetchLatestCronRunsByRepo: <T>(cronId: string, accountId?: string) =>
      getJson<T>(
        "/cron-runs/latest-by-repo",
        new URLSearchParams({ cronId }),
        accountId,
        "/cron-runs/latest-by-repo",
      ),

    /** PATCH /system-crons/:id — resolves null on 404; throws on other non-2xx. */
    patchSystemCron: async (
      id: string,
      patch: Record<string, unknown>,
      accountId?: string,
    ): Promise<unknown> => {
      const res = await doFetch(
        path(
          `/system-crons/${encodeURIComponent(id)}`,
          new URLSearchParams(),
          accountId,
        ),
        {
          method: "PATCH",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        },
      );
      if (res.status === 404) return null;
      if (!res.ok)
        throw await systemCronRejection(res, `PATCH /system-crons/${id}`);
      return res.json();
    },

    /**
     * POST /system-crons — resolves the created definition; throws a
     * SystemCronRejectedError (status + the store's message) on any non-2xx.
     */
    createSystemCron: async (
      body: Record<string, unknown>,
      accountId?: string,
    ): Promise<unknown> => {
      const res = await doFetch(
        path("/system-crons", new URLSearchParams(), accountId),
        {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (!res.ok) throw await systemCronRejection(res, "POST /system-crons");
      return res.json();
    },

    /** DELETE /system-crons/:id — true on success, null on 404; throws on other non-2xx. */
    deleteSystemCron: async (
      id: string,
      accountId?: string,
    ): Promise<true | null> => {
      const res = await doFetch(
        path(
          `/system-crons/${encodeURIComponent(id)}`,
          new URLSearchParams(),
          accountId,
        ),
        { method: "DELETE", headers: auth },
      );
      if (res.status === 404) return null;
      if (!res.ok)
        throw await systemCronRejection(res, `DELETE /system-crons/${id}`);
      return true;
    },

    /** POST /system-crons/:id/{enable,disable} — null on 404. */
    setSystemCronEnabled: async (
      id: string,
      enabled: boolean,
      accountId?: string,
    ): Promise<unknown> => {
      const verb = enabled ? "enable" : "disable";
      const res = await doFetch(
        path(
          `/system-crons/${encodeURIComponent(id)}/${verb}`,
          new URLSearchParams(),
          accountId,
        ),
        { method: "POST", headers: auth },
      );
      if (res.status === 404) return null;
      if (!res.ok)
        throw new Error(
          `task-store POST /system-crons/${id}/${verb} → ${res.status}`,
        );
      return res.json();
    },
  };
}
