/**
 * admin/src/coding/admin-ui-coding.ts
 * The coding extension's admin UI routes — server-rendered Hono app factory,
 * mounted by codingAdminExtension.adminUiRoutes after the platform admin UI
 * (AEP-3.2: split out of admin-ui.ts, which keeps the platform pages).
 *
 * Routes:
 *   GET  /admin/queue-activity                    — merged fleet-wide Queue & Activity
 *   GET  /admin/agents/:id/queue-activity         — one agent's Queue & Activity
 *   POST /admin/agents/:id/phase-methodology/:phase — set/clear a phase override
 *   GET  /admin/tasks, /admin/tasks/:id           — task-store tasks (board/table, detail)
 *   POST /admin/tasks/:id/release                 — release a claimed task
 *   POST /admin/tasks/quick-add                   — create an initiative/idea task (INI-1.3)
 *   POST /admin/tasks/:id/priority                — set low/medium/high
 *   POST /admin/tasks/:id/promote                 — promote idea→initiative (INI-1.3)
 *   GET  /admin/sessions, /admin/sessions/:id     — sessions list and detail
 *   POST /admin/sessions/:slug/{follow,unfollow,archive,unarchive,rename}
 *   GET|POST /admin/settings/notifications        — session notification prefs
 *   GET|POST /admin/settings/system-crons[/:id[/enable|disable]] — system-cron settings (SCR-1.4)
 *   GET  /admin/prs, /admin/prs/:id               — task-store PRs (list, detail)
 *   GET  /public/tasks                            — unauthenticated read-only board
 *
 * Auth: the platform's admin_session cookie (createUIAuthMiddleware), except
 * GET /public/tasks.
 */

import {
  type AdminUIEnv,
  createAgentAccessChecks,
  createHtmlResponder,
  createUIAuthMiddleware,
  resolveBackHref,
} from "@app-vitals/agent-admin/admin-ui";
import type { AgentCronJobService } from "@app-vitals/agent-admin/agent-cron-jobs";
import type { AgentCronRunService } from "@app-vitals/agent-admin/agent-cron-runs";
import type { AgentMemberService } from "@app-vitals/agent-admin/agent-members";
import type { AgentService } from "@app-vitals/agent-admin/agents";
import { publicNoAuthMiddleware } from "@app-vitals/agent-admin/api-auth";
import {
  type CallerScopeResolver,
  memberOnlyCallerScopeResolver,
  scopeCanManageAgent,
  type TaskStoreViewScope,
  taskStoreViewScope,
} from "@app-vitals/agent-admin/caller-scope";
import { BadRequestError } from "@app-vitals/agent-admin/errors";
import { AGENT_PHASES } from "@app-vitals/agent-admin/openapi-schemas";
import type { PushService } from "@app-vitals/agent-admin/push-service";
import { type Context, Hono } from "hono";
import {
  ACCOUNT_PARAM,
  AccountSelectionError,
  ALL_ACCOUNTS,
  accountCookieMiddleware,
  resolveRequestAccount,
} from "./account-selector.ts";
import {
  buildMergedWorkQueueRows,
  renderMergedQueueActivityPage,
  renderQueueActivityPage,
  type WorkQueueItem,
} from "./admin-ui-queue-pages.ts";
import {
  registerSessionAdminActionsRoutes,
  SESSION_ADMIN_ACTION_MESSAGES,
} from "./admin-ui-session-admin-actions.ts";
import { registerSessionFollowRoutes } from "./admin-ui-session-follow.ts";
import { registerSessionSettingsRoutes } from "./admin-ui-sessions.ts";
import {
  registerSessionsListRoutes,
  type Session,
} from "./admin-ui-sessions-list.ts";
import {
  type RepositoryLookup,
  registerSystemCronsRoutes,
  type SystemCronsFetchers,
} from "./admin-ui-system-crons.ts";
import type { VerificationCheckItem } from "./admin-ui-verification-cards.ts";
import {
  BOARD_COLUMN_QUERY,
  type BoardColumnPage,
  type PrListItem,
  type PullRequestItem,
  promoteTargetKind,
  type QuickAddAccount,
  renderPrDetailPage,
  renderPrsPage,
  renderSessionDetailPage,
  renderTaskDetailPage,
  renderTasksPage,
  resolveAgentNameFilterAndPaginate,
  TASK_ACTION_MESSAGES,
  TASK_BOARD_COLUMNS,
  TASK_KIND_FILTERS,
  TASK_PRIORITIES,
  type TaskItem,
  type TaskKindFilter,
} from "./admin-ui-work-item-pages.ts";
import type { AgentPhaseMethodologyService } from "./agent-phase-methodology.ts";
import type { AgentWorkQueueService } from "./agent-work-queue.ts";
import { type CursorState, parseCursorState } from "./cursor-paging.ts";
import { parseOutcomeParams } from "./outcome-filter.ts";
import {
  normalizeOwnerParam,
  ownerCellText,
  type PrincipalLookup,
  resolveOwnerEmails,
  resolveUserId,
} from "./owner-display.ts";
import {
  resolveOwnerView,
  type SessionOwnership,
} from "./session-documents.ts";
import {
  isFollowingSession,
  type SessionFollowPrismaLike,
  SessionFollowService,
} from "./session-follow-service.ts";
import {
  deriveSessionVisibilityFromTasks,
  isPrVisible,
  isSessionVisible,
  isTaskVisible,
  type SessionForVisibility,
} from "./session-scope.ts";
import type { ShipwrightLoopJobService } from "./shipwright-loop-jobs.ts";
import {
  AccountChoiceRequiredError,
  withTaskScope,
} from "./task-store-fetchers.ts";
import { fetchRecentVerificationChecks } from "./verification-checks.ts";
import {
  type RoleViewScope,
  resolveRoleViewScope,
  viewScopeQuery,
  withRepos,
} from "./view-scope.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Role-scoped read view (ACM-7.8): all / account (owner) / member (repos) / none. */
type TaskReadViewScope = RoleViewScope;

/** The task-store fetchers (task-store-fetchers.ts); each is optional. */
export interface CodingTaskStoreFetchers extends SystemCronsFetchers {
  /**
   * Fetch tasks from the task-store service. If absent, the tasks page renders
   * in degraded mode (empty table + yellow notice) rather than returning 500.
   */
  fetchTaskStoreTasks?: (
    params: URLSearchParams,
    accountId?: string,
  ) => Promise<{
    tasks: TaskItem[];
    total: number;
    limit: number;
    nextCursor?: string | null;
  }>;
  /**
   * Fetch a single task by ID from the task-store service. If absent, the
   * detail route redirects back to the list.
   */
  fetchTaskStoreTask?: (
    id: string,
    accountId?: string,
  ) => Promise<TaskItem | null>;
  /**
   * Release a task (unclaim → pending) via the task-store service.
   */
  releaseTask?: (id: string, accountId?: string) => Promise<void>;
  /**
   * Create a task via POST /tasks (INI-1.3 quick-add). If absent, the route
   * redirects back with `?error=task_store_unavailable`.
   */
  createTask?: (
    body: Record<string, unknown>,
    accountId?: string,
  ) => Promise<unknown>;
  /**
   * Patch a task via PATCH /tasks/:id (INI-1.3 promote). Resolves null when
   * the task doesn't exist in the addressed account.
   */
  patchTask?: (
    id: string,
    patch: Record<string, unknown>,
    accountId?: string,
  ) => Promise<unknown>;
  /**
   * Fetch distinct session and repo values from the task-store service.
   * Used to populate datalist autocomplete suggestions in the tasks filter form.
   * If absent, no datalists are rendered (inputs remain plain text).
   */
  fetchDistinctTaskValues?: (accountId?: string) => Promise<{
    sessions: string[];
    repos: string[];
    orgs: string[];
  }>;
  /**
   * Fetch a paginated list of pull requests from the task-store service.
   * If absent, the PRs page renders in degraded mode (empty table + warning banner).
   */
  fetchTaskStorePrs?: (
    params: URLSearchParams,
    accountId?: string,
  ) => Promise<{
    prs: PrListItem[];
    total: number;
    limit: number;
    nextCursor?: string | null;
  }>;
  /**
   * Fetch a single pull request by its ID from the task-store service.
   * If absent or returns null, the PR detail route redirects to /admin/prs.
   */
  fetchTaskStorePrById?: (
    id: string,
    accountId?: string,
  ) => Promise<PrListItem | null>;
  /**
   * Fetch recorded verification-check outcomes (LVB-5.1) for a task or PR
   * from the task-store service, via exactly one of `?taskId=` or `?prId=`.
   * If absent, the task/PR detail pages render without a Verification Checks
   * card and the agent detail page renders without its Recent Verification
   * Activity rollup — the same graceful-degradation convention as every
   * other optional task-store fetcher here.
   */
  fetchVerificationChecks?: (
    params: URLSearchParams,
    accountId?: string,
  ) => Promise<{
    checks: VerificationCheckItem[];
    total: number;
    limit: number;
    nextCursor?: string | null;
  }>;
  /**
   * Fetch a paginated list of sessions from the task-store service (SESH-4.2).
   * If absent, the sessions list page renders in degraded mode (empty
   * sections + a warning banner).
   */
  fetchTaskStoreSessions?: (
    params: URLSearchParams,
    accountId?: string,
  ) => Promise<{
    sessions: Session[];
    total: number;
    limit: number;
    nextCursor?: string | null;
  }>;
  /**
   * Fetch a single session (its agentIds/repos, for visibility checks) from
   * the task-store service by slug. If absent, a non-admin member always
   * gets 404 on POST /admin/sessions/:slug/follow — fail-closed, since
   * visibility can't be verified without it. Not consulted on the admin or
   * unfollow paths.
   */
  fetchTaskStoreSession?: (
    slug: string,
    accountId?: string,
  ) => Promise<
    (SessionForVisibility & SessionOwnership & { repos: string[] }) | null
  >;
  /**
   * Apply a rename/archive patch to a session via the task-store's
   * `PATCH /sessions/:slug` (SESH-3.1, admin-token only). Backs the session
   * detail page's admin-only Archive/Unarchive/Rename actions (SESH-5.2). If
   * absent, those POST routes redirect back with an `?error=` flash instead
   * of throwing — not every admin deployment has task-store configured.
   */
  patchTaskStoreSession?: (
    slug: string,
    patch: { title?: string | null; archived?: boolean; owner?: string },
    accountId?: string,
  ) => Promise<unknown>;
}

