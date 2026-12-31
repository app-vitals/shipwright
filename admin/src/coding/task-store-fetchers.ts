/**
 * admin/src/coding/task-store-fetchers.ts
 *
 * The admin UI's task-store HTTP fetchers (extracted from main.ts, SSP-6.8).
 * Every call uses the single task-store admin token. A required trailing
 * `AccountScope` is forwarded as `?accountId=`, which the task-store honors for
 * admin tokens only (task-store/src/account-scope.ts): `ALL_ACCOUNTS` means every
 * account, a single-account scope means exactly that account — so an account user's views are
 * filtered server-side rather than in admin.
 *
 * Deliberately dependency-free (only `fetch`, injectable) so it stays
 * unit-testable with a recording double and can be driven against the real
 * task-store app in-process by task-store's integration suite.
 *
 * Response bodies are typed by the caller (`<T>`), exactly as the previous
 * inline `res.json()` returns were; admin-ui.ts's AdminUIDeps pins the shapes.
 */

import { type AccountScope, scopeAccountId } from "./account-scope.ts";
import type { StatedReason, StepRan } from "./adherence-reasons.ts";
import type { ReviewPassRecord } from "./review-posted-comment.ts";
import type { components } from "./task-store-types.ts";

interface TaskStoreFetchersConfig {
  url: string;
  adminToken: string;
  /** Injected for tests; defaults to the global fetch. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

/** Copy of `params` with `accountId` set for a single-account scope (never mutates input). */
function withAccountId(
  params: URLSearchParams,
  scope: AccountScope,
): URLSearchParams {
  const next = new URLSearchParams(params);
  const accountId = scopeAccountId(scope);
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
  /** Hand-off CI gate value stored at Step 10 (proves Step 10 ran); null when unrecorded. */
  ciGateResult?: string | null;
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
  /** Current review result of the record (guardrails, review-pass match). */
  reviewState?: string | null;
  reviewedCommitSha?: string | null;
  agentId?: string | null;
}

/** Page size of the adherence-facts walk (getAdherenceFacts). */
export const ADHERENCE_FACTS_PAGE_LIMIT = 1000;

/** One page of GET /adherence-facts, as far as the fetcher reads it. */
interface AdherenceFactsPage {
  tasks?: (AdherenceFactTask &
    AdherenceFactRowEvents & {
      checks?: Omit<AdherenceFactCheck, "taskId">[];
    })[];
  prs?: (AdherenceFactPr & AdherenceFactRowEvents & AdherenceFactPrRunFacts)[];
  nextCursor?: string | null;
}

/**
 * The events joined onto a task or PR row. Absent from a task store that does
 * not return them yet (tasks then carry neither, PR rows no closing events).
 */
interface AdherenceFactRowEvents {
  gateEvents?: AdherenceFactEvent[];
  closingEvents?: AdherenceFactClosingEvent[];
}

/**
 * What a PR row says about its review and patch runs. A field is absent from a
 * task store that does not return it yet: absent is unmeasured, while an empty
 * list means nothing is recorded.
 */
export interface AdherenceFactPrRunFacts {
  /** Claim, release, patch and complete writes, oldest first. */
  lifecycleEvents?: components["schemas"]["AdherenceFactPrWrite"][];
  /** Patch-source `resolved` findings, time only. */
  resolvedFindings?: components["schemas"]["AdherenceFactResolvedFinding"][];
  /** Distinct private-scan statuses of the PR's review passes. */
  privateScanStatuses?: string[];
}

/** A task row of the bulk adherence read (GET /adherence-facts). */
export type AdherenceFactTask = TaskLifecycle & { id: string };
/** A PR record row of the bulk adherence read (GET /adherence-facts). */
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
  /** Absent from a task store that predates the category fields. */
  reasonCategory?: string | null;
  learnedFromCategory?: string | null;
}

/** A gate event as joined onto a row of the bulk adherence read. */
interface AdherenceFactEvent {
  field: string;
  method: string | null;
  newValue: string | null;
  at: string | null;
}

/** A closing-message event of the bulk read; it never carries the text. */
interface AdherenceFactClosingEvent {
  runId: string;
  statedReasons: StatedReason[];
  stepsRan: StepRan[];
}

/**
 * A PR gate event of the bulk adherence read (GET /adherence-facts), keyed to its
 * PR by repo and number.
 */
export type AdherenceFactGateEvent = AdherenceFactEvent & {
  repo: string;
  prNumber: number;
};

/**
 * Task-store facts the adherence report needs for a window, read in bulk:
 * tasks and PR records updated since the window start, verification
 * checks recorded since it, and the gate and closing-message events of those
 * tasks and PR records.
 */
