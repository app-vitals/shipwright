/**
 * plugins/shipwright/scripts/patrol-close.ts
 *
 * The patrol close rule (patrol-self-cleanup-3.1), in one place: when a
 * successful scan no longer reports a finding, cancel the task filed for it if
 * nobody has started it. Every scan/fix skill that applies the rule runs this
 * CLI; none restates it.
 *
 * Two halves:
 *   - Finding gone (here, pure): a task closes only when the scan report's
 *     outcome is "ok", nothing is skipped wholesale ("*"), and EVERY finding
 *     key the task covers is absent from `reported` and not matched by
 *     `skipped` (an exact key, or a prefix ending in "*"). A failed, partial or
 *     skipped scan step therefore closes nothing for that step, and a task
 *     covering several findings closes only when all of them are gone.
 *   - Unstarted (task store, authoritative): each close is
 *     POST /tasks/:id/close-unstarted, which cancels only a task with no
 *     claim, no start, no PR, and status pending or blocked for review
 *     (isUnstartedTask in task-store/src/task-state.ts), under a row lock so a
 *     concurrent claim always wins. A 409 there means "started": left alone.
 *
 * Reopening: an error task is keyed on the issue id, not the week, so a
 * cancelled one would block that issue from ever being filed again. When a
 * later successful scan reports an issue whose task this rule cancelled, the
 * task is restored (to pending, or blocked for review). Patrols that date
 * their task ids file a fresh task instead.
 *
 * The scan report (`--report`, JSON) is written by the skill from its own scan
 * output: { scan, outcome, reported: string[], skipped: string[] }.
 *
 * CLI:
 *   bun patrol-close.ts --patrol environments|security|error|entropy \
 *     --repo org/repo --report /tmp/report.json [--dry-run]
 * Prints a JSON summary. Exit 0 on success (including "held: closed nothing"),
 * 1 when the report is invalid or the store listing fails (nothing closed),
 * 2 on a usage error. Never prints the task-store token.
 */

import { readFileSync } from "node:fs";

export type PatrolId = "environments" | "security" | "error" | "entropy";

export interface CandidateTask {
  id: string;
  status: string;
  source?: string | null;
  repo?: string | null;
  blockedReason?: string | null;
  blockedReasonCode?: string | null;
  note?: string | null;
  metadata?: unknown;
}

export interface ScanReport {
  /** The scan that produced the report, named in each close reason. */
  scan: string;
  /** Only "ok" (a complete, successful scan) can close anything. */
  outcome: string;
  /** Finding keys the scan reports this run. */
  reported: string[];
  /** Keys (or "prefix*", or "*") the scan did not check this run. */
  skipped: string[];
}

export interface PatrolProfile {
  /** `source` of the tasks the patrol's fix step files. */
  source: string;
  /** Every task id the patrol files starts with this. */
  idPrefix: string;
  /** Finding keys a task covers; [] when the id names no finding. */
  keysOf(task: CandidateTask, repoSlug: string): string[];
  /** Maps a reported/skipped key to the form keysOf returns. */
  normalizeKey(key: string): string;
  /** Task ids carry no date, so a self-closed task is restored when its finding returns. */
  reopen?: true;
}

const WEEK = String.raw`\d{4}-W\d{2}`;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `{prefix}{key}-{repo-slug}-{YYYY-Www}` → key. */
function weeklyKey(prefix: string) {
  return (task: CandidateTask, slug: string): string[] => {
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- prefix and slug are passed through escapeRe and WEEK is a constant
    const re = new RegExp(
      `^${escapeRe(prefix)}(.+)-${escapeRe(slug)}-${WEEK}$`,
    );
    const m = re.exec(task.id);
    return m ? [m[1]] : [];
  };
}

const identity = (k: string) => k;

/** Issue ids an error-fix cluster task covers besides its own. */
function memberIssueIds(task: CandidateTask): string[] {
  const meta = task.metadata as
    | { errorPatrol?: { memberIssueIds?: unknown } }
    | null
    | undefined;
  const ids = meta?.errorPatrol?.memberIssueIds;
  return Array.isArray(ids)
    ? ids.filter((i): i is string => typeof i === "string" && i !== "")
    : [];
}