/** Deployment fallback when the platform resolves no per-request timezone. */
const DEFAULT_CODING_TIMEZONE = "America/Los_Angeles";

export interface CodingAdminUIDeps extends CodingTaskStoreFetchers {
  /**
   * Prisma client for the session-follow service (SessionFollow +
   * UserNotificationPrefs). Typed loosely: see the cast at its construction.
   */
  prisma: unknown;
  sessionSecret: string;
  /** Base URL for the PWA head tags (same value as the platform UI's). */
  appBaseUrl: string;
  /**
   * Deployment-default IANA timezone for date/time display, used only when
   * the platform provides no per-request timezone (the requesting user's
   * saved setting, tz cookie, then this). Defaults to "America/Los_Angeles".
   */
  timezone?: string;
  agentService: Pick<
    AgentService,
    "listAll" | "listByIds" | "searchByName" | "listOptions" | "getDetail"
  >;
  agentCronJobService: Pick<AgentCronJobService, "list">;
  shipwrightLoopJobService: Pick<
    ShipwrightLoopJobService,
    "listShipwrightLoopJobs"
  >;
  agentCronRunService: Pick<
    AgentCronRunService,
    "listForAgent" | "listAcrossAgents"
  >;
  agentWorkQueueService: Pick<AgentWorkQueueService, "get" | "getMany">;
  agentPhaseMethodologyService: Pick<AgentPhaseMethodologyService, "upsert">;
  agentMemberService: Pick<AgentMemberService, "listByEmail" | "exists">;
  /**
   * Account-aware caller-scope resolver (SSP-2.1). Defaults to the
   * AgentMember-only resolver, matching the platform UI.
   */
  callerScopeResolver?: CallerScopeResolver;
  /**
   * Resolve whether the current user follows a session, for the session
   * detail page's Follow/Unfollow button (SESH-5.3). Defaults to querying
   * the real sessionFollowService when absent — injectable for tests.
   */
  fetchIsFollowingSession?: (
    userEmail: string,
    slug: string,
    accountId?: string,
  ) => Promise<boolean>;
  /**
   * Public repo slug (SHIPWRIGHT_ADMIN_PUBLIC_REPO) for the read-only task board.
   * When set, GET /public/tasks renders the task list filtered to this repo
   * without requiring authentication. When absent, /public/tasks renders in
   * degraded mode (empty table + warning notice).
   */
  publicRepo?: string;
  /**
   * Web Push (CFB-4.2), for the notification settings page's push toggle:
   * enabled only with both the service and the VAPID public key.
   */
  pushService?: PushService;
  vapidPublicKey?: string;
  /**
   * The platform's /github-enterprise API (`.request`), used by the
   * system-crons settings page to detect whether the GitHub lookup App is
   * configured. Absent → the page shows the "not configured" banner.
   */
  githubEnterpriseApi?: (
    path: string,
    init?: RequestInit,
  ) => Response | Promise<Response>;
  /** The platform's lookup-App repo lister; feeds the system-crons repo checklist (CRS-1.3). */
  githubLookup?: RepositoryLookup;
  /**
   * ACM-3.3: principal lookup (the platform PrincipalLookupService). Owner
   * emails are resolved from ownerId via one `resolveMany` per rendered page,
   * and the signed-in user's id via `findIdByEmail`. Absent → owners render
   * as "unknown owner" and Mine is unavailable.
   */
  principalLookup?: PrincipalLookup;
  /**
   * multi-account-3.2: the deployment's accounts, for the quick-add Account
   * select shown to admins when there are several. Absent → no select (the
   * task-store chooses by repo, or asks).
   */
  listAccounts?: () => Promise<QuickAddAccount[]>;
}

/**
 * `?error=` codes the coding routes redirect to the platform agent detail page
 * with; contributed to its error map via AdminUIDeps.agentDetailErrorMessages.
 */
export const CODING_AGENT_DETAIL_ERROR_MESSAGES: Record<string, string> = {
  invalid_phase: "Invalid pipeline phase.",
  phase_save_failed: "Could not save the phase methodology.",
};

// ─── Back-link validation ───────────────────────────────────────────────────

// Allowlist for the Task Detail "← Tasks" back link: a same-path /admin/tasks
// URL, optionally followed by a query string.
const TASK_LIST_BACK_HREF_PATTERN = /^\/admin\/tasks(\?[^\s]*)?$/;

// TPG-2.1: each board column is its own `?column=` query of this many cards;
// "Load more" appends the next page. `more_<column>=c1.c2` in the URL carries
// the start cursors of the pages already appended (stateless, like ?prev=).
const BOARD_PAGE_SIZE = 50;
const BOARD_MAX_LOADED_PAGES = 10;
const BOARD_CURSOR_RE = /^[A-Za-z0-9_-]+$/;

function parseBoardMore(raw: string | undefined): string[] {
  const cursors = (raw ?? "").split(".").filter((c) => c !== "");
  if (cursors.some((c) => !BOARD_CURSOR_RE.test(c))) return [];
  return cursors.slice(0, BOARD_MAX_LOADED_PAGES - 1);
}

function resolveTaskDetailBackHref(fromParam: string | undefined): string {
  return resolveBackHref(
    fromParam,
    TASK_LIST_BACK_HREF_PATTERN,
    "/admin/tasks",
  );
}

// Allowlist for the Session Detail "← Tasks" back link: either the tasks list
// (/admin/tasks) or a single task detail page (/admin/tasks/:id), each
// optionally followed by a query string — Session Detail is reachable from
// both the tasks list and a task's Session field.
const SESSION_BACK_HREF_PATTERN = /^\/admin\/tasks(\/[^/?\s]+)?(\?[^\s]*)?$/;

function resolveSessionDetailBackHref(fromParam: string | undefined): string {
  return resolveBackHref(fromParam, SESSION_BACK_HREF_PATTERN, "/admin/tasks");
}

/**
 * Resolves each task's linked PR via a live GET /prs?repo=&prNumber= lookup,
 * one request per distinct (repo, pr) pair among the given tasks, run in
 * parallel to avoid an N+1 sequential-await chain. Shared by GET /admin/tasks
 * (AXR-1.2) and GET /admin/sessions/:id (SESH-5.1), which both need the same
 * task-id → PR map. Falls back to no PR data per row if the fetcher is
 * absent, a task has no repo/pr, or a lookup throws — a failed join never
 * breaks the page, it just means the caller sees no PR data for that row.
 */
async function joinPrsByTaskId(
  tasks: TaskItem[],
  fetchTaskStorePrs:
    | ((params: URLSearchParams) => Promise<{ prs: PrListItem[] }>)
    | undefined,
): Promise<Record<string, PrListItem>> {
  const prsByTaskId: Record<string, PrListItem> = {};
  if (!fetchTaskStorePrs || tasks.length === 0) return prsByTaskId;

  const distinctPairs = new Map<string, { repo: string; pr: number }>();
  for (const t of tasks) {
    if (t.repo && t.pr) {
      distinctPairs.set(`${t.repo}#${t.pr}`, { repo: t.repo, pr: t.pr });
    }
  }
  if (distinctPairs.size === 0) return prsByTaskId;

  const pairResults = await Promise.all(
    [...distinctPairs.entries()].map(
      async ([key, { repo: r, pr: p }]): Promise<
        [string, PrListItem | undefined]
      > => {
        try {
          const result = await fetchTaskStorePrs(
            new URLSearchParams({ repo: r, prNumber: String(p) }),
          );
          return [key, result.prs[0]];
        } catch {
          return [key, undefined];
        }
      },
    ),
  );
  const prsByPairKey = new Map(pairResults);
  for (const t of tasks) {
    if (t.repo && t.pr) {
      const pr = prsByPairKey.get(`${t.repo}#${t.pr}`);
      if (pr) prsByTaskId[t.id] = pr;
    }
  }
  return prsByTaskId;
}

// ─── App factory ──────────────────────────────────────────────────────────────

