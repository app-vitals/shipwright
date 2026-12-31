/**
 * admin/src/coding/admin-ui-system-crons.ts
 * GET/POST /admin/settings/system-crons — settings page (platform admins and
 * account owners; members and users with no account get 404) for the
 * task-store's system-cron definitions (SCR-1.4): an enable toggle, repo scope,
 * and the platform-owned name/schedule/templates shown read-only on built-in
 * definitions (the task store rejects edits with 422). Custom crons can be
 * created (disabled, UTC), edited (every field but the id) and deleted (with
 * their trigger history; filed tasks stay) on the same page via POST, PATCH and
 * DELETE /system-crons; form errors render on the form and nothing is saved.
 * The repo checklist and the scheduler share one resolver
 * (system-cron-repo-source.ts): the GitHub lookup App's listing when it is
 * configured, else the repos of this account's loop-enabled agents, so the
 * page needs no lookup App (no banner; the list says where it comes from).
 *
 * Each definition also lists its last 5 triggers (SCR-1.10) via the SCR-1.9
 * GET /system-crons/:id/triggers; a failed fetch renders an inline note for
 * that cron only. Skipped ticks are not shown.
 *
 * A cron with a blocked scan task is marked failing, per repo, with the reason
 * and since when, until the task leaves `blocked` or a later run succeeds
 * (system-cron-failures.ts).
 *
 * A thin UI over the SCR-1.1 task-store endpoints (GET /system-crons, PATCH
 * /system-crons/:id, POST /system-crons/:id/{enable,disable}) via the injected
 * fetchers. Without them the page renders in degraded mode.
 */

import type { AdminUIEnv } from "@app-vitals/agent-admin/ui";
import {
  escapeHtml,
  getSettingsNav,
  renderAdminPage,
  renderInfoTip,
  renderSettingsLayout,
  type SettingsNav,
  sourceLabel,
} from "@app-vitals/agent-admin/ui";
import type { Context, Hono, MiddlewareHandler } from "hono";
import {
  SYSTEM_CRONS_DOCS_URL,
  systemCronDocs,
} from "../../../plugins/shipwright/scripts/system-cron-text.ts";
import {
  ACCOUNT_PARAM,
  AccountSelectionError,
  renderResolvedAccountMarker,
  resolveRequestAccount,
  type SelectableAccount,
} from "./account-selector.ts";
import {
  HELP_GLOSSARY_URL,
  lookupHelp,
  renderHelpTip,
} from "./help-catalogue.ts";
import {
  type BlockedSystemCronTask,
  type CronRepoFailure,
  cronFailures,
} from "./system-cron-failures.ts";
import {
  collectCronForm,
  collectMaxOpenTasksForm,
  collectScopeForm,
} from "./system-cron-form.ts";
import {
  resolveAccountRepos,
  resolveCronScope,
} from "./system-cron-repo-source.ts";
import {
  formatMetrics,
  formatScheduledFor,
  formatTriggerRow,
  orderRepoHistory,
  pickRepoRun,
  RECENT_RUNS_LIMIT,
  type RepoRunHistory,
  type RepoRunSummary,
  recentTriggers,
  type SystemCronTrigger,
  shortSha,
  summarizeRepoHistory,
} from "./system-cron-runs.ts";
import { nextSlot } from "./system-cron-schedule.ts";
import {
  DEFAULT_ACCOUNT_ID,
  detectStranded,
  type MoveResult,
  moveStranded,
  type StrandedDetection,
} from "./system-cron-stranded.ts";
import type { RoleViewScope } from "./view-scope.ts";

export const SYSTEM_CRONS_SETTINGS_PATH = "/admin/settings/system-crons";
export const MOVE_STRANDED_PATH = `${SYSTEM_CRONS_SETTINGS_PATH}/move-stranded`;
export const GITHUB_ENTERPRISE_SETTINGS_PATH =
  "/admin/settings/github-enterprise";

/** A system-cron definition as returned by the task-store. */
export interface SystemCronItem {
  id: string;
  name: string;
  schedule: string;
  timezone: string;
  enabled: boolean;
  titleTemplate: string;
  descriptionTemplate: string;
  /** CRS-2.2 — owning account; selects which account's repo listing feeds the checklist. */
  accountId?: string | null;
  /** True for a platform-shipped cron; absent or false means a custom cron. */
  builtIn?: boolean;
  /** CRS-1.1; absent on older stores, which means 'all'. */
  repoScope?: "all" | "selected";
  repos?: string[];
  /** Cap on unfinished tasks per repo; absent on older stores (no input shown). */
  maxOpenTasks?: number;
}

/** Structural match for the platform's GithubLookupService (listRepositories). */
export interface RepositoryLookup {
  listRepositories(accountId?: string | null): Promise<{
    configured: boolean;
    repos: { fullName: string; archived: boolean }[];
    /** Cache state; absent on older platform versions (treated as ready). */
    syncState?: "syncing" | "ready" | "stale" | "failed";
    fetchedAt?: string | number | Date | null;
    progress?: { reposSeen: number; totalCount?: number | null } | null;
  }>;
}

type RepoEntry = { fullName: string; archived: boolean };

/** What the checklist knows about an account's repo listing. */
export type RepoListing =
  | { state: "unconfigured" | "failed" }
  | {
      /** No lookup App: the repos of the account's loop-enabled agents. */
      state: "agents";
      repos: RepoEntry[];
    }
  | {
      state: "ready" | "syncing" | "stale";
      repos: RepoEntry[];
      fetchedAt?: string | number | Date | null;
      progress?: { reposSeen: number; totalCount?: number | null } | null;
    };

/** Maps a lookup result onto a RepoListing; unknown/absent syncState means ready. */
export function toRepoListing(
  r: Awaited<ReturnType<RepositoryLookup["listRepositories"]>>,
): RepoListing {
  if (!r.configured) return { state: "unconfigured" };
  if (r.syncState === "failed" && r.repos.length === 0)
    return { state: "failed" };
  const state =
    r.syncState === "syncing" || r.syncState === "stale"
      ? r.syncState
      : r.syncState === "failed"
        ? "stale"
        : "ready";
  return {
    state,
    repos: r.repos,
    fetchedAt: r.fetchedAt,
    progress: r.progress,
  };
}