export const PATROLS: Record<PatrolId, PatrolProfile> = {
  // environments-fix: environments-{check}-{slug}-{week}; key = check id.
  environments: {
    source: "environments-fix",
    idPrefix: "environments-",
    keysOf: weeklyKey("environments-"),
    normalizeKey: identity,
  },
  // security-fix: security-{rule}-{slug}-{week}; key = rule (any week).
  security: {
    source: "security-fix",
    idPrefix: "security-",
    keysOf: weeklyKey("security-"),
    normalizeKey: identity,
  },
  // entropy-fix: entropy-{ruleId}-{slug}-{week}, and pattern tasks
  // entropy-pattern-{id with / as -}-{slug}-{week}; the handoff reports a
  // pattern as ruleId `pattern:{id}`.
  entropy: {
    source: "entropy-fix",
    idPrefix: "entropy-",
    keysOf: weeklyKey("entropy-"),
    normalizeKey: (k) =>
      k.startsWith("pattern:")
        ? `pattern-${k.slice("pattern:".length).replaceAll("/", "-")}`
        : k,
  },
  // error-fix: error-{issueId} and its companion error-{issueId}-obs, with
  // -r{n} after the issue id when an error is filed again; a
  // cluster task also covers metadata.errorPatrol.memberIssueIds.
  error: {
    source: "error-fix",
    idPrefix: "error-",
    keysOf: (task) => {
      if (!task.id.startsWith("error-")) return [];
      const own = task.id
        .slice("error-".length)
        .replace(/(-r\d+)?(-obs)?$/, "");
      if (own === "") return [];
      return [...new Set([own, ...memberIssueIds(task)])];
    },
    normalizeKey: identity,
    reopen: true,
  },
};

function isPatrolId(v: string): v is PatrolId {
  return Object.hasOwn(PATROLS, v);
}

/** Validates a scan report; throws on anything malformed (then nothing closes). */
export function parseScanReport(raw: unknown): ScanReport {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("scan report must be a JSON object");
  }
  const r = raw as Record<string, unknown>;
  const strings = (field: string): string[] => {
    const v = r[field];
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
      throw new Error(
        `scan report field '${field}' must be an array of strings`,
      );
    }
    return v as string[];
  };
  if (typeof r.scan !== "string" || r.scan.trim() === "") {
    throw new Error("scan report field 'scan' must name the scan");
  }
  if (typeof r.outcome !== "string") {
    throw new Error("scan report field 'outcome' must be a string");
  }
  return {
    scan: r.scan,
    outcome: r.outcome,
    reported: strings("reported"),
    skipped: strings("skipped"),
  };
}

export interface ClosePlan {
  close: Array<{ id: string; keys: string[]; reason: string }>;
  keep: Array<{ id: string; why: string }>;
  /** Set when the whole report closes nothing (failed / partial / skipped scan). */
  held?: string;
}

function repoSlug(repo: string): string {
  return (repo.split("/").pop() ?? repo).toLowerCase();
}

function matchesSkipped(key: string, skipped: string[]): boolean {
  return skipped.some((s) =>
    s.endsWith("*") ? key.startsWith(s.slice(0, -1)) : key === s,
  );
}

/** The finding half of the close rule. Pure. */
export function planClose(
  patrolId: PatrolId,
  repo: string,
  report: ScanReport,
  tasks: CandidateTask[],
): ClosePlan {
  const patrol = PATROLS[patrolId];
  if (report.outcome !== "ok") {
    return { close: [], keep: [], held: `scan outcome ${report.outcome}` };
  }
  if (report.skipped.includes("*")) {
    return { close: [], keep: [], held: "scan skipped every check" };
  }
  const reported = new Set(report.reported.map(patrol.normalizeKey));
  const skipped = report.skipped.map(patrol.normalizeKey);
  const slug = repoSlug(repo);
  const plan: ClosePlan = { close: [], keep: [] };
  for (const task of tasks) {
    if (task.source !== patrol.source) continue;
    if ((task.repo ?? "").toLowerCase() !== repo.toLowerCase()) continue;
    const keys = patrol.keysOf(task, slug);
    if (keys.length === 0) {
      plan.keep.push({ id: task.id, why: "task id names no finding" });
      continue;
    }
    const live = keys.find((k) => reported.has(k));
    if (live !== undefined) {
      plan.keep.push({ id: task.id, why: `still reported: ${live}` });
      continue;
    }
    const unchecked = keys.find((k) => matchesSkipped(k, skipped));
    if (unchecked !== undefined) {
      plan.keep.push({
        id: task.id,
        why: `not checked this run: ${unchecked}`,
      });
      continue;
    }
    plan.close.push({
      id: task.id,
      keys,
      reason: `patrol self-close: ${report.scan} no longer reports ${keys.join(", ")} for ${repo}; closed because nobody had started this task`,
    });
  }
  return plan;
}