export interface AdherenceFacts {
  tasks: AdherenceFactTask[];
  prs: AdherenceFactPr[];
  checks: AdherenceFactCheck[];
  /**
   * Gate events of PR records, flattened from the joined PR rows.
   */
  gateEvents: AdherenceFactGateEvent[];
  /** Gate events of tasks, keyed by task id. */
  taskGateEvents: (AdherenceFactEvent & { taskId: string })[];
  /** Closing-message events of tasks, keyed by task id. */
  taskClosingEvents: (AdherenceFactClosingEvent & { taskId: string })[];
  /** Closing-message events of PR records, keyed by repo and number. */
  prClosingEvents: (AdherenceFactClosingEvent & {
    repo: string;
    prNumber: number;
  })[];
  /**
   * Run facts of PR records, keyed by repo and number. A PR record with no
   * entry, or an entry without a field, is unmeasured for it.
   */
  prRunFacts: (AdherenceFactPrRunFacts & { repo: string; prNumber: number })[];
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
    /** The store's own `error` text (e.g. a 422's validation message), when it sent one. */
    readonly detail?: string,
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
    typeof body?.error === "string" ? body.error : undefined,
  );
}

export function createTaskStoreFetchers(config: TaskStoreFetchersConfig) {
  const doFetch = config.fetch ?? ((input, init) => fetch(input, init));
  const auth = { Authorization: `Bearer ${config.adminToken}` };

  const path = (p: string, params: URLSearchParams, scope: AccountScope) =>
    `${config.url}${p}${query(withAccountId(params, scope))}`;

  async function getJson<T>(
    p: string,
    params: URLSearchParams,
    scope: AccountScope,
    label: string,
  ): Promise<T> {
    const res = await doFetch(path(p, params, scope), { headers: auth });
    if (!res.ok) throw new Error(`task-store GET ${label} → ${res.status}`);
    return res.json() as Promise<T>;
  }

  /** GET by id: a 404 (missing, or another account's row) maps to null. */
  async function getJsonOrNull<T>(
    p: string,
    scope: AccountScope,
    params: URLSearchParams = new URLSearchParams(),
  ): Promise<T | null> {
    const res = await doFetch(path(p, params, scope), {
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
    scope: AccountScope,
  ): Promise<EventRow[]> {
    const out: EventRow[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < EVENT_MAX_PAGES; page++) {
      const params = new URLSearchParams({ limit: EVENT_PAGE_LIMIT });
      if (cursor) params.set("cursor", cursor);
      const body: {
        events: EventRow[];
        nextCursor?: string | null;
      } = await getJson(p, params, scope, p);
      out.push(...body.events);
      cursor = body.nextCursor ?? null;
      if (!cursor) break;
    }
    return out;
  }

  return {
    /**
     * Adherence facts for a window: one walk of GET /adherence-facts (tasks
     * with their checks and events, then PR records with their events), following
     * `nextCursor` until it is null so every matching row is returned. No
     * `since` reads every row. `prRefs` (`org/repo#N`) reads only those PR
     * records. Throws on any failed read.
     */
    getAdherenceFacts: async (
      window: { since?: string; prRefs?: string[] },
      scope: AccountScope,
    ): Promise<AdherenceFacts> => {
      const facts: AdherenceFacts = {
        tasks: [],
        prs: [],
        checks: [],
        gateEvents: [],
        taskGateEvents: [],
        taskClosingEvents: [],
        prClosingEvents: [],
        prRunFacts: [],
      };
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams({
          limit: String(ADHERENCE_FACTS_PAGE_LIMIT),
        });
        if (window.since) params.set("since", window.since);
        if (window.prRefs) params.set("prRefs", window.prRefs.join(","));
        if (cursor) params.set("cursor", cursor);
        const body: AdherenceFactsPage = await getJson(
          "/adherence-facts",
          params,
          scope,
          "/adherence-facts",
        );
        for (const row of body.tasks ?? []) {
          const { checks, gateEvents, closingEvents, ...task } = row;
          facts.tasks.push(task as AdherenceFactTask);
          for (const e of gateEvents ?? [])
            facts.taskGateEvents.push({
              taskId: task.id,
              field: e.field,
              method: e.method,
              newValue: e.newValue,
              at: e.at,
            });
          for (const e of closingEvents ?? [])
            facts.taskClosingEvents.push({ taskId: task.id, ...e });
          for (const c of checks ?? [])
            facts.checks.push({
              taskId: task.id,
              status: c.status,
              checkName: c.checkName,
              reasonCategory: c.reasonCategory,
              learnedFromCategory: c.learnedFromCategory,
            });
        }
        for (const row of body.prs ?? []) {
          const {
            gateEvents,
            closingEvents,
            lifecycleEvents,
            resolvedFindings,
            privateScanStatuses,
            ...pr
          } = row;
          facts.prs.push(pr as AdherenceFactPr);
          const runFacts: AdherenceFactPrRunFacts = {
            ...(lifecycleEvents && { lifecycleEvents }),
            ...(resolvedFindings && { resolvedFindings }),
            ...(privateScanStatuses && { privateScanStatuses }),
          };
          if (Object.keys(runFacts).length > 0)
            facts.prRunFacts.push({
              repo: pr.repo,
              prNumber: pr.prNumber,
              ...runFacts,
            });
          for (const e of closingEvents ?? [])
            facts.prClosingEvents.push({
              repo: pr.repo,
              prNumber: pr.prNumber,
              ...e,
            });
          for (const e of gateEvents ?? [])
            facts.gateEvents.push({
              repo: pr.repo,
              prNumber: pr.prNumber,
              field: e.field,
              method: e.method,
              newValue: e.newValue,
              at: e.at,
            });
        }
        cursor = body.nextCursor ?? null;
      } while (cursor);
      return facts;
    },

    fetchTaskStoreTasks: <T>(params: URLSearchParams, scope: AccountScope) =>
      getJson<T>("/tasks", params, scope, "/tasks"),

    fetchTaskStoreTask: <T>(
      id: string,
      scope: AccountScope,
      readScope?: { agentIds: string[]; repos: string[] },
    ) =>
      getJsonOrNull<T>(
        `/tasks/${encodeURIComponent(id)}`,
        scope,
        readScope ? withTaskScope(new URLSearchParams(), readScope) : undefined,
      ),

    releaseTask: async (id: string, scope: AccountScope): Promise<void> => {
      const res = await doFetch(
        path(
          `/tasks/${encodeURIComponent(id)}/release`,
          new URLSearchParams(),
          scope,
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
      scope: AccountScope,
    ): Promise<unknown> => {
      const res = await doFetch(path("/tasks", new URLSearchParams(), scope), {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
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
      scope: AccountScope,
    ): Promise<unknown> => {
      const res = await doFetch(
        path(`/tasks/${encodeURIComponent(id)}`, new URLSearchParams(), scope),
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

    fetchDistinctTaskValues: (scope: AccountScope) =>
      getJson<{ sessions: string[]; repos: string[]; orgs: string[] }>(
        "/tasks/distinct",
        new URLSearchParams(),
        scope,
        "/tasks/distinct",
      ),

    fetchTaskStorePrs: <T>(params: URLSearchParams, scope: AccountScope) =>
      getJson<T>("/prs", params, scope, "/prs"),

    fetchTaskStorePrById: <T>(
      id: string,
      scope: AccountScope,
      repos?: string[],
    ) =>
      getJsonOrNull<T>(
        `/prs/${encodeURIComponent(id)}`,
        scope,
        repos
          ? new URLSearchParams({ scopeRepos: repos.join(",") })
          : undefined,
      ),

    fetchVerificationChecks: <T>(
      params: URLSearchParams,
      scope: AccountScope,
    ) =>
      getJson<T>("/verification-checks", params, scope, "/verification-checks"),

    /** Lifecycle fields of a task by id; null when it doesn't exist. */
    getTask: (itemId: string, scope: AccountScope) =>
      getJsonOrNull<TaskLifecycle>(
        `/tasks/${encodeURIComponent(itemId)}`,
        scope,
      ),

    /**
     * A PR record by repo + PR number via the existing /prs list lookup;
     * null when no such PR exists (an empty list, mirroring getJsonOrNull).
     */
    getPrByNumber: async (
      repo: string,
      pr: number,
      scope: AccountScope,
    ): Promise<PrOutcome | null> => {
      const { prs } = await getJson<{ prs: PrOutcome[] }>(
        "/prs",
        new URLSearchParams({ repo, prNumber: String(pr) }),
        scope,
        "/prs",
      );
      return prs[0] ?? null;
    },

    /** Recorded review passes of a PR record, oldest first. */
    getReviewPasses: async (
      prId: string,
      scope: AccountScope,
    ): Promise<ReviewPassRecord[]> => {
      const { passes } = await getJson<{ passes: ReviewPassRecord[] }>(
        `/prs/${encodeURIComponent(prId)}/review-passes`,
        new URLSearchParams(),
        scope,
        "/prs/:id/review-passes",
      );
      return passes;
    },

    /** Every audit event of a task, oldest first (follows nextCursor). */
    getTaskEvents: (itemId: string, scope: AccountScope) =>
      getAllEvents(`/tasks/${encodeURIComponent(itemId)}/events`, scope),

    /** A PR record's repo and number by record id; null when absent. */
    getPrById: (prId: string, scope: AccountScope) =>
      getJsonOrNull<{ repo: string; prNumber: number }>(
        `/prs/${encodeURIComponent(prId)}`,
        scope,
      ),

    /** Every audit event of a PR record, oldest first (follows nextCursor). */
    getPrEvents: (prId: string, scope: AccountScope) =>
      getAllEvents(`/prs/${encodeURIComponent(prId)}/events`, scope),

    /** Verification-check rows recorded against a task, oldest first. */
    getVerificationChecks: async <T = unknown>(
      itemId: string,
      scope: AccountScope,
    ): Promise<T[]> => {
      const { checks } = await getJson<{ checks: T[] }>(
        "/verification-checks",
        new URLSearchParams({ taskId: itemId }),
        scope,
        "/verification-checks",
      );
      return checks;
    },

    fetchTaskStoreSessions: <T>(params: URLSearchParams, scope: AccountScope) =>
      getJson<T>("/sessions", params, scope, "/sessions"),

    fetchTaskStoreSession: <T>(slug: string, scope: AccountScope) =>
      getJsonOrNull<T>(`/sessions/${encodeURIComponent(slug)}`, scope),

    /**
     * PATCH /sessions/:slug. Resolves null on 404 — the slug doesn't exist in
     * the addressed account (for an account user: someone else's session).
     */
    patchTaskStoreSession: async (
      slug: string,
      patch: { owner?: string },
      scope: AccountScope,
    ): Promise<unknown> => {
      const res = await doFetch(
        path(
          `/sessions/${encodeURIComponent(slug)}`,
          new URLSearchParams(),
          scope,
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
    fetchSystemCrons: <T>(scope: AccountScope) =>
      getJson<T>(
        "/system-crons",
        new URLSearchParams(),
        scope,
        "/system-crons",
      ),

    /** GET /system-crons/:id/triggers?limit=N (SCR-1.9, admin-only) → { triggers }. */
    fetchSystemCronTriggers: <T>(
      id: string,
      limit: number,
      scope: AccountScope,
    ) =>
      getJson<T>(
        `/system-crons/${encodeURIComponent(id)}/triggers`,
        new URLSearchParams({ limit: String(limit) }),
        scope,
        "/system-crons/:id/triggers",
      ),

    /** GET /cron-runs/latest-by-repo?cronId= → { runs }, newest run per repo; machineState omitted. */
    fetchLatestCronRunsByRepo: <T>(cronId: string, scope: AccountScope) =>
      getJson<T>(
        "/cron-runs/latest-by-repo",
        new URLSearchParams({ cronId }),
        scope,
        "/cron-runs/latest-by-repo",
      ),

    /**
     * Every blocked system-cron scan task (GET /tasks, following `nextCursor`),
     * projected to what the settings page's failure status reads.
     */
    fetchBlockedSystemCronTasks: async <T>(
      scope: AccountScope,
    ): Promise<T[]> => {
      const tasks: T[] = [];
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams({
          source: "system-cron",
          status: "blocked",
          fields: "repo,originRef,blockedReason,blockedAt",
          limit: "1000",
        });
        if (cursor) params.set("cursor", cursor);
        const body: { tasks: T[]; nextCursor?: string | null } = await getJson(
          "/tasks",
          params,
          scope,
          "/tasks",
        );
        tasks.push(...body.tasks);
        cursor = body.nextCursor ?? null;
      } while (cursor);
      return tasks;
    },

    /** PATCH /system-crons/:id — resolves null on 404; throws on other non-2xx. */
    patchSystemCron: async (
      id: string,
      patch: Record<string, unknown>,
      scope: AccountScope,
    ): Promise<unknown> => {
      const res = await doFetch(
        path(
          `/system-crons/${encodeURIComponent(id)}`,
          new URLSearchParams(),
          scope,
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
      scope: AccountScope,
    ): Promise<unknown> => {
      const res = await doFetch(
        path("/system-crons", new URLSearchParams(), scope),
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
      scope: AccountScope,
    ): Promise<true | null> => {
      const res = await doFetch(
        path(
          `/system-crons/${encodeURIComponent(id)}`,
          new URLSearchParams(),
          scope,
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
      scope: AccountScope,
    ): Promise<unknown> => {
      const verb = enabled ? "enable" : "disable";
      const res = await doFetch(
        path(
          `/system-crons/${encodeURIComponent(id)}/${verb}`,
          new URLSearchParams(),
          scope,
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