export function createCodingAdminUIApp(
  deps: CodingAdminUIDeps,
): Hono<AdminUIEnv> {
  const {
    prisma,
    sessionSecret,
    appBaseUrl,
    timezone = DEFAULT_CODING_TIMEZONE,
    agentService,
    agentCronJobService,
    shipwrightLoopJobService,
    agentCronRunService,
    agentWorkQueueService,
    agentPhaseMethodologyService,
    agentMemberService,
    callerScopeResolver = memberOnlyCallerScopeResolver(agentMemberService),
    principalLookup,
    listAccounts,
    fetchTaskStoreTasks,
    fetchTaskStoreTask,
    releaseTask,
    createTask,
    patchTask,
    fetchDistinctTaskValues,
    fetchTaskStorePrs,
    fetchTaskStorePrById,
    fetchVerificationChecks,
    fetchTaskStoreSessions,
    fetchTaskStoreSession,
    patchTaskStoreSession,
    fetchIsFollowingSession,
    publicRepo,
    pushService,
    vapidPublicKey = "",
    fetchSystemCrons,
    fetchSystemCronTriggers,
    fetchLatestCronRunsByRepo,
    patchSystemCron,
    setSystemCronEnabled,
    githubEnterpriseApi,
    githubLookup,
  } = deps;

  // Push is enabled only when the service was constructed (VAPID fully set) AND
  // a public key is available for the browser — same gate as the platform UI.
  const pushEnabled = Boolean(pushService && vapidPublicKey);

  const app = new Hono<AdminUIEnv>();
  // Persists an admin's explicit `?account=` choice across pages (navbar selector).
  app.use("*", accountCookieMiddleware);
  // Per-request display timezone resolved by the platform; the boot-time
  // `timezone` is only the fallback when none was provided.
  const tzOf = (c: Context<AdminUIEnv>): string => c.var.timezone ?? timezone;

  const requireAuth = createUIAuthMiddleware(sessionSecret);
  const html = createHtmlResponder(appBaseUrl);
  const { resolveAccessibleAgents, assertAgentAccess } =
    createAgentAccessChecks({ agentService, callerScopeResolver });

  /**
   * Agent management (phase methodology, ...) is limited to platform admins
   * and the owner of the agent's own account — the same predicate the
   * platform's agent-management routes use (scopeCanManageAgent). Members
   * only use the agent.
   */
  async function assertCanManageAgent(
    agentId: string,
    userEmail: string,
    isAdmin: boolean,
  ): Promise<boolean> {
    if (isAdmin) return true;
    const [scope, agent] = await Promise.all([
      callerScopeResolver(userEmail, false),
      agentService.getDetail(agentId),
    ]);
    return scopeCanManageAgent(scope, agent?.accountId);
  }

  // SES-6.1's service — CRUD over SessionFollow + UserNotificationPrefs.
  // Constructed here (not injected) since it needs only the same `prisma`
  // dep every other in-process service already gets. `prisma` is typed
  // loosely (test doubles pass the platform's narrow PrismaLike, which lacks
  // the two models only this service touches); the real PrismaClient wired by
  // the coding extension structurally satisfies SessionFollowPrismaLike, so
  // the cast here is safe and keeps the blast radius to this one call site.
  const sessionFollowService = new SessionFollowService(
    prisma as unknown as SessionFollowPrismaLike,
  );

  // SESH-5.3: resolves whether the current user already follows a session,
  // for the detail page's Follow/Unfollow button. Defaults to a real
  // sessionFollowService.listByUser() lookup — DB-backed via the service
  // already constructed above, not an HTTP fetch, so no main.ts wiring is
  // needed. Tests inject a plain double via fetchIsFollowingSession.
  const resolveIsFollowingSession =
    fetchIsFollowingSession ??
    (async (userEmail: string, slug: string, accountId?: string) =>
      isFollowingSession(
        await sessionFollowService.listByUser(userEmail),
        slug,
        accountId,
      ));

  // ─── Merged fleet-wide queue-activity view (AAV-2.1) ─────────────────────
  // Resolves the caller's accessible agents with the same scoping as
  // /admin/agents (createAgentAccessChecks), then renders the merged cross-agent Queue &
  // Activity view directly — superseding the former AXR-3.3 behavior of
  // redirecting to the first accessible agent's own queue-activity page.
  // Zero accessible agents still falls back to the agents list rather than
  // rendering an empty merged view with no agent to switch to.

  app.get("/admin/queue-activity", requireAuth, async (c) => {
    const accessibleAgents = await resolveAccessibleAgents(
      c.var.userEmail,
      c.var.isAdmin,
    );
    if (accessibleAgents.length === 0) {
      return c.redirect("/admin/agents", 302);
    }
    // account-consistency-2.5: admins may narrow to one account's agents.
    const scopeView = await resolveTaskReadView(c.var.isAdmin, c.var.userEmail);
    const accountSel = await resolveAccountSelection(c, scopeView);
    if (accountSel.error) return accountSel.error;
    const { selectedAccountId } = accountSel;
    const agents = selectedAccountId
      ? accessibleAgents.filter((a) => a.accountId === selectedAccountId)
      : accessibleAgents;

    const agentIds = agents.map((a) => a.id);

    const outcomes = parseOutcomeParams(c.req.queries("outcome") ?? []);
    const pageRaw = c.req.query("page");
    const page = pageRaw ? Math.max(1, Number.parseInt(pageRaw, 10) || 1) : 1;
    const limit = 20;
    const offset = (page - 1) * limit;

    const queuePageRaw = c.req.query("queuePage");
    const queuePage = queuePageRaw
      ? Math.max(1, Number.parseInt(queuePageRaw, 10) || 1)
      : 1;
    const queueLimit = 20;
    const queueOffset = (queuePage - 1) * queueLimit;

    const [snapshots, runResult, loopJobs] = await Promise.all([
      agentWorkQueueService.getMany(agentIds),
      agentCronRunService.listAcrossAgents(agentIds, {
        limit,
        offset,
        outcomes,
      }),
      shipwrightLoopJobService.listShipwrightLoopJobs(agentIds),
    ]);

    const agentNames: Record<string, string> = {};
    for (const a of agents) agentNames[a.id] = a.name;

    // A missing shipwright-loop row defaults to not-loop-enabled; a present
    // row is loop-enabled only when its own enabled flag is true.
    const loopEnabledByAgentId = new Map<string, boolean>();
    for (const job of loopJobs) {
      loopEnabledByAgentId.set(job.agentId, job.enabled === true);
    }

    const mergedRows = buildMergedWorkQueueRows(
      snapshots.map((s) => ({
        agentId: s.agentId,
        items: s.items as unknown as WorkQueueItem[],
      })),
      agents.map((a) => ({
        id: a.id,
        repos: a.repos ?? [],
        loopEnabled: loopEnabledByAgentId.get(a.id) ?? false,
      })),
    );
    const queueTotal = mergedRows.length;
    const pagedRows = mergedRows.slice(queueOffset, queueOffset + queueLimit);

    return html(
      renderMergedQueueActivityPage({
        agents: agents.map((a) => ({ id: a.id, name: a.name })),
        agentNames,
        workQueueRows: pagedRows,
        workQueuePagination: {
          total: queueTotal,
          limit: queueLimit,
          page: queuePage,
        },
        runs: runResult.items,
        runsPagination: { total: runResult.total, limit, page },
        outcomes,
        userName: c.var.userEmail,
        timezone: tzOf(c),
        selectedAccountId,
      }),
    );
  });

  app.get("/admin/agents/:id/queue-activity", requireAuth, async (c) => {
    const agentId = c.req.param("id");
    // A missing agent and an inaccessible one get the same 404 so the page
    // never reveals whether an agent id exists.
    const agent = await agentService.getDetail(agentId);
    if (
      !agent ||
      !(await assertAgentAccess(agentId, c.var.userEmail, c.var.isAdmin))
    ) {
      return new Response("Not found", { status: 404 });
    }
    // account-consistency-2.5: the per-agent page honours the same scope.
    const scopeView = await resolveTaskReadView(c.var.isAdmin, c.var.userEmail);
    const accountSel = await resolveAccountSelection(c, scopeView);
    if (accountSel.error) return accountSel.error;
    const { selectedAccountId } = accountSel;
    if (selectedAccountId && agent.accountId !== selectedAccountId) {
      return new Response("Agent not found in this account", { status: 404 });
    }

    const cronId = c.req.query("cronId") || undefined;
    const outcomes = parseOutcomeParams(c.req.queries("outcome") ?? []);
    const pageRaw = c.req.query("page");
    const page = pageRaw ? Math.max(1, Number.parseInt(pageRaw, 10) || 1) : 1;
    const limit = 20;
    const offset = (page - 1) * limit;

    const [snapshot, crons, runResult, accessibleAgents] = await Promise.all([
      agentWorkQueueService.get(agentId),
      agentCronJobService.list(agentId),
      agentCronRunService.listForAgent(agentId, {
        cronId,
        outcomes,
        limit,
        offset,
      }),
      resolveAccessibleAgents(c.var.userEmail, c.var.isAdmin),
    ]);

    return html(
      renderQueueActivityPage({
        agent: { id: agent.id, name: agent.name },
        agents: (selectedAccountId
          ? accessibleAgents.filter((a) => a.accountId === selectedAccountId)
          : accessibleAgents
        ).map((a) => ({ id: a.id, name: a.name })),
        selectedAccountId,
        snapshot: snapshot
          ? {
              computedAt: snapshot.computedAt,
              items: snapshot.items as unknown as WorkQueueItem[],
            }
          : null,
        crons: crons.map((cr) => ({
          id: cr.id,
          name: cr.name,
          schedule: cr.schedule,
        })),
        runs: runResult.items,
        filters: { cronId, outcomes },
        pagination: { total: runResult.total, limit, page },
        userName: c.var.userEmail,
        timezone: tzOf(c),
      }),
    );
  });

  // ─── Phase methodology mutations ─────────────────────────────────────────

  app.post(
    "/admin/agents/:id/phase-methodology/:phase",
    requireAuth,
    async (c) => {
      const agentId = c.req.param("id");
      const phase = c.req.param("phase");
      if (
        !(await assertCanManageAgent(agentId, c.var.userEmail, c.var.isAdmin))
      ) {
        return new Response("Forbidden", { status: 403 });
      }
      if (!(AGENT_PHASES as readonly string[]).includes(phase)) {
        return c.redirect(`/admin/agents/${agentId}?error=invalid_phase`, 302);
      }
      let subagentType: string | null = null;
      try {
        const formData = await c.req.formData();
        const raw = formData.get("subagentType")?.toString().trim() ?? "";
        subagentType = raw === "" ? null : raw;
      } catch {
        return c.redirect(`/admin/agents/${agentId}`, 302);
      }
      try {
        await agentPhaseMethodologyService.upsert(agentId, phase, subagentType);
      } catch (err) {
        // The Configuration section (home of the card) shows an unrecognised ?error= value verbatim, so a
        // validation rejection's message reaches the user; the stored value
        // is untouched because upsert threw before writing.
        const error =
          err instanceof BadRequestError ? err.message : "phase_save_failed";
        return c.redirect(
          `/admin/agents/${agentId}/configuration?error=${encodeURIComponent(error)}`,
          302,
        );
      }
      return c.redirect(`/admin/agents/${agentId}`, 302);
    },
  );

  // ─── Task-store view scoping (SSP-6.8) ─────────────────────────────────────

  /**
   * ACM-7.8: how the caller may read the Tasks/PRs/Sessions/Queue views —
   * admin sees all, an owner their account, a member only the repos of their
   * agents (resolveMemberRepoScope, ACM-7.5); a failed lookup fails closed.
   */
  async function resolveTaskReadView(
    isAdmin: boolean,
    userEmail: string,
  ): Promise<TaskReadViewScope> {
    return resolveRoleViewScope(isAdmin, userEmail, {
      callerScopeResolver,
      listAgentRepos: async (ids) =>
        (await agentService.listByIds(ids)).map((a) => a.repos ?? []),
    });
  }

  /**
   * The mutation routes' scope: like resolveTaskReadView, but a member never
   * mutates (members stay read-only).
   */
  async function resolveTaskStoreView(
    isAdmin: boolean,
    userEmail: string,
  ): Promise<TaskStoreViewScope> {
    const view = await resolveTaskReadView(isAdmin, userEmail);
    return view.kind === "member" ? { kind: "none" } : view;
  }

  /** The task-store fetchers narrowed to a read view's account / repo set. */
  function storeForView(view: TaskReadViewScope) {
    const q = viewScopeQuery(view);
    return scopedTaskStore(
      q.accountId,
      q.repos,
      view.kind === "member" ? view.agentIds : undefined,
    );
  }

  /**
   * The task-store fetchers bound to one account (`?accountId=`, sent with
   * the admin token) — or unbound (every account) when `accountId` is
   * undefined. Each route reads through these, so every task-store call it
   * makes, including PR/task joins and suggestion lookups, stays in scope.
   */
  function scopedTaskStore(
    accountId: string | undefined,
    repos?: string[],
    agentIds?: string[],
  ) {
    return {
      // A member's task reads match assignee in their agents OR repo in their
      // repos (so repo-less assigned tasks show); PR reads stay repo-only.
      fetchTasks:
        fetchTaskStoreTasks &&
        ((params: URLSearchParams) =>
          fetchTaskStoreTasks(
            repos && agentIds
              ? withTaskScope(params, { agentIds, repos })
              : repos
                ? withRepos(params, repos)
                : params,
            accountId,
          )),
      fetchTask:
        fetchTaskStoreTask &&
        ((id: string) => fetchTaskStoreTask(id, accountId)),
      release: releaseTask && ((id: string) => releaseTask(id, accountId)),
      createTask:
        createTask &&
        ((body: Record<string, unknown>) => createTask(body, accountId)),
      patchTask:
        patchTask &&
        ((id: string, patch: Record<string, unknown>) =>
          patchTask(id, patch, accountId)),
      fetchDistinct:
        fetchDistinctTaskValues && (() => fetchDistinctTaskValues(accountId)),
      fetchPrs:
        fetchTaskStorePrs &&
        ((params: URLSearchParams) =>
          fetchTaskStorePrs(
            repos ? withRepos(params, repos) : params,
            accountId,
          )),
      fetchPrById:
        fetchTaskStorePrById &&
        ((id: string) => fetchTaskStorePrById(id, accountId)),
      fetchChecks:
        fetchVerificationChecks &&
        ((params: URLSearchParams) =>
          fetchVerificationChecks(params, accountId)),
    };
  }

  /** Agent-name suggestions: an account user only sees their own agents. */
  async function agentSuggestions(view: TaskReadViewScope): Promise<string[]> {
    const agents =
      view.kind === "account" || view.kind === "member"
        ? await agentService.listByIds(view.agentIds)
        : await agentService.listOptions();
    return agents.map((a) => a.name);
  }

  const NOT_FOUND = () => new Response("Not Found", { status: 404 });

  /**
   * The account choices, or null when the lookup failed (as opposed to an
   * empty list), so callers validating `?account=` can tell the two apart.
   */
  async function fetchAccountChoices(): Promise<QuickAddAccount[] | null> {
    if (!listAccounts) return [];
    try {
      return (await listAccounts()).map((a) => ({ id: a.id, name: a.name }));
    } catch {
      return null;
    }
  }

  /** multi-account-3.2: the quick-add Account choices; [] on any failure. */
  async function quickAddAccountChoices(): Promise<QuickAddAccount[]> {
    return (await fetchAccountChoices()) ?? [];
  }

  /**
   * account-consistency-2.1/2.3: admins may narrow a list page to one account
   * (`?account=`); owners/members are pinned, and a mismatched `?account=` is
   * a 403. Returns an `error` response instead of throwing.
   */
  async function resolveAccountSelection(
    c: Context<AdminUIEnv>,
    scopeView: TaskReadViewScope,
  ): Promise<
    | { error: Response }
    | {
        error?: undefined;
        selectedAccountId: string | null;
        accountChoices: QuickAddAccount[];
      }
  > {
    const fetchedAccounts =
      scopeView.kind === "all" ? await fetchAccountChoices() : [];
    const requestedAccount = new URL(c.req.url).searchParams.get(ACCOUNT_PARAM);
    // A failed account lookup must not turn a valid `?account=<id>` into a
    // misleading 400 "Unknown account" — report the outage instead.
    if (
      fetchedAccounts === null &&
      requestedAccount &&
      requestedAccount !== ALL_ACCOUNTS
    )
      return {
        error: new Response("Account lookup unavailable", { status: 503 }),
      };
    const accountChoices: QuickAddAccount[] = fetchedAccounts ?? [];
    let selectedAccountId: string | null = null;
    try {
      const selection = resolveRequestAccount(c, scopeView, accountChoices);
      if (scopeView.kind === "all") selectedAccountId = selection.accountId;
    } catch (err) {
      if (err instanceof AccountSelectionError)
        return { error: new Response(err.message, { status: err.status }) };
      throw err;
    }
    return { selectedAccountId, accountChoices };
  }

  /** Account id -> name for the admin Account column; undefined otherwise. */
  function accountNamesForAdmin(
    scopeView: TaskReadViewScope,
    choices: QuickAddAccount[],
  ): Record<string, string> | undefined {
    if (scopeView.kind !== "all") return undefined;
    return Object.fromEntries(choices.map((a) => [a.id, a.name]));
  }

  // ─── Tasks page ───────────────────────────────────────────────────────────

  app.get("/admin/tasks", requireAuth, async (c) => {
    const scopeView = await resolveTaskReadView(c.var.isAdmin, c.var.userEmail);
    if (scopeView.kind === "none")
      return new Response("Forbidden", { status: 403 });
    const accountSel = await resolveAccountSelection(c, scopeView);
    if (accountSel.error) return accountSel.error;
    const { selectedAccountId, accountChoices } = accountSel;
    const ts = selectedAccountId
      ? scopedTaskStore(selectedAccountId)
      : storeForView(scopeView);
    // AXR-1.3: the board is the default layout; ?view=table opts back into
    // the pre-redesign dense table (any other/absent value falls back to
    // the board, matching AC1's "defaults to board" requirement).
    const view: "board" | "table" =
      c.req.query("view") === "table" ? "table" : "board";
    const status = c.req.query("status") ?? undefined;
    const stateRaw = c.req.query("state");
    const state: "ready" | "in_progress" | "blocked" | "closed" | undefined =
      status
        ? undefined
        : stateRaw === "ready" ||
            stateRaw === "in_progress" ||
            stateRaw === "blocked" ||
            stateRaw === "closed"
          ? stateRaw
          : undefined;
    const session = c.req.query("session") ?? undefined;
    // c.req.query("repo") only returns the first value when the query string
    // repeats the key (?repo=a&repo=b) — use queries() to get all values, so
    // both a bookmarked single-value URL and a multiselect submission with
    // several selections round-trip correctly.
    const repo = c.req.queries("repo");
    const org = c.req.queries("org");
    const source = c.req.query("source") ?? undefined;
    const agent = c.req.query("agent") ?? undefined;
    const hitlRaw = c.req.query("hitl");
    const hitl: "true" | "false" | undefined =
      hitlRaw === "true" || hitlRaw === "false" ? hitlRaw : undefined;
    const kindRaw = c.req.query("kind");
    const kind: TaskKindFilter | undefined = TASK_KIND_FILTERS.find(
      (k) => k === kindRaw,
    );
    const ideas = c.req.query("ideas") === "1";
    // ACM-3.3: `?owner=` carries an ownerId (or `all`); a legacy bookmarked
    // email is mapped to its id. Mine = the signed-in user's member id.
    const ownerParam = await normalizeOwnerParam(
      principalLookup,
      c.req.query("owner"),
    );
    const userId = await resolveUserId(principalLookup, c.var.userEmail);
    const error = c.req.query("error") ?? undefined;
    const success = c.req.query("success") ?? undefined;
    // TPG-2.2: Prev/Next cursor paging (?cursor= + ?prev= stack). The board
    // renders one fixed window and has no pager, so it ignores both.
    const cursorState: CursorState =
      view === "board"
        ? { prev: [] }
        : parseCursorState(c.req.query("cursor"), c.req.query("prev"));
    const limit = view === "board" ? BOARD_PAGE_SIZE : 50;
    let boardColumns: Record<string, BoardColumnPage> | undefined;

    let tasks: TaskItem[] = [];
    let total = 0;
    let nextCursor: string | null = null;
    let degraded = false;
    let agentFilterActive = false;
    let distinctValues: {
      sessions: string[];
      repos: string[];
      orgs: string[];
    } | null = null;

    const fetchTasks = ts.fetchTasks;
    const fetchDistinct = ts.fetchDistinct;
    // PLU-5.2: Mine / All, same rules as the sessions list. With no
    // `?owner=`, default to Mine only when the signed-in user owns a task
    // (one best-effort limit=1 probe; any failure falls back to All).
    let ownsAny = false;
    if (ownerParam === undefined && userId && fetchTasks) {
      try {
        const probe = new URLSearchParams({
          ownerId: userId,
          limit: "1",
        });
        ownsAny = (await fetchTasks(probe)).total > 0;
      } catch {
        ownsAny = false;
      }
    }
    const ownerView = resolveOwnerView(ownerParam, userId, ownsAny);
    if (!fetchTasks) {
      degraded = true;
    } else {
      try {
        // `column` set → one board column's `?column=` query (TPG-2.1).
        const pageFetcher =
          (column?: string) =>
          async (fetchLimit: number, fetchCursor?: string) => {
            const params = new URLSearchParams();
            if (status) {
              params.set("status", status);
            } else if (state) {
              params.set("state", state);
            }
            if (column) params.set("column", column);
            if (session) params.set("session", session);
            for (const r of repo ?? []) params.append("repo", r);
            for (const o of org ?? []) params.append("org", o);
            if (source) params.set("source", source);
            if (hitl) params.set("hitl", hitl);
            if (kind) params.set("kind", kind);
            if (ownerView.mode !== "all")
              params.set("ownerId", ownerView.owner);
            params.set("limit", String(fetchLimit));
            if (fetchCursor) params.set("cursor", fetchCursor);
            params.set("sort", "desc");
            const fetched = await fetchTasks(params);
            return {
              items: fetched.tasks,
              total: fetched.total,
              nextCursor: fetched.nextCursor,
            };
          };
        const paginate = (
          fetchPage: ReturnType<typeof pageFetcher>,
          cursor: string | undefined,
        ) =>
          resolveAgentNameFilterAndPaginate<TaskItem>({
            agentName: agent,
            searchByName: (name) => agentService.searchByName(name),
            limit,
            cursor,
            matches: (t, ids) =>
              (!!t.assignee && ids.has(t.assignee)) ||
              (!!t.claimedBy && ids.has(t.claimedBy)),
            fetchPage,
          });
        const distinctPromise = fetchDistinct
          ? fetchDistinct().catch(() => null)
          : Promise.resolve(null);
        if (view === "board") {
          // One query per rendered column: first page plus every page named
          // by `more_<column>`, then a Load more link for the last cursor.
          const visible = TASK_BOARD_COLUMNS.filter(
            ({ key }) => key !== "ideas" || ideas,
          );
          const results = await Promise.all(
            visible.map(async ({ key }) => {
              const column = BOARD_COLUMN_QUERY[key] as string;
              const loaded = parseBoardMore(c.req.query(`more_${key}`));
              const pages = await Promise.all(
                [undefined, ...loaded].map((cur) =>
                  paginate(pageFetcher(column), cur),
                ),
              );
              const last = pages[pages.length - 1];
              agentFilterActive ||= last.filterActive;
              let loadMoreHref: string | null = null;
              if (last.nextCursor && pages.length < BOARD_MAX_LOADED_PAGES) {
                const u = new URL(c.req.url);
                u.searchParams.set(
                  `more_${key}`,
                  [...loaded, last.nextCursor].join("."),
                );
                loadMoreHref = `${u.pathname}${u.search}`;
              }
              const page: BoardColumnPage = {
                tasks: pages.flatMap((p) => p.items),
                total: last.total,
                loadMoreHref,
              };
              return [key, page] as const;
            }),
          );
          boardColumns = Object.fromEntries(results);
          tasks = results.flatMap(([, p]) => p.tasks);
          distinctValues = await distinctPromise;
        } else {
          const result = await paginate(pageFetcher(), cursorState.cursor);
          tasks = result.items;
          total = result.total;
          nextCursor = result.nextCursor;
          agentFilterActive = result.filterActive;
          distinctValues = await distinctPromise;
        }
      } catch {
        degraded = true;
      }
    }

    const agentIds = [
      ...new Set(
        tasks
          .flatMap((t) => [t.assignee, t.claimedBy])
          .filter((id): id is string => !!id),
      ),
    ];
    const agentNames: Record<string, string> = {};
    if (agentIds.length > 0) {
      const agents = await agentService.listByIds(agentIds);
      for (const a of agents) agentNames[a.id] = a.name;
    }

    // ACM-3.3: one batch lookup per page for every owner shown (plus the
    // specific-owner filter badge).
    const ownerEmails = await resolveOwnerEmails(principalLookup, [
      ...tasks.map((t) => t.ownerId),
      ownerView.mode === "owner" ? ownerView.owner : null,
    ]);

    // Resolve each task's linked PR (AXR-1.2) — same pattern as GET
    // /admin/prs's linkedTasksByPr join, and the single-task version at GET
    // /admin/tasks/:id, just batched.
    const prsByTaskId = await joinPrsByTaskId(tasks, ts.fetchPrs);

    // Build suggestions for autocomplete datalists only when task-store integration is active.
    // Skip the DB query entirely when fetchDistinctTaskValues is not configured.
    const suggestions =
      fetchDistinct && distinctValues
        ? {
            // A member's suggestions never expose values outside their scope.
            sessions:
              scopeView.kind === "member" ? [] : distinctValues.sessions,
            repos:
              scopeView.kind === "member"
                ? scopeView.repos
                : distinctValues.repos,
            orgs: scopeView.kind === "member" ? [] : distinctValues.orgs,
            agents: await agentSuggestions(scopeView),
          }
        : undefined;
    // multi-account-3.2: admins choose the quick-add account when there are
    // several (account users always create in their own account).
    const pageSuggestions =
      accountChoices.length > 1
        ? { ...suggestions, accounts: accountChoices }
        : suggestions;

    return html(
      renderTasksPage(
        tasks,
        {
          status,
          state,
          session,
          repo,
          org,
          source,
          agent,
          hitl,
          kind,
          ideas,
          ownerView,
        },
        degraded,
        c.var.userEmail,
        agentNames,
        {
          count: tasks.length,
          total,
          limit,
          state: cursorState,
          nextCursor,
        },
        {
          ...(error ? { error } : {}),
          ...(success ? { success } : {}),
          agentFilterActive,
          userId,
          ownerEmails,
          selectedAccountId,
          accountNames: accountNamesForAdmin(scopeView, accountChoices),
        },
        pageSuggestions,
        false,
        tzOf(c),
        prsByTaskId,
        view,
        new Date(),
        boardColumns,
      ),
    );
  });

  app.get("/admin/tasks/:id", requireAuth, async (c) => {
    const view = await resolveTaskReadView(c.var.isAdmin, c.var.userEmail);
    if (view.kind === "none") return new Response("Forbidden", { status: 403 });
    const ts = storeForView(view);
    const taskId = c.req.param("id");
    const backHref = resolveTaskDetailBackHref(c.req.query("from"));
    if (!ts.fetchTask)
      return c.redirect("/admin/tasks?error=task_store_unavailable", 302);
    let task: TaskItem | null = null;
    try {
      task = await ts.fetchTask(taskId);
    } catch {
      return c.redirect("/admin/tasks?error=task_fetch_failed", 302);
    }
    // SSP-6.8: for an account user a missing task and another account's task
    // are the same 404, so ids from other accounts can't be probed.
    if (!task && view.kind === "account") return NOT_FOUND();
    // MPV-1.2: a member gets the same 404 for a missing task and one outside
    // their scope, so existence isn't leaked.
    if (
      view.kind === "member" &&
      (!task ||
        !isTaskVisible(task, { agentIds: view.agentIds, repos: view.repos }))
    )
      return NOT_FOUND();
    if (!task) return c.redirect("/admin/tasks?error=task_not_found", 302);

    // Resolve agent IDs → names from the local admin DB
    const agentIds = [task.assignee, task.claimedBy, task.agentHint].filter(
      (id): id is string => !!id,
    );
    const agentNames: Record<string, string> = {};
    if (agentIds.length > 0) {
      const agents = await agentService.listByIds(agentIds);
      for (const a of agents) agentNames[a.id] = a.name;
    }

    // Fetch linked pull request via a live repo+prNumber lookup — failure,
    // absence of the fetcher, or the task missing repo/pr renders the page
    // without a PR section.
    let pullRequest: PullRequestItem | undefined;
    if (ts.fetchPrs && task.repo && task.pr) {
      try {
        const result = await ts.fetchPrs(
          new URLSearchParams({ repo: task.repo, prNumber: String(task.pr) }),
        );
        pullRequest = result.prs[0];
      } catch {
        // swallow — page renders without PR section
      }
    }

    // Fetch recorded verification-check outcomes (LVB-5.1) for this task —
    // absence of the fetcher or a failed lookup renders the page without a
    // Verification Checks section, never a 500.
    let verificationChecks: VerificationCheckItem[] = [];
    if (ts.fetchChecks) {
      try {
        verificationChecks = await fetchRecentVerificationChecks(
          ts.fetchChecks,
          { taskId },
        );
      } catch {
        // swallow — page renders without Verification Checks section
      }
    }

    return html(
      renderTaskDetailPage(
        task,
        c.var.userEmail,
        agentNames,
        tzOf(c),
        pullRequest,
        backHref,
        verificationChecks,
        detailNotice(c.req.query("success"), c.req.query("error")),
        await resolveOwnerEmails(principalLookup, [task.ownerId]),
      ),
    );
  });

  // ─── Quick-add and promote (INI-1.3) ───────────────────────────────────────

  const QUICK_ADD_KINDS = new Set(["initiative", "idea"]);
  const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
  const RETURN_PATTERN = /^\/admin\/tasks(\/[^/?\s]+)?(\?[^\s]*)?$/;

  /** Known flash code → banner for the task detail page. */
  function detailNotice(
    success: string | undefined,
    error: string | undefined,
  ): { kind: "success" | "error"; message: string } | undefined {
    if (success && TASK_ACTION_MESSAGES[success])
      return { kind: "success", message: TASK_ACTION_MESSAGES[success] };
    if (error && TASK_ACTION_MESSAGES[error])
      return { kind: "error", message: TASK_ACTION_MESSAGES[error] };
    return undefined;
  }

  /** Redirect to the (allowlisted) `return` path with a flash param. */
  function flashRedirect(
    c: Context<AdminUIEnv>,
    returnTo: string | undefined,
    flash: string,
  ): Response {
    const base =
      returnTo && RETURN_PATTERN.test(returnTo) ? returnTo : "/admin/tasks";
    return c.redirect(`${base}${base.includes("?") ? "&" : "?"}${flash}`, 302);
  }

  async function readForm(
    c: Context<AdminUIEnv>,
  ): Promise<Record<string, string>> {
    try {
      const data = await c.req.formData();
      const out: Record<string, string> = {};
      for (const [k, v] of data.entries()) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }

  app.post("/admin/tasks/quick-add", requireAuth, async (c) => {
    const view = await resolveTaskStoreView(c.var.isAdmin, c.var.userEmail);
    if (view.kind === "none") return new Response("Forbidden", { status: 403 });
    const ts = scopedTaskStore(
      view.kind === "account" ? view.accountId : undefined,
    );
    const form = await readForm(c);
    const returnTo = form.return;
    if (!ts.createTask)
      return flashRedirect(c, returnTo, "error=task_store_unavailable");
    const title = (form.title ?? "").trim();
    const kind = form.kind ?? "";
    const repo = (form.repo ?? "").trim();
    const description = (form.description ?? "").trim();
    const session = (form.session ?? "").trim();
    // PLU-5.2: the form pre-fills the signed-in email; a form that omits the
    // field entirely gets the same default, and a blanked field means no owner.
    const owner = (form.owner ?? c.var.userEmail ?? "").trim();
    // multi-account-3.2: an admin may name the account (blank = let the
    // task-store choose by repo); account users always write to their own.
    const chosenAccount =
      view.kind === "all" ? (form.accountId ?? "").trim() : "";
    const knownAccount =
      !chosenAccount ||
      (await quickAddAccountChoices()).some((a) => a.id === chosenAccount);
    if (
      !title ||
      !QUICK_ADD_KINDS.has(kind) ||
      (repo && !REPO_PATTERN.test(repo)) ||
      !knownAccount
    ) {
      return flashRedirect(c, returnTo, "error=quick_add_invalid");
    }
    const create = chosenAccount
      ? scopedTaskStore(chosenAccount).createTask
      : ts.createTask;
    if (!create)
      return flashRedirect(c, returnTo, "error=task_store_unavailable");
    try {
      await create({
        title,
        status: "pending",
        repo: repo || null,
        kind,
        source: "admin-quick-add",
        ...(description ? { description } : {}),
        ...(session ? { session } : {}),
        ...(owner ? { owner } : {}),
      });
    } catch (err) {
      if (err instanceof AccountChoiceRequiredError) {
        return flashRedirect(c, returnTo, "error=quick_add_choose_account");
      }
      return flashRedirect(c, returnTo, "error=quick_add_failed");
    }
    return flashRedirect(c, returnTo, "success=task_created");
  });

  app.post("/admin/tasks/:id/promote", requireAuth, async (c) => {
    const view = await resolveTaskStoreView(c.var.isAdmin, c.var.userEmail);
    if (view.kind === "none") return new Response("Forbidden", { status: 403 });
    const ts = scopedTaskStore(
      view.kind === "account" ? view.accountId : undefined,
    );
    const taskId = c.req.param("id");
    const returnTo = (await readForm(c)).return;
    if (!ts.fetchTask || !ts.patchTask)
      return flashRedirect(c, returnTo, "error=task_store_unavailable");
    let task: TaskItem | null = null;
    try {
      task = await ts.fetchTask(taskId);
    } catch {
      return flashRedirect(c, returnTo, "error=promote_failed");
    }
    if (!task && view.kind === "account") return NOT_FOUND();
    if (!task) return flashRedirect(c, returnTo, "error=task_not_found");
    const target = promoteTargetKind(task.kind);
    if (!target) return flashRedirect(c, returnTo, "error=promote_invalid");
    try {
      const updated = await ts.patchTask(taskId, { kind: target });
      if (updated === null)
        return flashRedirect(c, returnTo, "error=task_not_found");
    } catch {
      return flashRedirect(c, returnTo, "error=promote_failed");
    }
    return flashRedirect(c, returnTo, "success=task_promoted");
  });

  app.post("/admin/tasks/:id/priority", requireAuth, async (c) => {
    const view = await resolveTaskStoreView(c.var.isAdmin, c.var.userEmail);
    if (view.kind === "none") return new Response("Forbidden", { status: 403 });
    const ts = scopedTaskStore(
      view.kind === "account" ? view.accountId : undefined,
    );
    const taskId = c.req.param("id");
    const form = await readForm(c);
    const returnTo = form.return;
    if (!ts.patchTask)
      return flashRedirect(c, returnTo, "error=task_store_unavailable");
    if (!(TASK_PRIORITIES as readonly string[]).includes(form.priority ?? ""))
      return flashRedirect(c, returnTo, "error=priority_invalid");
    try {
      const updated = await ts.patchTask(taskId, { priority: form.priority });
      if (updated === null) {
        if (view.kind === "account") return NOT_FOUND();
        return flashRedirect(c, returnTo, "error=task_not_found");
      }
    } catch {
      return flashRedirect(c, returnTo, "error=priority_failed");
    }
    return flashRedirect(c, returnTo, "success=priority_updated");
  });

  app.post("/admin/tasks/:id/release", requireAuth, async (c) => {
    const view = await resolveTaskStoreView(c.var.isAdmin, c.var.userEmail);
    if (view.kind === "none") return new Response("Forbidden", { status: 403 });
    const ts = scopedTaskStore(
      view.kind === "account" ? view.accountId : undefined,
    );
    const taskId = c.req.param("id");
    if (!ts.release)
      return c.redirect("/admin/tasks?error=task_store_unavailable", 302);
    // SSP-6.8: an account user may only release a task in their own account.
    // The task-store enforces this too (?accountId= on the release call);
    // checking first turns another account's id into a clean 404.
    if (view.kind === "account") {
      let owned: TaskItem | null = null;
      try {
        owned = ts.fetchTask ? await ts.fetchTask(taskId) : null;
      } catch {
        return c.redirect("/admin/tasks?error=release_failed", 302);
      }
      if (!owned) return NOT_FOUND();
    }
    try {
      await ts.release(taskId);
    } catch {
      return c.redirect("/admin/tasks?error=release_failed", 302);
    }
    // TBF-1.1: the table row's Release button carries the list view it was
    // clicked from (e.g. ?view=table&...) as `from`, so the Task Detail page
    // we land on can hand it straight back to its own "← Tasks" link via
    // resolveTaskDetailBackHref — otherwise that link falls back to bare
    // /admin/tasks, which is the board (AXR-1.3), bouncing the user off the
    // table view they released the task from. Reuse the same allowlist
    // pattern so an unlisted `from` value can't become an open redirect.
    const fromParam = c.req.query("from");
    const validFrom =
      fromParam && TASK_LIST_BACK_HREF_PATTERN.test(fromParam)
        ? fromParam
        : undefined;
    if (!fetchTaskStoreTask) return c.redirect("/admin/tasks", 302);
    return c.redirect(
      validFrom
        ? `/admin/tasks/${taskId}?from=${encodeURIComponent(validFrom)}`
        : `/admin/tasks/${taskId}`,
      302,
    );
  });

  // ─── Sessions list (SESH-4.2) ──────────────────────────────────────────────

  registerSessionsListRoutes(app, {
    requireAuth,
    agentMemberService,
    callerScopeResolver,
    agentService,
    sessionFollowService,
    principalLookup,
    fetchTaskStoreSessions,
    fetchDistinctTaskValues,
    listAccounts: listAccounts
      ? async () => (await fetchAccountChoices()) ?? []
      : undefined,
    timezone,
    html,
  });

  /**
   * Loads a session's tasks and applies the detail page's visibility rules
   * (SESH-4.2 / ACM-7.8): an admin sees the page; an owner sees their
   * account's sessions (the fetch is account-pinned); a member sees only the
   * session's tasks in their agents' repos, and a session with none is not
   * visible (the same as a missing one, so its existence isn't leaked).
   * Visibility is skipped in degraded mode: `tasks` is empty because the task
   * store is unreachable, and the degraded page carries no session data.
   * Shared by the detail page and the Assign-to-me route (ACM-8.4).
   */
  async function loadSessionAccess(
    sessionId: string,
    view: TaskReadViewScope,
    accountId: string | undefined,
  ): Promise<{ visible: boolean; tasks: TaskItem[]; degraded: boolean }> {
    const fetchTasks = scopedTaskStore(accountId).fetchTasks;
    let tasks: TaskItem[] = [];
    let degraded = false;

    if (!fetchTasks) {
      degraded = true;
    } else if (view.kind === "none") {
      // ACM-7.8: no agents (or a failed scope lookup) sees nothing. Never
      // reads the task store.
      return { visible: false, tasks, degraded };
    } else {
      const params = new URLSearchParams();
      params.set("session", sessionId);
      // Fetch ALL tasks for the session, not one page — sessions are typically
      // a handful of tasks, well under this ceiling.
      params.set("limit", "500");
      params.set("sort", "desc");
      try {
        const result = await fetchTasks(
          view.kind === "member" ? withRepos(params, view.repos) : params,
        );
        tasks = result.tasks;
        // ACM-7.8: a member only ever sees tasks in their agents' repos — also
        // enforced here so a store that ignores `repos=` can't leak the rest.
        if (view.kind === "member") {
          tasks = tasks.filter((t) => t.repo && view.repos.includes(t.repo));
        }
      } catch {
        degraded = true;
      }
    }

    if (!degraded && view.kind === "member") {
      const derived = deriveSessionVisibilityFromTasks(tasks);
      if (
        !isSessionVisible(derived, {
          agentIds: view.agentIds,
          repos: view.repos,
          repoOnly: true,
          accountId: view.accountId ?? null,
        })
      ) {
        return { visible: false, tasks, degraded };
      }
    } else if (!degraded && view.kind === "account") {
      const derived: SessionForVisibility =
        deriveSessionVisibilityFromTasks(tasks);
      if (
        !isSessionVisible(derived, {
          agentIds: view.agentIds,
          repos: [],
          accountId: view.accountId,
        })
      ) {
        return { visible: false, tasks, degraded };
      }
    }
    return { visible: true, tasks, degraded };
  }

  /**
   * ACM-8.4: whether the caller may view a session — the detail page's exact
   * check — and the account its row lives in. Fails closed when the
   * task store is unreachable (an unverifiable session is not assignable).
   */
  async function resolveSessionViewAccess(
    isAdmin: boolean,
    userEmail: string,
    slug: string,
    accountQuery: string | undefined,
  ): Promise<{ allowed: boolean; accountId?: string; pinned?: boolean }> {
    const view = await resolveTaskReadView(isAdmin, userEmail);
    const accountId =
      view.kind === "account" || view.kind === "member"
        ? viewScopeQuery(view).accountId
        : accountQuery || undefined;
    const access = await loadSessionAccess(slug, view, accountId);
    if (!access.visible || access.degraded) return { allowed: false };
    return {
      allowed: true,
      accountId,
      pinned: view.kind === "account" || view.kind === "member",
    };
  }

  // ─── Session detail ───────────────────────────────────────────────────────

  app.get("/admin/sessions/:id", requireAuth, async (c) => {
    const sessionId = c.req.param("id");
    const backHref = resolveSessionDetailBackHref(c.req.query("from"));

    // SSP-6.8: an account user is pinned to their own account (a supplied
    // ?accountId= is ignored); a platform admin may address another
    // account's same-slug session via ?accountId= (the list links carry it).
    const view = await resolveTaskReadView(c.var.isAdmin, c.var.userEmail);
    const accountId =
      view.kind === "account" || view.kind === "member"
        ? viewScopeQuery(view).accountId
        : c.req.query("accountId") || undefined;
    const ts = scopedTaskStore(accountId);
    const access = await loadSessionAccess(sessionId, view, accountId);
    if (!access.visible) return new Response("Not Found", { status: 404 });
    const { tasks, degraded } = access;

    // SESH-5.1: resolve each waiting-candidate task's linked PR so
    // renderSessionDetailPage can classify "pr_blocked" rows — a failed join
    // never breaks the page, it just means no task classifies that way.
    const prsByTaskId = await joinPrsByTaskId(tasks, ts.fetchPrs);

    // PLU-5.1: owner, repos and documents come from the session record in the
    // task store (never GitHub). Best-effort — a failure just omits them.
    let sessionInfo: (SessionOwnership & { repos?: string[] }) | undefined;
    if (!degraded && fetchTaskStoreSession) {
      try {
        sessionInfo =
          (await fetchTaskStoreSession(sessionId, accountId)) ?? undefined;
        if (sessionInfo?.repos && view.kind === "member") {
          sessionInfo = {
            ...sessionInfo,
            repos: sessionInfo.repos.filter((r) => view.repos.includes(r)),
          };
        }
      } catch {
        sessionInfo = undefined;
      }
    }

    // SESH-5.2: the ?success=/?error= flash-message convention used
    // elsewhere in this file (e.g. the agent detail page's
    // ?success=manifest_synced handling) — set by
    // registerSessionAdminActionsRoutes()'s archive/unarchive/rename
    // redirects below.
    const successParam = c.req.query("success");
    const errorParam = c.req.query("error");
    const notice = successParam
      ? {
          kind: "success" as const,
          message: SESSION_ADMIN_ACTION_MESSAGES[successParam] ?? successParam,
        }
      : errorParam
        ? {
            kind: "error" as const,
            message: SESSION_ADMIN_ACTION_MESSAGES[errorParam] ?? errorParam,
          }
        : undefined;

    // SESH-5.3: best-effort follow-state lookup for the button's initial
    // render. Independent of the task-store `degraded` flag (it's a
    // DB-backed lookup, not a task-store fetch) — fail open to "not
    // following" on error since this is just button display state, not a
    // security check (the follow route itself enforces visibility).
    let isFollowing = false;
    try {
      isFollowing = await resolveIsFollowingSession(
        c.var.userEmail,
        sessionId,
        accountId,
      );
    } catch {
      isFollowing = false;
    }

    // ACM-3.3: show the session owner as a resolved email (one lookup).
    // ACM-8.4: offer "Assign to me" unless the caller already owns it.
    let canAssignToMe = false;
    if (sessionInfo) {
      const callerId = await resolveUserId(principalLookup, c.var.userEmail);
      const alreadyMine = sessionInfo.ownerId
        ? callerId !== null && sessionInfo.ownerId === callerId
        : sessionInfo.owner?.trim().toLowerCase() ===
          c.var.userEmail.trim().toLowerCase();
      canAssignToMe = !degraded && !alreadyMine;
      const emails = await resolveOwnerEmails(principalLookup, [
        sessionInfo.ownerId,
      ]);
      sessionInfo = {
        ...sessionInfo,
        owner: ownerCellText(sessionInfo.ownerId, sessionInfo.owner, emails),
      };
    }

    return html(
      renderSessionDetailPage(
        sessionId,
        tasks,
        c.var.userEmail,
        degraded,
        backHref,
        prsByTaskId,
        // SSP-6.8: account users may rename/archive their own sessions.
        c.var.isAdmin || view.kind === "account",
        notice,
        isFollowing,
        view.kind === "all" && accountId
          ? `?accountId=${encodeURIComponent(accountId)}`
          : "",
        sessionInfo,
        canAssignToMe,
      ),
    );
  });

  // ─── Session follow (SESH-6.2) ─────────────────────────────────────────────

  registerSessionFollowRoutes(app, {
    requireAuth,
    sessionFollowService,
    agentMemberService,
    callerScopeResolver,
    agentService,
    fetchTaskStoreSession,
  });

  // ─── Session admin actions: archive/unarchive/rename (SESH-5.2) ───────────

  registerSessionAdminActionsRoutes(app, {
    requireAuth,
    patchTaskStoreSession,
    callerScopeResolver,
    resolveSessionViewAccess,
  });

  // ─── Notification settings (SESH-6.3) ─────────────────────────────────────

  registerSessionSettingsRoutes(app, {
    requireAuth,
    sessionFollowService,
    pushEnabled,
    vapidPublicKey,
    pushService,
    timezone,
    html,
  });

  // ─── System-cron settings (SCR-1.4) ───────────────────────────────────────

  registerSystemCronsRoutes(app, {
    requireAuth,
    html,
    fetchSystemCrons,
    fetchSystemCronTriggers,
    fetchLatestCronRunsByRepo,
    patchSystemCron,
    setSystemCronEnabled,
    githubEnterpriseApi,
    githubLookup,
    timezone,
    listAccounts: async () =>
      (await listAccounts?.())?.map((a) => ({ id: a.id, name: a.name })) ?? [],
  });

  // ─── PRs ─────────────────────────────────────────────────────────────────

  app.get("/admin/prs", requireAuth, async (c) => {
    const view = await resolveTaskReadView(c.var.isAdmin, c.var.userEmail);
    if (view.kind === "none") return new Response("Forbidden", { status: 403 });
    const accountSel = await resolveAccountSelection(c, view);
    if (accountSel.error) return accountSel.error;
    const { selectedAccountId, accountChoices } = accountSel;
    const ts = selectedAccountId
      ? scopedTaskStore(selectedAccountId)
      : storeForView(view);
    // MPV-1.3: a member's PR list is limited to their agents' repos — the
    // user's own repo filter is intersected with that scope (never widened).
    const requestedRepos = c.req.queries("repo");
    const memberRepos =
      view.kind === "member"
        ? requestedRepos && requestedRepos.length > 0
          ? requestedRepos.filter((r) => view.repos.includes(r))
          : view.repos
        : undefined;

    const stateParam = c.req.query("state") ?? undefined;
    const reviewState = c.req.query("reviewState") ?? undefined;
    // c.req.query("repo") only returns the first value when the query string
    // repeats the key (?repo=a&repo=b) — use queries() to get all values, so
    // both a bookmarked single-value URL and a multiselect submission with
    // several selections round-trip correctly.
    const repo = requestedRepos;
    const org = c.req.queries("org");
    const taskId = c.req.query("taskId") ?? undefined;
    const blockedParam = c.req.query("blocked") ?? undefined;
    const cursorState = parseCursorState(
      c.req.query("cursor"),
      c.req.query("prev"),
    );
    const limit = 50;

    let prs: PrListItem[] = [];
    let total = 0;
    let nextCursor: string | null = null;
    let degraded = false;

    const fetchPrs = ts.fetchPrs;
    const fetchTask = ts.fetchTask;
    if (!fetchPrs) {
      degraded = true;
    } else {
      // The taskId filter is resolved live against the task-store rather than
      // forwarded as a stored `taskId=` query param (PTL-2.1) — look up the
      // task's repo+pr and filter /prs by those instead. If the task isn't
      // found, or has no linked pr, render an empty list rather than an
      // unfiltered one.
      let taskFilterRepo: string | undefined;
      let taskFilterPr: number | undefined;
      let taskFilterUnresolved = false;
      if (taskId) {
        if (!fetchTask) {
          taskFilterUnresolved = true;
        } else {
          try {
            const task = await fetchTask(taskId);
            if (
              task?.repo &&
              task.pr &&
              (view.kind !== "member" || view.repos.includes(task.repo))
            ) {
              taskFilterRepo = task.repo;
              taskFilterPr = task.pr;
            } else {
              taskFilterUnresolved = true;
            }
          } catch {
            taskFilterUnresolved = true;
          }
        }
      }

      // A user-supplied repo/org filter lives in the same <form> as the
      // taskId filter, so both can be submitted together. If the task's
      // resolved repo doesn't satisfy the user's own repo filter, the
      // combination is unsatisfiable — render an empty list rather than
      // silently overwriting (and losing) the user's repo selection.
      if (
        taskFilterRepo &&
        repo &&
        repo.length > 0 &&
        !repo.includes(taskFilterRepo)
      ) {
        taskFilterUnresolved = true;
      }

      // A member whose filter leaves no in-scope repo gets an empty list; an
      // empty repo set must never reach the task-store (it means unscoped).
      if (memberRepos && memberRepos.length === 0) taskFilterUnresolved = true;

      if (taskFilterUnresolved) {
        // Task not found / no linked pr / lookup failed / conflicts with the
        // user's own repo filter — render empty list.
        prs = [];
        total = 0;
      } else {
        const params = new URLSearchParams();
        if (stateParam) params.set("state", stateParam);
        if (reviewState) params.set("reviewState", reviewState);
        for (const r of memberRepos ?? repo ?? []) params.append("repo", r);
        for (const o of org ?? []) params.append("org", o);
        if (taskFilterRepo && taskFilterPr) {
          params.set("repo", taskFilterRepo);
          params.set("prNumber", String(taskFilterPr));
        }
        if (blockedParam === "true") params.set("blocked", "true");
        params.set("limit", String(limit));
        if (cursorState.cursor) params.set("cursor", cursorState.cursor);
        params.set("sort", "desc");
        try {
          const result = await fetchPrs(params);
          prs = result.prs;
          total = result.total;
          nextCursor = result.nextCursor ?? null;
        } catch {
          degraded = true;
        }
      }
    }

    const agentIds = [
      ...new Set(
        prs
          .flatMap((pr) => [pr.agentId, pr.claimedBy])
          .filter((id): id is string => !!id),
      ),
    ];
    const agentNames: Record<string, string> = {};
    if (agentIds.length > 0) {
      const agents = await agentService.listByIds(agentIds);
      for (const a of agents) agentNames[a.id] = a.name;
    }

    // Resolve linked task(s) per PR via a live GET /tasks?repo=&pr= lookup,
    // one request per distinct (repo, prNumber) pair, run in parallel to
    // avoid an N+1 sequential-await chain (PTL-2.1). Falls back to an empty
    // task list per row if the fetcher is absent or a lookup throws.
    const linkedTasksByPr: Record<string, TaskItem[]> = {};
    const fetchTasks = ts.fetchTasks;
    if (fetchTasks && prs.length > 0) {
      const distinctPairs = new Map<string, { repo: string; pr: number }>();
      for (const pr of prs) {
        distinctPairs.set(`${pr.repo}#${pr.prNumber}`, {
          repo: pr.repo,
          pr: pr.prNumber,
        });
      }
      const pairResults = await Promise.all(
        [...distinctPairs.entries()].map(
          async ([key, { repo: r, pr: p }]): Promise<[string, TaskItem[]]> => {
            try {
              const result = await fetchTasks(
                new URLSearchParams({ repo: r, pr: String(p) }),
              );
              return [key, result.tasks];
            } catch {
              return [key, []];
            }
          },
        ),
      );
      const tasksByPairKey = new Map(pairResults);
      for (const pr of prs) {
        linkedTasksByPr[pr.id] =
          tasksByPairKey.get(`${pr.repo}#${pr.prNumber}`) ?? [];
      }
    }

    const suggestions =
      view.kind === "member"
        ? { repos: view.repos, orgs: [] }
        : ts.fetchDistinct
          ? await ts
              .fetchDistinct()
              .then((v) => ({ repos: v.repos, orgs: v.orgs }))
              .catch(() => ({}))
          : {};

    return html(
      renderPrsPage(
        prs,
        {
          state: stateParam,
          reviewState,
          repo,
          org,
          taskId,
          blocked: blockedParam,
        },
        degraded,
        c.var.userEmail,
        agentNames,
        {
          count: prs.length,
          total,
          limit,
          state: cursorState,
          nextCursor,
        },
        tzOf(c),
        suggestions,
        linkedTasksByPr,
        new Date(),
        {
          selectedAccountId,
          accountNames: accountNamesForAdmin(view, accountChoices),
        },
      ),
    );
  });

  app.get("/admin/prs/:id", requireAuth, async (c) => {
    const view = await resolveTaskReadView(c.var.isAdmin, c.var.userEmail);
    if (view.kind === "none") return new Response("Forbidden", { status: 403 });
    const ts = storeForView(view);
    if (!ts.fetchPrById) return c.redirect("/admin/prs", 302);
    const prId = c.req.param("id");
    let pr: PrListItem | null = null;
    try {
      pr = await ts.fetchPrById(prId);
    } catch {
      return c.redirect("/admin/prs", 302);
    }
    // SSP-6.8: another account's PR id is indistinguishable from a missing one.
    if (!pr && view.kind === "account") return NOT_FOUND();
    // MPV-1.3: a member gets the same 404 for a missing PR and one outside
    // their agents' repos, so existence isn't leaked.
    if (
      view.kind === "member" &&
      (!pr || !isPrVisible(pr, { agentIds: [], repos: view.repos }))
    )
      return NOT_FOUND();
    if (!pr) return c.redirect("/admin/prs", 302);

    const agentIds = [pr.agentId, pr.claimedBy].filter(
      (id): id is string => !!id,
    );
    const agentNames: Record<string, string> = {};
    if (agentIds.length > 0) {
      const agents = await agentService.listByIds(agentIds);
      for (const a of agents) agentNames[a.id] = a.name;
    }

    // Resolve the linked task(s) via a live GET /tasks?repo=&pr= lookup,
    // mirroring the list page's per-row lookup (PTL-2.1). Falls back to an
    // empty task list if the fetcher is absent or the lookup throws.
    let linkedTasks: TaskItem[] = [];
    if (ts.fetchTasks) {
      try {
        const result = await ts.fetchTasks(
          new URLSearchParams({ repo: pr.repo, pr: String(pr.prNumber) }),
        );
        linkedTasks = result.tasks;
      } catch {
        linkedTasks = [];
      }
    }

    // Fetch recorded verification-check outcomes (LVB-5.1) for this PR —
    // absence of the fetcher or a failed lookup renders the page without a
    // Verification Checks section, never a 500.
    let verificationChecks: VerificationCheckItem[] = [];
    if (ts.fetchChecks) {
      try {
        verificationChecks = await fetchRecentVerificationChecks(
          ts.fetchChecks,
          { prId },
        );
      } catch {
        // swallow — page renders without Verification Checks section
      }
    }

    const accountParam = c.req.query(ACCOUNT_PARAM) ?? null;
    return html(
      renderPrDetailPage(
        pr,
        c.var.userEmail,
        agentNames,
        tzOf(c),
        linkedTasks,
        verificationChecks,
        view.kind === "all" && accountParam !== ALL_ACCOUNTS
          ? accountParam
          : null,
      ),
    );
  });

  // ─── Public read-only task board ──────────────────────────────────────────
  //
  // Unauthenticated GET /public/tasks — no session cookie required.
  // Scoped to publicRepo (SHIPWRIGHT_ADMIN_PUBLIC_REPO). When publicRepo is
  // absent the page renders in degraded mode (empty table + warning notice).
  // No create/edit/status-change controls are rendered (readOnly=true).
  // Mutation methods (POST/PUT/DELETE) fall through to Hono's 404 default.

  app.get("/public/tasks", publicNoAuthMiddleware, async (c) => {
    const source = c.req.query("source") ?? undefined;
    let tasks: TaskItem[] = [];
    let total = 0;
    let degraded = false;

    if (!fetchTaskStoreTasks || !publicRepo) {
      degraded = true;
    } else {
      const params = new URLSearchParams();
      params.set("repo", publicRepo);
      if (source) params.set("source", source);
      params.set("limit", "50");
      params.set("sort", "desc");
      try {
        const result = await fetchTaskStoreTasks(params);
        tasks = result.tasks;
        total = result.total;
      } catch {
        degraded = true;
      }
    }

    return html(
      renderTasksPage(
        tasks,
        { repo: publicRepo, source },
        degraded,
        "",
        {},
        {
          count: tasks.length,
          total,
          limit: 50,
          state: { prev: [] },
        },
        undefined,
        undefined,
        true, // readOnly
        timezone,
      ),
      // The PWA manifest's scope is /admin/ — this unauthenticated public
      // board must never reference /admin/ URLs at all.
      { includePwaTags: false },
    );
  });

  return app;
}