/** Marks a note written by this rule; only such tasks are ever reopened. */
const SELF_CLOSE_PREFIX = "patrol self-close:";

/** Stays on a reopened pending task only when its unblock fails. */
const REOPEN_HOLD = {
  blockedReason:
    "patrol reopen: the error is reported again; held as blocked while the task is restored to pending. Recommendation: unblock it because the restore did not finish.",
  reasonCode: "patrol_reopen",
};

/** The code of a review block; closing a task clears the stored one. */
function reviewReasonCode(reason: string): string | undefined {
  if (reason.startsWith("needs-review:")) return "needs_review";
  if (reason.startsWith("needs-plan:")) return "needs_plan";
  return undefined;
}

export interface Reopen {
  id: string;
  /** Closed while blocked: the task stays blocked, with this reason and code. */
  blocked: boolean;
  blockedReason?: string;
  reasonCode?: string;
}

/** Self-closed tasks whose finding this successful scan reports again. Pure. */
export function planReopen(
  patrolId: PatrolId,
  repo: string,
  report: ScanReport,
  tasks: CandidateTask[],
): Reopen[] {
  const patrol = PATROLS[patrolId];
  if (!patrol.reopen || report.outcome !== "ok") return [];
  const reported = new Set(report.reported.map(patrol.normalizeKey));
  const slug = repoSlug(repo);
  return tasks
    .filter(
      (t) =>
        t.status === "cancelled" &&
        t.source === patrol.source &&
        (t.repo ?? "").toLowerCase() === repo.toLowerCase() &&
        t.note?.startsWith(SELF_CLOSE_PREFIX) === true &&
        patrol.keysOf(t, slug).some((k) => reported.has(k)),
    )
    .map((t) => {
      // A hold left by a failed unblock is not a review block.
      if (!t.blockedReason || t.blockedReason === REOPEN_HOLD.blockedReason) {
        return { id: t.id, blocked: false };
      }
      return {
        id: t.id,
        blocked: true,
        blockedReason: t.blockedReason,
        reasonCode: t.blockedReasonCode ?? reviewReasonCode(t.blockedReason),
      };
    });
}

// ─── Task-store I/O ───────────────────────────────────────────────────────────

export interface StoreOpts {
  baseUrl: string;
  token: string;
  fetchFn?: typeof fetch;
}

/** Statuses a closable task can have; the store re-checks every close. */
const CANDIDATE_STATUSES = "pending,blocked";

/** The patrol's tasks for the repo in the given statuses, every page. */
async function fetchCandidates(
  patrolId: PatrolId,
  repo: string,
  o: StoreOpts,
  statuses: string = CANDIDATE_STATUSES,
): Promise<CandidateTask[]> {
  const fetchFn = o.fetchFn ?? fetch;
  const all: CandidateTask[] = [];
  let cursor: string | null = null;
  do {
    const qs = new URLSearchParams({
      repo,
      idPrefix: PATROLS[patrolId].idPrefix,
      status: statuses,
      limit: "1000",
    });
    if (cursor) qs.set("cursor", cursor);
    const res: Response = await fetchFn(`${o.baseUrl}/tasks?${qs}`, {
      headers: { Authorization: `Bearer ${o.token}` },
    });
    if (!res.ok) throw new Error(`GET /tasks failed: HTTP ${res.status}`);
    const body = (await res.json()) as {
      tasks?: CandidateTask[];
      nextCursor?: unknown;
    };
    all.push(...(body.tasks ?? []));
    cursor = typeof body.nextCursor === "string" ? body.nextCursor : null;
  } while (cursor);
  return all;
}

type CloseResult = "closed" | "started" | { status: number };

async function closeTask(
  id: string,
  reason: string,
  o: StoreOpts,
): Promise<CloseResult> {
  const fetchFn = o.fetchFn ?? fetch;
  const res = await fetchFn(
    `${o.baseUrl}/tasks/${encodeURIComponent(id)}/close-unstarted`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${o.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reason }),
    },
  );
  if (res.ok) return "closed";
  if (res.status === 409) return "started";
  return { status: res.status };
}

/**
 * Restores a self-closed task through routes agent tokens may call: PATCH to
 * blocked (they may not PATCH "pending"), then unblock unless it was closed
 * while blocked for review. A review block is written back with its own reason
 * and code; a pending task gets REOPEN_HOLD until the unblock clears it.
 * Returns the failing status, or null.
 */