function ago(at: string | number | Date | null | undefined, now: number) {
  const t = at == null ? Number.NaN : new Date(at).getTime();
  if (Number.isNaN(t)) return "a while ago";
  const m = Math.max(0, Math.round((now - t) / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

export interface SystemCronsFetchers {
  /** Every fetcher is account-scoped: the page renders one account at a time. */
  fetchSystemCrons?: (
    accountId: string,
  ) => Promise<{ systemCrons: SystemCronItem[] }>;
  patchSystemCron?: (
    id: string,
    patch: {
      name?: string;
      schedule?: string;
      titleTemplate?: string;
      descriptionTemplate?: string;
      repoScope?: "all" | "selected";
      repos?: string[];
      maxOpenTasks?: number;
    },
    accountId: string,
  ) => Promise<unknown>;
  /** POST /system-crons; rejects with a `.status` + message when the store refuses. */
  createSystemCron?: (
    body: {
      id: string;
      name: string;
      schedule: string;
      timezone?: string;
      enabled?: boolean;
      titleTemplate: string;
      descriptionTemplate: string;
      repoScope?: "all" | "selected";
      repos?: string[];
      maxOpenTasks?: number;
    },
    accountId: string,
  ) => Promise<unknown>;
  /** DELETE /system-crons/:id; resolves null when the cron is not found. */
  deleteSystemCron?: (id: string, accountId: string) => Promise<unknown>;
  setSystemCronEnabled?: (
    id: string,
    enabled: boolean,
    accountId: string,
  ) => Promise<unknown>;
  fetchSystemCronTriggers?: (
    id: string,
    limit: number,
    accountId: string,
  ) => Promise<{ triggers: SystemCronTrigger[] }>;
  /** GET /cron-runs/latest-by-repo: newest run per repo for one cron, one call. */
  fetchLatestCronRunsByRepo?: (
    cronId: string,
    accountId: string,
  ) => Promise<{ runs: RepoRunSummary[] }>;
  /** Every blocked system-cron scan task in the account. */
  fetchBlockedSystemCronTasks?: (
    accountId: string,
  ) => Promise<BlockedSystemCronTask[]>;
  /**
   * Repos covered by a loop-enabled agent in the account: the same helper the
   * scheduler uses (listAccountCoveredRepos). Absent or failing → no coverage
   * warnings are shown.
   */
  fetchCoveredRepos?: (accountId: string) => Promise<string[]>;
}

/** A cron's recent triggers, or `null` when the fetch failed (or isn't wired). */
export type RecentRuns = SystemCronTrigger[] | null;

export interface SystemCronsDeps extends SystemCronsFetchers {
  requireAuth: MiddlewareHandler<AdminUIEnv>;
  html: (content: string, opts?: { status?: number }) => Response;
  /** No longer read: the page does not depend on the lookup App being configured. */
  githubEnterpriseApi?: (
    path: string,
    init?: RequestInit,
  ) => Response | Promise<Response>;
  /** Feeds the repo checklist (CRS-1.3); absent/unconfigured → degraded checklist. */
  githubLookup?: RepositoryLookup;
  /** Repos covered by a loop-enabled agent in the account; the list when there is no lookup App. */
  coveredRepos?: (accountId: string) => Promise<string[]>;
  /**
   * The caller's role view (resolveRoleViewScope): admin -> `all`, owner ->
   * `account`; anything else gets 404. Absent: admins only.
   */
  resolveViewScope?: (
    isAdmin: boolean,
    userEmail: string,
  ) => Promise<RoleViewScope>;
  /** The accounts the platform admin may pick from; absent → none. */
  listAccounts?: () => Promise<SelectableAccount[]>;
  /** Deployment-default display timezone, used when the request has none. */
  timezone?: string;
}

const DEFAULT_TIMEZONE = "UTC";

const NOTICES: Record<string, string> = {
  enabled: "System cron enabled.",
  disabled: "System cron disabled.",
  saved: "Scope saved.",
  updated: "System cron saved.",
  created: "Custom cron created. It is disabled until you enable it.",
  deleted: "Custom cron deleted.",
};

const ERRORS: Record<string, string> = {
  task_store_unavailable: "The task store is not configured.",
  not_found: "That system cron no longer exists in this account.",
  update_failed: "The task store rejected the update.",
  accounts_unavailable: "Accounts could not be loaded.",
  built_in_undeletable:
    "Built-in crons cannot be deleted; disable the cron instead.",
  delete_failed: "The task store could not delete that cron.",
  create_failed: "The task store rejected the new cron.",
};

// ─── Rendering ────────────────────────────────────────────────────────────────

interface PageOpts {
  userEmail: string;
  nav: SettingsNav;
  crons: SystemCronItem[];
  /** Recent triggers keyed by cron id; a missing/null entry renders the fetch-failure note. */
  recentRuns?: Record<string, RecentRuns>;
  /** Latest run per repo, keyed by cron id (PCR-5.1); a missing cron entry hides the table. */
  repoHistory?: Record<string, RepoRunHistory>;
  /** Failing repos keyed by cron id; a cron with none has no entry or []. */
  failures?: Record<string, CronRepoFailure[]>;
  /** The blocked-task read failed, so no cron can be marked failing. */
  failuresUnavailable?: boolean;
  /** Repos a loop-enabled agent covers; undefined when unknown (no warnings). */
  coveredRepos?: string[];
  /** Id of the one cron card to render open (`?cron=`); unknown ids open nothing. */
  openCron?: string;
  /** Platform admins keep the account selector; owners are fixed to their account. */
  viewer?: "admin" | "owner";
  /** The one account this page renders; null when there is none to show. */
  account: SelectableAccount | null;
  /** IANA timezone the next run is rendered in (the viewer's, else the deployment default). */
  timezone?: string;
  /** Clock for the next-run computation; defaults to the current time. */
  now?: Date;
  degraded: boolean;
  notice?: string;
  error?: string;
  warnings?: string[];
  /** Platform admins only: crons enabled in default while one named account exists. */
  stranded?: StrandedDetection | null;
  /** Submitted-but-invalid values, keyed by cron id, to re-fill the form. */
  draft?: {
    /** Cron id, or NEW_CRON_FORM for the create form. */
    id: string;
    /** The id typed into the create form. */
    cronId?: string;
    repoScope?: string;
    repos?: string[];
    name?: string;
    schedule?: string;
    titleTemplate?: string;
    descriptionTemplate?: string;
    maxOpenTasks?: string;
    /** Validation errors, shown on the form they belong to. */
    error?: string;
  };
  /**
   * The page's account's repos (CRS-2.2): the lookup App's listing, else its
   * agents' repos. Absent means neither source is wired.
   */
  repoListing?: RepoListing;
}

function scopeSummary(c: SystemCronItem): string {
  if ((c.repoScope ?? "all") === "all") return "All repositories";
  const n = c.repos?.length ?? 0;
  return `${n} ${n === 1 ? "repo" : "repos"}`;
}

function repoListNote(listing: RepoListing | undefined): string {
  const style =
    "font-size:12px;color:var(--vos-text-muted, #6b7280);margin:4px 0";
  if (!listing || listing.state === "unconfigured") return "";
  if (listing.state === "failed")
    return `<p data-repo-list="failed" class="alert alert-warning" style="margin:4px 0">The last repository refresh failed, so the list is unavailable; only the current selection is shown.</p>`;
  if (listing.state === "syncing") {
    const p = listing.progress;
    const prog = p ? ` (${p.reposSeen} of ${p.totalCount ?? "?"})` : "";
    return `<p data-repo-list="syncing" class="alert alert-info" style="margin:4px 0">Syncing repositories${prog}; the list below is partial.</p>`;
  }
  if (listing.state === "agents")
    return `<p data-repo-list="agents" style="${style}">This list comes from this account's agents.</p>`;
  if (listing.state === "stale")
    return `<p data-repo-list="stale" style="${style}">Stale, synced ${escapeHtml(ago(listing.fetchedAt, Date.now()))}.</p>`;
  return "";
}

function renderScopeControl(
  c: SystemCronItem,
  draft: PageOpts["draft"],
  listing: RepoListing | undefined,
): string {
  const cid = escapeHtml(c.id);
  const scope = (draft?.repoScope ?? c.repoScope ?? "all") as string;
  const selected = new Set(draft?.repos ?? c.repos ?? []);
  const list = listing && "repos" in listing ? listing.repos : null;
  const known = new Map((list ?? []).map((r) => [r.fullName, r]));
  // Selected repos absent from the listing stay visible (and flagged) so a
  // save never silently drops them. With no listing, the selection is all we have.
  const missing = [...selected].filter((r) => !known.has(r));
  const rows = [
    ...missing.map((r) => ({
      fullName: r,
      archived: false,
      flag:
        listing?.state === "agents"
          ? "no agent covers this repo"
          : list && listing?.state === "ready"
            ? "not in the current listing"
            : "",
    })),
    ...(list ?? []).map((r) => ({ ...r, flag: "" })),
  ]
    .map((r) => {
      const flags = [
        r.flag
          ? `<span class="badge" data-repo-flag="missing">${escapeHtml(r.flag)}</span>`
          : "",
        r.archived ? `<span class="badge badge-gray">archived</span>` : "",
      ].join(" ");
      return `<label data-repo-row data-repo-name="${escapeHtml(r.fullName.toLowerCase())}" style="display:flex;align-items:center;gap:8px;padding:2px 0;font-size:13px"><input type="checkbox" name="repos" value="${escapeHtml(r.fullName)}"${selected.has(r.fullName) ? " checked" : ""} /> <span>${escapeHtml(r.fullName)}</span> ${flags}</label>`;
    })
    .join("");
  const note = repoListNote(listing);
  const emptyRows =
    listing?.state === "agents"
      ? `<p data-repo-list="no-agents" class="empty-state" style="margin:4px 0">No agent in this account has the loop enabled with repositories yet, so there are no repositories to choose from. Add repositories to an agent and turn its loop on.</p>`
      : `<p class="empty-state" style="margin:4px 0">No repositories to show.</p>`;
  return `<fieldset class="form-group" data-repo-scope="${cid}" style="border:0;padding:0;margin:0 0 12px">
    <legend class="form-label">Repositories</legend>
    <label style="display:block;font-size:13px"><input type="radio" name="repoScope" value="all"${scope === "all" ? " checked" : ""} /> All repositories <span style="color:var(--vos-text-muted, #6b7280)">(current and future)</span></label>
    <label style="display:block;font-size:13px"><input type="radio" name="repoScope" value="selected"${scope === "selected" ? " checked" : ""} /> Only select repositories</label>
    <div data-repo-checklist style="margin-top:8px">
      <input type="search" class="form-input" data-repo-search placeholder="Search repositories" aria-label="Search repositories" />
      ${note}
      <div style="max-height:200px;overflow:auto;margin-top:6px">${rows || emptyRows}</div>
    </div>
  </fieldset>`;
}

/** The cap input; nothing when the store reports no value, so none is sent back. */
function renderMaxOpenTasks(
  c: SystemCronItem,
  draft: PageOpts["draft"],
): string {
  const value = draft?.maxOpenTasks ?? c.maxOpenTasks;
  if (value === undefined) return "";
  return `<div class="form-group"><label class="form-label">Max open tasks per repository <input class="form-input" type="number" name="maxOpenTasks" min="1" max="2147483647" step="1" required value="${escapeHtml(String(value))}" /></label></div>`;
}

const SCOPE_SCRIPT = `<script>
(function() {
  function sync(fs) {
    var sel = fs.querySelector('input[name="repoScope"][value="selected"]');
    var box = fs.querySelector('[data-repo-checklist]');
    if (box && sel) box.style.display = sel.checked ? '' : 'none';
  }
  var sets = document.querySelectorAll('[data-repo-scope]');
  for (var i = 0; i < sets.length; i++) sync(sets[i]);
  document.addEventListener('change', function(e) {
    var fs = e.target && e.target.closest && e.target.closest('[data-repo-scope]');
    if (fs) sync(fs);
  });
  function applyHistory(card) {
    var tb = card.querySelector('tbody');
    var o = card.querySelector('[data-history-outcome]');
    var sSel = card.querySelector('[data-history-sort]');
    var q = card.querySelector('[data-history-search]');
    if (!tb || !o || !sSel || !q) return;
    var f = o.value, sort = sSel.value, term = q.value.toLowerCase();
    var rows = Array.prototype.slice.call(tb.querySelectorAll('tr[data-repo-run]'));
    var idx = rows.map(function(r, i) { return i; });
    function show(r) {
      var st = r.getAttribute('data-state');
      var ok = f === 'all' ||
        (f === 'has' && (st === 'ran' || st === 'failed' || st === 'unavailable')) ||
        (f === 'failed' && st === 'failed') ||
        (f === 'no_op' && r.getAttribute('data-outcome') === 'no_op') ||
        (f === 'never' && st === 'never');
      return ok && (r.getAttribute('data-repo-name') || '').toLowerCase().indexOf(term) !== -1;
    }
    function key(r) {
      return { never: r.getAttribute('data-state') === 'never', name: (r.getAttribute('data-repo-name') || '').toLowerCase(), at: r.getAttribute('data-finished-at') || '', failed: r.getAttribute('data-state') === 'failed' };
    }
    var keys = rows.map(key);
    idx.sort(function(a, b) {
      var x = keys[a], y = keys[b];
      if (x.never !== y.never) return x.never ? 1 : -1;
      var c = 0;
      if (sort === 'oldest') c = x.at < y.at ? -1 : x.at > y.at ? 1 : 0;
      else if (sort === 'az') c = x.name < y.name ? -1 : x.name > y.name ? 1 : 0;
      else {
        if (sort === 'failedfirst' && x.failed !== y.failed) return x.failed ? -1 : 1;
        c = x.at < y.at ? 1 : x.at > y.at ? -1 : 0;
      }
      return c || a - b;
    });
    for (var i = 0; i < idx.length; i++) {
      var r = rows[idx[i]];
      r.hidden = !show(r);
      tb.appendChild(r);
    }
  }
  function onHistory(e) {
    var t = e.target;
    if (!t || !t.hasAttribute) return;
    if (!t.hasAttribute('data-history-search') && !t.hasAttribute('data-history-outcome') && !t.hasAttribute('data-history-sort')) return;
    var card = t.closest('[data-repo-history]');
    if (card) applyHistory(card);
  }
  document.addEventListener('input', onHistory);
  document.addEventListener('change', onHistory);
  var cards = document.querySelectorAll('[data-repo-history="table"]');
  for (var j = 0; j < cards.length; j++) applyHistory(cards[j]);
  document.addEventListener('input', function(e) {
    var t = e.target;
    if (!t || !t.hasAttribute || !t.hasAttribute('data-repo-search')) return;
    var q = t.value.toLowerCase();
    var rows = t.closest('[data-repo-checklist]').querySelectorAll('[data-repo-row]');
    for (var i = 0; i < rows.length; i++) {
      rows[i].style.display = rows[i].getAttribute('data-repo-name').indexOf(q) === -1 ? 'none' : 'flex';
    }
  });
})();
</script>`;

function renderRecentRuns(runs: RecentRuns | undefined): string {
  const heading = `<div class="form-label" style="margin-top:16px">Recent runs</div>`;
  if (!runs) {
    return `<div data-recent-runs="error">${heading}<p style="font-size:12px;color:var(--vos-text-muted, #6b7280);margin:4px 0 0">Recent runs are unavailable right now.</p></div>`;
  }
  if (runs.length === 0) {
    return `<div data-recent-runs="empty">${heading}<p class="empty-state" style="margin:4px 0 0">This cron has not fired yet.</p></div>`;
  }
  const rows = recentTriggers(runs)
    .map((t) => `<li>${escapeHtml(formatTriggerRow(t))}</li>`)
    .join("");
  return `<div data-recent-runs="list">${heading}<ul style="font-size:13px;margin:4px 0 0;padding-left:20px">${rows}</ul></div>`;
}

/** Repos in `scope` that no loop-enabled agent covers (exact match, as the scheduler does). */
export function uncoveredRepos(
  scope: readonly string[],
  covered: readonly string[],
): string[] {
  const have = new Set(covered);
  return scope.filter((r) => !have.has(r));
}

/** Warning for an enabled cron nobody will work, or "" when covered or unknown. */
function renderCoverageWarning(c: SystemCronItem, opts: PageOpts): string {
  if (!c.enabled || !opts.coveredRepos) return "";
  const style = `style="font-size:13px;margin:0 0 12px"`;
  if (opts.coveredRepos.length === 0) {
    return `<div class="alert alert-warning" data-coverage-warning="no-agents" ${style}>This cron is enabled, but no agent in this account has the shipwright loop enabled, so nothing will do its work. Enable the shipwright loop on an agent that has repos configured, or disable this cron.</div>`;
  }
  const missing = uncoveredRepos(
    resolveCronScope(c, opts.repoListing).sort(),
    opts.coveredRepos,
  );
  if (missing.length === 0) return "";
  const items = missing
    .map((r) => `<li data-uncovered-repo>${escapeHtml(r)}</li>`)
    .join("");
  return `<div class="alert alert-warning" data-coverage-warning="uncovered-repos" ${style}>These repositories are in this cron's scope, but no loop-enabled agent in this account covers them, so the cron will not run for them. Add each repository to a loop-enabled agent, or remove it from this cron's scope.<ul style="margin:4px 0 0;padding-left:20px">${items}</ul></div>`;
}

const HISTORY_CONTROLS = `<div data-history-controls style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;font-size:13px"><select class="form-input" data-history-outcome aria-label="Filter by outcome"><option value="has" selected>Has run</option><option value="failed">Failed</option><option value="no_op">No-op</option><option value="never">Never run</option><option value="all">All</option></select><input type="search" class="form-input" data-history-search placeholder="Search repositories" aria-label="Search run history by repository" /><select class="form-input" data-history-sort aria-label="Sort run history"><option value="newest" selected>Last run newest</option><option value="oldest">Last run oldest</option><option value="az">Repository A-Z</option><option value="failedfirst">Outcome failed-first</option></select></div>`;

function renderRepoHistory(repos: string[], history: RepoRunHistory): string {
  const heading = `<div class="form-label" style="margin-top:16px">Run history by repository</div>`;
  if (repos.length === 0) {
    return `<div data-repo-history="empty">${heading}<p class="empty-state" style="margin:4px 0 0">No repositories in scope.</p></div>`;
  }
  const sum = summarizeRepoHistory(repos, history);
  const noRuns = sum.ran + sum.failed === 0;
  const rows = orderRepoHistory(repos, history)
    .map((repo) => {
      const run = history[repo];
      const name = `<td>${escapeHtml(repo)}</td>`;
      if (run === undefined)
        return `<tr data-repo-run="${escapeHtml(repo)}" data-state="unavailable" data-repo-name="${escapeHtml(repo)}" data-outcome="unavailable" data-finished-at="">${name}<td colspan="4">Unavailable</td></tr>`;
      if (run === null)
        return `<tr data-repo-run="${escapeHtml(repo)}" data-state="never" data-repo-name="${escapeHtml(repo)}" data-outcome="never" data-finished-at="" hidden>${name}<td colspan="4">never run</td></tr>`;
      const failed = run.outcome === "failed";
      const outcome = failed
        ? `<span class="badge" data-run-failed style="color:var(--vos-danger, #b91c1c)">failed</span>`
        : escapeHtml(run.outcome === "no_op" ? "no-op" : run.outcome);
      return `<tr data-repo-run="${escapeHtml(repo)}" data-state="${failed ? "failed" : "ran"}" data-repo-name="${escapeHtml(repo)}" data-outcome="${escapeHtml(run.outcome)}" data-finished-at="${escapeHtml(run.finishedAt)}">${name}<td>${escapeHtml(formatScheduledFor(run.finishedAt))}</td><td>${outcome}</td><td><code>${escapeHtml(shortSha(run.commitSha))}</code></td><td>${escapeHtml(formatMetrics(run.metrics))}</td></tr>`;
    })
    .join("");
  const summary = `Run history by repository — ${sum.ran} ran · ${sum.failed} failed · ${sum.never} never run`;
  const note = noRuns
    ? `<p class="empty-state" data-repo-history-empty style="margin:4px 0 0">No runs yet — ${repos.length} ${repos.length === 1 ? "repository" : "repositories"} in scope</p>`
    : "";
  return `<div data-repo-history="table" style="margin-top:16px"><div class="form-label">${escapeHtml(summary)}</div>${note}${HISTORY_CONTROLS}<table style="font-size:13px;width:100%;margin-top:4px"><thead><tr><th align="left">Repository</th><th align="left">Last run</th><th align="left">Outcome</th><th align="left">Commit</th><th align="left">Metrics</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** Longest failure reason shown, in characters. */
const REASON_LIMIT = 500;

/** The repos this cron is failing for, or "" when it is failing for none. */
function renderFailures(failures: CronRepoFailure[]): string {
  if (failures.length === 0) return "";
  const items = failures
    .map((f) => {
      const reason =
        f.reason.length > REASON_LIMIT
          ? `${f.reason.slice(0, REASON_LIMIT)}…`
          : f.reason;
      const since = f.since
        ? `since ${escapeHtml(formatScheduledFor(f.since))}`
        : "since an unknown time";
      return `<li data-cron-failure="${escapeHtml(f.repo)}"><strong>${escapeHtml(f.repo)}</strong> ${since}: ${escapeHtml(reason)}</li>`;
    })
    .join("");
  return `<div class="alert alert-error" data-cron-failures style="font-size:13px;margin:0 0 12px">Failing repositories<ul style="margin:4px 0 0;padding-left:20px;overflow-wrap:anywhere">${items}</ul></div>`;
}

/** Shared info tooltip for a cron with catalogue docs; "" otherwise. */
function renderCronInfo(cronId: string): string {
  const doc = systemCronDocs(cronId);
  if (!doc) return "";
  return renderInfoTip({
    id: `cron-info-${cronId}`,
    label: "this cron",
    summary: doc.summary,
    docsHref: `${SYSTEM_CRONS_DOCS_URL}#${doc.docsAnchor}`,
  });
}

/** Field-help tooltips, each rendered once per page (popover ids must be unique). */
const FIELD_HELP: ReadonlyArray<readonly [id: string, label: string]> = [
  ["cron-built-in", "Built-in"],
  ["cron-custom", "Custom"],
  ["cron-add", "Add custom cron"],
  ["cron-id", "Id"],
  ["cron-name", "Name"],
  ["cron-schedule", "Schedule"],
  ["cron-scope", "Scope"],
  ["cron-repositories", "Repositories"],
  ["cron-max-open-tasks", "Max open tasks"],
  ["cron-title-template", "Title template"],
  ["cron-description-template", "Description template"],
  ["cron-delete", "Delete"],
  ["cron-repo-archived", "Archived badge"],
  ["cron-repo-not-listed", "Not in the current listing badge"],
  ["cron-recent-runs", "Recent runs"],
  ["cron-run-outcome", "Outcome"],
  ["cron-run-commit", "Commit"],
  ["cron-run-metrics", "Metrics"],
];

function renderFieldGuide(): string {
  const items = FIELD_HELP.map(
    ([id, label]) =>
      `<span style="display:inline-flex;align-items:center;gap:2px;margin-right:16px">${escapeHtml(label)} ${renderHelpTip(id, label)}</span>`,
  ).join("");
  return `<div class="card" data-field-guide style="margin-bottom:16px"><div class="card-title">Field guide</div><div style="font-size:13px;display:flex;flex-wrap:wrap;row-gap:6px">${items}</div></div>`;
}

/**
 * The page's own help tooltip, rendered once at the top of the body: the
 * settings layout escapes its H1, so the tip sits on the line right under it.
 */
function renderPageHelp(): string {
  return `<p data-page-help style="font-size:13px;color:var(--vos-text-muted, #6b7280);margin:0 0 12px">About this page ${renderHelpTip("system-crons", "System crons")}</p>`;
}

/** The cron's next slot, shown in the viewer's timezone; the schedule itself is UTC. */
function renderNextRun(c: SystemCronItem, opts: PageOpts): string {
  const timeZone = opts.timezone ?? DEFAULT_TIMEZONE;
  try {
    const next = nextSlot(
      c.schedule,
      c.timezone || "UTC",
      opts.now ?? new Date(),
    );
    if (!next) return "Never";
    return `${escapeHtml(next.toLocaleString("en-US", { timeZone, timeZoneName: "short" }))}`;
  } catch {
    return "Unavailable";
  }
}

/** Shared `<details name>` so opening one cron card closes the others. */
const CRON_GROUP = "system-cron";

/** Query parameter naming the cron card to open. */
const CRON_PARAM = "cron";

/** Built-in or custom marker with its own tooltip (popover ids are per card). */
function renderCronKind(c: SystemCronItem): string {
  const kind = c.builtIn === true ? "cron-built-in" : "cron-custom";
  const entry = lookupHelp(kind);
  const label = sourceLabel({
    source: "custom",
    system: c.builtIn === true,
  });
  const tip = entry
    ? renderInfoTip({
        id: `cron-kind-${c.id}`,
        label: `${label} cron`,
        summary: entry.summary,
        docsHref: `${HELP_GLOSSARY_URL}#${entry.anchor}`,
      })
    : "";
  return `<span class="badge badge-gray" data-cron-kind="${c.builtIn === true ? "built-in" : "custom"}">${label}</span> ${tip}`;
}

/** Form route segment for creating a cron; not a valid cron id, so it never collides with one. */
export const NEW_CRON_FORM = "_new";

const FIELD_STYLE = "width:100%";

function renderFormError(error: string | undefined): string {
  return error
    ? `<div class="alert alert-error" data-form-error>${escapeHtml(error)}</div>`
    : "";
}

/** The create/edit inputs; `id` is create-only (a cron's id is permanent). */
function renderCronInputs(
  v: {
    id?: string;
    name?: string;
    schedule?: string;
    titleTemplate?: string;
    descriptionTemplate?: string;
  },
  mode: "create" | "edit",
): string {
  const val = (x: string | undefined) => escapeHtml(x ?? "");
  const idField =
    mode === "create"
      ? `<div class="form-group"><label class="form-label">Id <input class="form-input" style="${FIELD_STYLE}" type="text" name="id" value="${val(v.id)}" required maxlength="63" pattern="[a-z0-9][a-z0-9-]*" placeholder="weekly-audit" /></label></div>`
      : "";
  return `${idField}
      <div class="form-group"><label class="form-label">Name <input class="form-input" style="${FIELD_STYLE}" type="text" name="name" value="${val(v.name)}" required /></label></div>
      <div class="form-group"><label class="form-label">Schedule (UTC) <input class="form-input" style="${FIELD_STYLE}" type="text" name="schedule" value="${val(v.schedule)}" required placeholder="0 9 * * 1" /></label></div>
      <div class="form-group"><label class="form-label">Title template <input class="form-input" style="${FIELD_STYLE}" type="text" name="titleTemplate" value="${val(v.titleTemplate)}" required placeholder="Audit: {repo}" /></label></div>
      <div class="form-group"><label class="form-label">Description template <textarea class="form-input" style="${FIELD_STYLE}" name="descriptionTemplate" rows="4" required>${val(v.descriptionTemplate)}</textarea></label></div>`;
}

/** The "add a custom cron" card: always timezone-less (UTC), created disabled. */
function renderCreateCard(opts: PageOpts): string {
  if (!opts.account || opts.degraded) return "";
  const draft = opts.draft?.id === NEW_CRON_FORM ? opts.draft : undefined;
  const q = `?${ACCOUNT_PARAM}=${encodeURIComponent(opts.account.id)}`;
  const stub: SystemCronItem = {
    id: NEW_CRON_FORM,
    name: "",
    schedule: "",
    timezone: "UTC",
    enabled: false,
    titleTemplate: "",
    descriptionTemplate: "",
  };
  return `<details class="card" name="${CRON_GROUP}" data-create-cron${draft ? " open" : ""}>
    <summary class="card-title" style="cursor:pointer">Add a custom cron</summary>
    <p style="font-size:12px;color:var(--vos-text-muted, #6b7280);margin:0 0 12px">Created disabled in <span data-cron-account>${escapeHtml(opts.account.name)}</span>; schedules are read in UTC. <code>{repo}</code> is replaced with the org/repo in both templates.</p>
    <form method="POST" action="${SYSTEM_CRONS_SETTINGS_PATH}/${NEW_CRON_FORM}${q}">
      ${renderFormError(draft?.error)}
      ${renderCronInputs({ ...draft, id: draft?.cronId }, "create")}
      ${renderScopeControl(stub, draft, opts.repoListing)}
      <button type="submit" class="btn btn-primary">Create cron</button>
    </form>
  </details>`;
}

function renderCronCard(c: SystemCronItem, opts: PageOpts): string {
  const id = encodeURIComponent(c.id);
  const custom = c.builtIn !== true;
  const draft = opts.draft?.id === c.id ? opts.draft : undefined;
  const toggleLabel = c.enabled ? "Disable" : "Enable";
  const q = opts.account
    ? `?${ACCOUNT_PARAM}=${encodeURIComponent(opts.account.id)}`
    : "";
  const open = draft ? true : opts.openCron === c.id;
  const failures = opts.failures?.[c.id] ?? [];
  // Cards are collapsed by default, so the summary has to say it is failing.
  const failingBadge = failures.length
    ? `<span class="badge" data-cron-failing-badge style="color:var(--vos-danger, #b91c1c);margin-left:auto">Failing (${failures.length})</span>`
    : "";
  return `<details class="card" name="${CRON_GROUP}" data-system-cron="${escapeHtml(c.id)}"${open ? " open" : ""}>
    <summary class="card-title" style="display:flex;justify-content:space-between;align-items:center;gap:12px;cursor:pointer">
      <span>${escapeHtml(c.name)} ${renderCronInfo(c.id)} ${renderCronKind(c)}<span style="display:block;font-size:12px;font-weight:normal;color:var(--vos-text-muted, #6b7280)">Schedule <code data-summary-schedule>${escapeHtml(c.schedule)}</code> · Scope <span data-scope-summary>${escapeHtml(scopeSummary(c))}</span></span></span>
      ${failingBadge}<span class="badge">${c.enabled ? "Enabled" : "Disabled"}</span>
    </summary>
    ${renderFailures(failures)}
    ${renderCoverageWarning(c, opts)}
    <form method="POST" action="${SYSTEM_CRONS_SETTINGS_PATH}/${id}/${c.enabled ? "disable" : "enable"}${q}" style="margin:0 0 12px">
      <button type="submit" class="btn btn-secondary" style="font-size:12px">${toggleLabel}</button>
    </form>
    <p style="font-size:12px;color:var(--vos-text-muted, #6b7280);margin:0 0 12px">Account <span data-cron-account>${escapeHtml(opts.account?.name ?? "")}</span></p>
    <dl data-system-fields style="font-size:13px;margin:0 0 12px">${
      custom
        ? ""
        : `
      <dt class="form-label">Schedule (UTC)</dt>
      <dd style="margin:0 0 8px"><code data-cron-schedule>${escapeHtml(c.schedule)}</code></dd>`
    }
      <dt class="form-label">Next run</dt>
      <dd style="margin:0 0 8px" data-next-run>${renderNextRun(c, opts)}</dd>${
        custom
          ? ""
          : `
      <dt class="form-label">Title template</dt>
      <dd style="margin:0 0 8px" data-title-template>${escapeHtml(c.titleTemplate)}</dd>
      <dt class="form-label">Description template</dt>
      <dd style="margin:0 0 8px;white-space:pre-wrap" data-description-template>${escapeHtml(c.descriptionTemplate)}</dd>`
      }
    </dl>
    ${
      custom
        ? `<p style="font-size:12px;color:var(--vos-text-muted, #6b7280);margin:0 0 12px">Schedules are read in UTC. <code>{repo}</code> is replaced with the org/repo; nothing else is evaluated.</p>`
        : `<p style="font-size:12px;color:var(--vos-text-muted, #6b7280);margin:0 0 12px">Managed by the platform (read-only). <code>{repo}</code> is replaced with the org/repo; nothing else is evaluated.</p>`
    }
    <form method="POST" action="${SYSTEM_CRONS_SETTINGS_PATH}/${id}${q}">
      ${renderFormError(draft?.error)}
      ${custom ? renderCronInputs({ name: c.name, schedule: c.schedule, titleTemplate: c.titleTemplate, descriptionTemplate: c.descriptionTemplate, ...draft }, "edit") : ""}
      ${renderScopeControl(c, draft, opts.repoListing)}
      ${renderMaxOpenTasks(c, draft)}
      <button type="submit" class="btn btn-primary">Save</button>
    </form>
    ${
      custom
        ? `<form method="POST" action="${SYSTEM_CRONS_SETTINGS_PATH}/${id}/delete${q}" style="margin:12px 0 0" data-delete-cron onsubmit="return confirm('Delete this cron and its trigger history? Tasks it already filed stay.')">
      <button type="submit" class="btn btn-danger" style="font-size:12px">Delete cron</button>
    </form>`
        : ""
    }
    ${renderRecentRuns(opts.recentRuns?.[c.id])}
    ${opts.repoHistory?.[c.id] ? renderRepoHistory(resolveCronScope(c, opts.repoListing).sort(), opts.repoHistory[c.id] as RepoRunHistory) : ""}
  </details>`;
}

function renderStrandedBanner(s: StrandedDetection): string {
  const names = s.crons
    .map(
      (c) =>
        `<li data-stranded-cron="${escapeHtml(c.id)}">${escapeHtml(c.name)}</li>`,
    )
    .join("");
  return `<div class="alert alert-warning" data-banner="stranded-crons"><strong>Crons enabled where no agent can see them ${renderHelpTip("cron-stranded", "Crons enabled in the default account")}</strong>
    <p style="margin:4px 0">These crons are enabled in the default account, but this deployment's only account is <strong data-stranded-target>${escapeHtml(s.target.name)}</strong>:</p>
    <ul style="margin:4px 0;padding-left:20px">${names}</ul>
    <form method="POST" action="${MOVE_STRANDED_PATH}?${ACCOUNT_PARAM}=${encodeURIComponent(s.target.id)}" style="margin:8px 0 0"><button type="submit" class="btn btn-primary" data-stranded-confirm>Move to ${escapeHtml(s.target.name)}</button></form></div>`;
}

export function renderSystemCronsPage(opts: PageOpts): string {
  const degraded = opts.degraded
    ? `<div class="alert alert-warning">The task store is not configured — system crons are unavailable.</div>`
    : "";
  const notice = opts.notice
    ? `<div class="alert alert-success">${escapeHtml(opts.notice)}</div>`
    : "";
  const error = opts.error
    ? `<div class="alert alert-error">${escapeHtml(opts.error)}</div>`
    : "";
  const warnings = (opts.warnings ?? [])
    .map((w) => `<div class="alert alert-warning">${escapeHtml(w)}</div>`)
    .join("");
  const cards =
    opts.crons.length === 0
      ? opts.degraded
        ? ""
        : `<div class="card"><p class="empty-state">${opts.account ? "No system crons are defined for this account." : "No account is available to show."}</p></div>`
      : opts.crons.map((c) => renderCronCard(c, opts)).join("\n");

  const failuresUnavailable = opts.failuresUnavailable
    ? `<div class="alert alert-warning" data-failures-unavailable>Failure status could not be loaded, so failing crons may not be marked.</div>`
    : "";

  const createCard = renderCreateCard(opts);
  return renderAdminPage({
    title: "System Crons — Shipwright Admin",
    body: renderSettingsLayout({
      userName: opts.userEmail,
      title: "System crons",
      nav: opts.nav,
      active: SYSTEM_CRONS_SETTINGS_PATH,
      isAdmin: opts.viewer !== "owner",
      isOwner: opts.viewer === "owner",
      body: `${renderPageHelp()}${renderResolvedAccountMarker(opts.account?.id ?? null)}${opts.viewer !== "owner" && opts.stranded ? renderStrandedBanner(opts.stranded) : ""}${degraded}${notice}${error}${
        // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- each warning is passed through escapeHtml where this string is built above
        warnings
      }${failuresUnavailable}
    ${opts.crons.length > 0 ? renderFieldGuide() : ""}${
      // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- server-built card: renderCreateCard escapes the account name, draft values and repo names
      createCard
    }${cards}${
      // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- createCard is only tested for truthiness here; the appended script is a constant
      opts.crons.length > 0 || createCard ? SCOPE_SCRIPT : ""
    }`,
    }),
  });
}

// ─── Routes ───────────────────────────────────────────────────────────────────

export function registerSystemCronsRoutes(
  app: Hono<AdminUIEnv>,
  deps: SystemCronsDeps,
): void {
  type Viewer = { kind: "admin" } | { kind: "owner"; accountId: string };
  const viewers = new WeakMap<Request, Viewer>();

  /** Admins and account owners may use the page; everyone else gets 404. */
  const requireViewer: MiddlewareHandler<AdminUIEnv> = async (c, next) => {
    const view = deps.resolveViewScope
      ? await deps.resolveViewScope(c.var.isAdmin === true, c.var.userEmail)
      : ({ kind: c.var.isAdmin === true ? "all" : "none" } as RoleViewScope);
    if (view.kind === "all") viewers.set(c.req.raw, { kind: "admin" });
    else if (view.kind === "account")
      viewers.set(c.req.raw, { kind: "owner", accountId: view.accountId });
    else return new Response("Not Found", { status: 404 });
    return next();
  };
  const viewerOf = (c: Context<AdminUIEnv>): Viewer =>
    viewers.get(c.req.raw) ?? { kind: "admin" };

  /** The account named on the request; an owner's is always their own. */
  const requestedAccount = (c: Context<AdminUIEnv>): string | undefined => {
    const v = viewerOf(c);
    return v.kind === "owner"
      ? v.accountId
      : (new URL(c.req.url).searchParams.get(ACCOUNT_PARAM) ?? undefined);
  };

  /** Resolve the page's one account; a Response when the request must stop. */
  async function resolveAccount(
    c: Context<AdminUIEnv>,
  ): Promise<
    | { account: SelectableAccount | null; accounts: SelectableAccount[] }
    | Response
  > {
    let accounts: SelectableAccount[] = [];
    if (deps.listAccounts) {
      try {
        accounts = (await deps.listAccounts()).map((a) => ({
          id: a.id,
          name: a.name,
        }));
      } catch {
        if (viewerOf(c).kind === "admin")
          return new Response("Account lookup unavailable", { status: 503 });
      }
    }
    const viewer = viewerOf(c);
    if (viewer.kind === "owner") {
      // Fixed to the owner's own account; a requested account is ignored.
      return {
        account: accounts.find((a) => a.id === viewer.accountId) ?? {
          id: viewer.accountId,
          name: viewer.accountId,
        },
        accounts: [],
      };
    }
    try {
      const { accountId } = resolveRequestAccount(
        c,
        { kind: "all" },
        accounts,
        { requireSingle: true },
      );
      return {
        account: accounts.find((a) => a.id === accountId) ?? null,
        accounts,
      };
    } catch (err) {
      if (err instanceof AccountSelectionError)
        return new Response(err.message, { status: err.status });
      throw err;
    }
  }

  async function renderPage(
    c: Context<AdminUIEnv>,
    resolved: {
      account: SelectableAccount | null;
      accounts: SelectableAccount[];
    },
    flash: Pick<PageOpts, "notice" | "error" | "warnings" | "draft"> & {
      status?: number;
    } = {},
  ): Promise<Response> {
    const { account } = resolved;
    const { status, ...rest } = flash;
    let crons: SystemCronItem[] = [];
    let error = rest.error;
    const degraded = !deps.fetchSystemCrons;
    if (deps.fetchSystemCrons && account) {
      try {
        crons = (await deps.fetchSystemCrons(account.id)).systemCrons;
      } catch {
        error ??= "Could not load system crons from the task store.";
      }
    }
    // Defence in depth: never render a cron stamped with another account.
    if (account)
      crons = crons.filter(
        (cron) => !cron.accountId || cron.accountId === account.id,
      );
    const recentRuns: Record<string, RecentRuns> = {};
    const fetchTriggers = deps.fetchSystemCronTriggers;
    await Promise.all(
      crons.map(async (cron) => {
        try {
          recentRuns[cron.id] =
            fetchTriggers && account
              ? (await fetchTriggers(cron.id, RECENT_RUNS_LIMIT, account.id))
                  .triggers
              : null;
        } catch {
          recentRuns[cron.id] = null;
        }
      }),
    );
    let repoListing: RepoListing | undefined;
    if ((deps.githubLookup || deps.coveredRepos) && account) {
      try {
        const source = await resolveAccountRepos(account.id, {
          lookup: deps.githubLookup,
          coveredRepos: deps.coveredRepos ?? (async () => []),
        });
        repoListing =
          source.source === "lookup"
            ? toRepoListing(source.listing)
            : {
                state: "agents",
                repos: source.repos.map((fullName) => ({
                  fullName,
                  archived: false,
                })),
              };
      } catch {
        repoListing = { state: "failed" };
      }
    }
    const repoHistory: Record<string, RepoRunHistory> = {};
    const latestRuns: Record<string, RepoRunSummary[]> = {};
    const fetchLatest = deps.fetchLatestCronRunsByRepo;
    if (fetchLatest && account) {
      await Promise.all(
        crons.map(async (cron) => {
          const history: RepoRunHistory = {};
          repoHistory[cron.id] = history;
          const repos = resolveCronScope(cron, repoListing).sort();
          // Disabled and never triggered: nothing can have run, so skip the call.
          const neverRan = !cron.enabled && recentRuns[cron.id]?.length === 0;
          if (neverRan) {
            for (const repo of repos) history[repo] = null;
            return;
          }
          try {
            const { runs } = await fetchLatest(cron.id, account.id);
            latestRuns[cron.id] = runs;
            const byRepo = new Map(runs.map((r) => [r.repo, r]));
            for (const repo of repos) {
              const run = byRepo.get(repo);
              history[repo] = run ? pickRepoRun(run) : null;
            }
          } catch {
            for (const repo of repos) history[repo] = undefined;
          }
        }),
      );
    }
    const failures: Record<string, CronRepoFailure[]> = {};
    let failuresUnavailable = false;
    if (deps.fetchBlockedSystemCronTasks && account) {
      try {
        const blocked = await deps.fetchBlockedSystemCronTasks(account.id);
        for (const cron of crons)
          failures[cron.id] = cronFailures(
            cron.id,
            blocked,
            latestRuns[cron.id],
          );
      } catch {
        failuresUnavailable = true;
      }
    }
    let coveredRepos: string[] | undefined;
    if (deps.fetchCoveredRepos && account && crons.some((x) => x.enabled)) {
      try {
        coveredRepos = await deps.fetchCoveredRepos(account.id);
      } catch {
        coveredRepos = undefined;
      }
    }
    let stranded: StrandedDetection | null = null;
    if (
      viewerOf(c).kind === "admin" &&
      deps.fetchSystemCrons &&
      resolved.accounts.length === 1 &&
      resolved.accounts[0]?.id !== DEFAULT_ACCOUNT_ID
    ) {
      try {
        stranded = detectStranded(
          resolved.accounts,
          (await deps.fetchSystemCrons(DEFAULT_ACCOUNT_ID)).systemCrons,
        );
      } catch {
        stranded = null;
      }
    }
    const noticeKey = c.req.query("notice");
    const errorKey = c.req.query("error");
    return deps.html(
      renderSystemCronsPage({
        userEmail: c.var.userEmail,
        nav: getSettingsNav(c) ?? { sections: [] },
        crons,
        recentRuns,
        repoHistory,
        failures,
        failuresUnavailable,
        repoListing,
        coveredRepos,
        stranded,
        account,
        viewer: viewerOf(c).kind,
        timezone: c.var.timezone ?? deps.timezone,
        degraded,
        openCron: c.req.query(CRON_PARAM),
        ...rest,
        notice: rest.notice ?? (noticeKey ? NOTICES[noticeKey] : undefined),
        error: error ?? (errorKey ? ERRORS[errorKey] : undefined),
      }),
      { status },
    );
  }

  const back = (
    accountId: string | undefined,
    key: string,
    code: string,
    cronId?: string,
  ) =>
    new Response(null, {
      status: 302,
      headers: {
        Location: `${SYSTEM_CRONS_SETTINGS_PATH}?${new URLSearchParams({
          ...(accountId ? { [ACCOUNT_PARAM]: accountId } : {}),
          ...(cronId ? { [CRON_PARAM]: cronId } : {}),
          [key]: code,
        })}`,
      },
    });
  const fail = (accountId: string | undefined, code: keyof typeof ERRORS) =>
    back(accountId, "error", code);
  const ok = (
    accountId: string | undefined,
    notice: keyof typeof NOTICES,
    cronId: string,
  ) => back(accountId, "notice", notice, cronId);

  /**
   * A write's account: the request must name one (the card forms always do),
   * else a Response. Admins must name it explicitly; owners are pinned to theirs.
   */
  async function resolveWriteAccount(
    c: Context<AdminUIEnv>,
  ): Promise<{ accountId: string } | Response> {
    const resolved = await resolveAccount(c);
    if (resolved instanceof Response) return resolved;
    if (
      viewerOf(c).kind === "admin" &&
      !new URL(c.req.url).searchParams.get(ACCOUNT_PARAM)
    )
      return new Response("Account required", { status: 400 });
    const accountId = resolved.account?.id;
    if (!accountId) return new Response("Unknown account", { status: 400 });
    return { accountId };
  }

  /**
   * A write against one cron: the cron id must belong to the account, else
   * "not found" -- never applied to another account's cron.
   */
  async function resolveWrite(
    c: Context<AdminUIEnv>,
    id: string,
  ): Promise<{ accountId: string; cron: SystemCronItem } | Response> {
    const w = await resolveWriteAccount(c);
    if (w instanceof Response) return w;
    const { accountId } = w;
    if (!deps.fetchSystemCrons)
      return fail(accountId, "task_store_unavailable");
    try {
      const { systemCrons } = await deps.fetchSystemCrons(accountId);
      const cron = systemCrons.find((x) => x.id === id);
      if (!cron) return fail(accountId, "not_found");
      return { accountId, cron };
    } catch {
      return fail(accountId, "update_failed");
    }
  }

  async function readForm(c: Context<AdminUIEnv>): Promise<FormData> {
    try {
      return await c.req.formData();
    } catch {
      return new FormData();
    }
  }

  const str = (form: FormData, key: string): string | undefined =>
    form.get(key)?.toString();

  /** Submitted text fields as a draft that re-fills the form (no undefined keys). */
  function draftFrom(
    id: string,
    form: FormData,
    error: string,
  ): NonNullable<PageOpts["draft"]> {
    const draft: NonNullable<PageOpts["draft"]> = {
      id,
      repos: form.getAll("repos").map((r) => r.toString()),
      error,
    };
    for (const k of [
      "name",
      "schedule",
      "titleTemplate",
      "descriptionTemplate",
      "repoScope",
      "maxOpenTasks",
    ] as const) {
      const v = str(form, k);
      if (v !== undefined) draft[k] = v;
    }
    const typedId = str(form, "id");
    if (typedId !== undefined) draft.cronId = typedId;
    return draft;
  }

  app.get(
    SYSTEM_CRONS_SETTINGS_PATH,
    deps.requireAuth,
    requireViewer,
    async (c) => {
      const resolved = await resolveAccount(c);
      if (resolved instanceof Response) return resolved;
      return renderPage(c, resolved);
    },
  );

  app.post(MOVE_STRANDED_PATH, deps.requireAuth, requireViewer, async (c) => {
    if (viewerOf(c).kind !== "admin")
      return new Response("Not Found", { status: 404 });
    const resolved = await resolveAccount(c);
    if (resolved instanceof Response) return resolved;
    const { fetchSystemCrons, patchSystemCron, setSystemCronEnabled } = deps;
    const createSystemCron = deps.createSystemCron;
    if (
      !fetchSystemCrons ||
      !patchSystemCron ||
      !setSystemCronEnabled ||
      !createSystemCron
    )
      return fail(resolved.account?.id, "task_store_unavailable");
    // Re-detect server-side: the request never names what to move.
    const [target] = resolved.accounts;
    if (
      resolved.accounts.length !== 1 ||
      !target ||
      target.id === DEFAULT_ACCOUNT_ID
    )
      return new Response("Nothing to move", { status: 409 });
    let result: MoveResult;
    try {
      result = await moveStranded(target.id, {
        fetchSystemCrons,
        patchSystemCron,
        setSystemCronEnabled,
        createSystemCron,
      });
    } catch {
      return fail(target.id, "update_failed");
    }
    const parts = [
      `Moved ${result.moved.length}${result.moved.length ? `: ${result.moved.join(", ")}` : ""}.`,
      result.skipped.length
        ? `Skipped ${result.skipped.length} already present: ${result.skipped.join(", ")}.`
        : "",
    ].filter(Boolean);
    return renderPage(c, resolved, {
      ...(result.failed.length
        ? { error: `Could not move: ${result.failed.join(", ")}.` }
        : {}),
      notice: parts.join(" "),
    });
  });

  /** Re-render the page with a rejected form's error and values (HTTP 400). */
  async function rejectForm(
    c: Context<AdminUIEnv>,
    id: string,
    form: FormData,
    error: string,
  ): Promise<Response> {
    const resolved = await resolveAccount(c);
    if (resolved instanceof Response) return resolved;
    return renderPage(c, resolved, {
      draft: draftFrom(id, form, error),
      status: 400,
    });
  }

  /**
   * The task store's own message for a 400/409/422 refusal of a create or edit
   * (the service is the single validator), else undefined for any other failure.
   * 400 is included so a store still answering field errors with 400 (or a
   * malformed body) shows its message on the form, not the generic banner.
   */
  function storeMessage(err: unknown): string | undefined {
    const { status, detail } = err as { status?: number; detail?: string };
    if (status !== 400 && status !== 409 && status !== 422) return undefined;
    return detail ?? "The task store rejected the cron.";
  }

  // Registered before /:id so "_new" (not a valid cron id) is never a cron id.
  app.post(
    `${SYSTEM_CRONS_SETTINGS_PATH}/${NEW_CRON_FORM}`,
    deps.requireAuth,
    requireViewer,
    async (c) => {
      const acct = requestedAccount(c);
      if (!deps.createSystemCron || !deps.fetchSystemCrons)
        return fail(acct, "task_store_unavailable");
      const w = await resolveWriteAccount(c);
      if (w instanceof Response) return w;
      const form = await readForm(c);
      const value = collectCronForm(
        {
          id: str(form, "id"),
          name: str(form, "name"),
          schedule: str(form, "schedule"),
          titleTemplate: str(form, "titleTemplate"),
          descriptionTemplate: str(form, "descriptionTemplate"),
          repoScope: str(form, "repoScope"),
          repos: form.getAll("repos").map((r) => r.toString()),
        },
        { mode: "create" },
      );
      const { id, ...fields } = value;
      try {
        await deps.createSystemCron(
          { id: id as string, ...fields, enabled: false },
          w.accountId,
        );
      } catch (err) {
        const message = storeMessage(err);
        if (message !== undefined)
          return rejectForm(c, NEW_CRON_FORM, form, message);
        return fail(w.accountId, "create_failed");
      }
      return ok(w.accountId, "created", id as string);
    },
  );

  app.post(
    `${SYSTEM_CRONS_SETTINGS_PATH}/:id/delete`,
    deps.requireAuth,
    requireViewer,
    async (c) => {
      const acct = requestedAccount(c);
      if (!deps.deleteSystemCron) return fail(acct, "task_store_unavailable");
      const w = await resolveWrite(c, c.req.param("id"));
      if (w instanceof Response) return w;
      // The service refuses a built-in (409); no duplicate rule here.
      try {
        const result = await deps.deleteSystemCron(w.cron.id, w.accountId);
        if (result === null) return fail(w.accountId, "not_found");
      } catch (err) {
        return fail(
          w.accountId,
          (err as { status?: number }).status === 409
            ? "built_in_undeletable"
            : "delete_failed",
        );
      }
      return back(w.accountId, "notice", "deleted");
    },
  );

  for (const enabled of [true, false]) {
    const verb = enabled ? "enable" : "disable";
    app.post(
      `${SYSTEM_CRONS_SETTINGS_PATH}/:id/${verb}`,
      deps.requireAuth,
      requireViewer,
      async (c) => {
        const acct = requestedAccount(c);
        if (!deps.setSystemCronEnabled)
          return fail(acct, "task_store_unavailable");
        const id = c.req.param("id");
        const w = await resolveWrite(c, id);
        if (w instanceof Response) return w;
        try {
          const result = await deps.setSystemCronEnabled(
            id,
            enabled,
            w.accountId,
          );
          if (result === null) return fail(w.accountId, "not_found");
        } catch {
          return fail(w.accountId, "update_failed");
        }
        return ok(w.accountId, enabled ? "enabled" : "disabled", id);
      },
    );
  }

  app.post(
    `${SYSTEM_CRONS_SETTINGS_PATH}/:id`,
    deps.requireAuth,
    requireViewer,
    async (c) => {
      const acct = requestedAccount(c);
      if (!deps.patchSystemCron) return fail(acct, "task_store_unavailable");
      const id = c.req.param("id");
      const w = await resolveWrite(c, id);
      if (w instanceof Response) return w;
      const form = await readForm(c);
      const rawScope = {
        repoScope: str(form, "repoScope"),
        repos: form.getAll("repos").map((r) => r.toString()),
      };
      // Built-ins take settings only (scope, cap); a custom cron's form also
      // carries its fields (a post without them is a settings-only save).
      const editFields = [
        "name",
        "schedule",
        "titleTemplate",
        "descriptionTemplate",
      ] as const;
      const fullEdit =
        w.cron.builtIn !== true && editFields.some((k) => form.has(k));
      const patch: Parameters<NonNullable<typeof deps.patchSystemCron>>[1] =
        fullEdit
          ? collectCronForm(
              {
                ...Object.fromEntries(editFields.map((k) => [k, str(form, k)])),
                ...rawScope,
              },
              { mode: "edit" },
            )
          : { ...collectScopeForm(rawScope) };
      const maxOpenTasks = collectMaxOpenTasksForm(str(form, "maxOpenTasks"));
      if (maxOpenTasks !== undefined) patch.maxOpenTasks = maxOpenTasks;
      try {
        const updated = await deps.patchSystemCron(id, patch, w.accountId);
        if (updated === null) return fail(w.accountId, "not_found");
      } catch (err) {
        const message = storeMessage(err);
        if (message !== undefined) return rejectForm(c, id, form, message);
        return fail(w.accountId, "update_failed");
      }
      return ok(w.accountId, fullEdit ? "updated" : "saved", id);
    },
  );
}