async function reopenTask(
  { id, blocked, blockedReason, reasonCode }: Reopen,
  o: StoreOpts,
): Promise<number | null> {
  const fetchFn = o.fetchFn ?? fetch;
  const url = `${o.baseUrl}/tasks/${encodeURIComponent(id)}`;
  const headers = {
    Authorization: `Bearer ${o.token}`,
    "Content-Type": "application/json",
  };
  const hold = blocked ? { blockedReason, reasonCode } : REOPEN_HOLD;
  const patched = await fetchFn(url, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      status: "blocked",
      cancelledAt: null,
      note: null,
      blockedReason: hold.blockedReason,
      reasonCode: hold.reasonCode,
    }),
  });
  if (!patched.ok) return patched.status;
  if (blocked) return null;
  const unblocked = await fetchFn(`${url}/unblock`, {
    method: "POST",
    headers,
    body: "{}",
  });
  return unblocked.ok ? null : unblocked.status;
}

export interface RunInput {
  patrol: PatrolId;
  repo: string;
  report: ScanReport;
  dryRun?: boolean;
}

export interface RunSummary {
  patrol: PatrolId;
  repo: string;
  scan: string;
  held?: string;
  closed: string[];
  /** The store refused: claimed, started, PR or closed since the listing. */
  started: string[];
  kept: Array<{ id: string; why: string }>;
  failed: Array<{ id: string; status: number }>;
  reopened: string[];
  wouldClose?: string[];
  wouldReopen?: string[];
}

export async function runPatrolClose(
  input: RunInput,
  o: StoreOpts,
): Promise<RunSummary> {
  const summary: RunSummary = {
    patrol: input.patrol,
    repo: input.repo,
    scan: input.report.scan,
    closed: [],
    started: [],
    kept: [],
    failed: [],
    reopened: [],
  };
  // Decide "held" before touching the store: a failed or skipped scan makes no call.
  const held = planClose(input.patrol, input.repo, input.report, []).held;
  if (held) return { ...summary, held };

  const tasks = await fetchCandidates(input.patrol, input.repo, o);
  const cancelled = PATROLS[input.patrol].reopen
    ? await fetchCandidates(input.patrol, input.repo, o, "cancelled")
    : [];
  const plan = planClose(input.patrol, input.repo, input.report, tasks);
  const reopen = planReopen(input.patrol, input.repo, input.report, cancelled);
  summary.kept = plan.keep;
  if (input.dryRun) {
    return {
      ...summary,
      wouldClose: plan.close.map((c) => c.id),
      wouldReopen: reopen.map((r) => r.id),
    };
  }

  for (const c of plan.close) {
    const result = await closeTask(c.id, c.reason, o);
    if (result === "closed") summary.closed.push(c.id);
    else if (result === "started") summary.started.push(c.id);
    else summary.failed.push({ id: c.id, status: result.status });
  }
  for (const r of reopen) {
    const status = await reopenTask(r, o);
    if (status === null) summary.reopened.push(r.id);
    else summary.failed.push({ id: r.id, status });
  }
  return summary;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

const USAGE =
  "Usage: bun patrol-close.ts --patrol environments|security|error|entropy --repo org/repo --report <file> [--dry-run]";

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

async function main(args: string[]): Promise<number> {
  const patrol = argValue(args, "--patrol");
  const repo = argValue(args, "--repo");
  const reportPath = argValue(args, "--report");
  if (
    !patrol ||
    !isPatrolId(patrol) ||
    !repo ||
    !/^[^/\s]+\/[^/\s]+$/.test(repo) ||
    !reportPath
  ) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const baseUrl = process.env.SHIPWRIGHT_TASK_STORE_URL;
  const token = process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
  if (!baseUrl || !token) {
    process.stderr.write(
      "patrol-close: SHIPWRIGHT_TASK_STORE_URL and SHIPWRIGHT_TASK_STORE_TOKEN are required; closed nothing\n",
    );
    return 1;
  }
  let report: ScanReport;
  try {
    report = parseScanReport(JSON.parse(readFileSync(reportPath, "utf-8")));
  } catch (e) {
    process.stderr.write(
      `patrol-close: unreadable scan report (${e instanceof Error ? e.message : String(e)}); closed nothing\n`,
    );
    return 1;
  }
  try {
    const summary = await runPatrolClose(
      { patrol, repo, report, dryRun: args.includes("--dry-run") },
      { baseUrl: baseUrl.replace(/\/+$/, ""), token },
    );
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(
      `patrol-close: ${e instanceof Error ? e.message : String(e)}; closed nothing\n`,
    );
    return 1;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
