/**
 * plugins/shipwright/scripts/error-patrol/repo-filter.ts
 *
 * Testable core of the per-repo error-scan (PCR-3.4): fetch unresolved provider (Sentry by default)
 * issues, keep only those whose Sentry project maps to the named repo, diff
 * them against the repo's prior PatrolFindings, and return the result file the
 * cron-run-recorder posts (outcome, metrics, machineState, findings).
 *
 * When an error becomes `open` (and so gets a fix task) is decided here:
 *   - a single burst (first and last event under 24 hours apart) is held as
 *     `tracking`, unless it affects many users or is judged serious;
 *   - a returned error (resolved earlier) is opened at once;
 *   - a quiet error (no event for 14 days) with no task is never opened: it
 *     waits as `tracking` for quiet-close.ts to resolve it;
 *   - an error the fix step held (hold.ts: the account owner's, or an outside
 *     service's) stays held until its reason no longer applies (releaseReason).
 *
 * - reliability findings (reliability/findings.ts) share the store but are not
 *   the provider's, so they are ignored here.
 * - fetch is injected; nothing is read from or written to the filesystem.
 * - Issues whose project has no mapping are counted in `metrics.unmapped` and
 *   dropped; issues mapped to a different repo are counted in
 *   `metrics.other_repo`. Neither produces a finding, so neither can get a task.
 * - Never logs or returns the auth token.
 */

import type { ErrorIssue, ErrorProvider } from "./provider.ts";

/** Sentry project slug -> `org/repo`, or null when the project is unmapped. */
export type ProjectRepoMap = Record<string, string | null>;

const DAY_MS = 24 * 60 * 60 * 1000;
/** First and last events closer than this make a single burst. */
export const SINGLE_BURST_MS = DAY_MS;
/** Affected users at or above which a burst is not held. */
export const MANY_USERS = 10;
/** No event for this long makes an error quiet. */
export const QUIET_MS = 14 * DAY_MS;

/** Separate accounts with one configuration error that make it a product problem. */
const MANY_ACCOUNTS = MANY_USERS;

/** Fingerprint prefix of the findings the reliability step records. */
export const RELIABILITY_PREFIX = "reliability-";

/** Why error-fix holds an error: who can fix it, when this repo's code cannot. */
export const HOLD_KINDS = ["owner", "outside"] as const;
export type HoldKind = (typeof HOLD_KINDS)[number];

/** Detail fields that name a held error; they outlive the hold. */
const IDENTITY_FIELDS = ["errorKey", "agent", "account"] as const;
/** Detail fields that exist only while the error is held. */
const HOLD_FIELDS = ["heldReason", "heldBecause", "heldAt"] as const;

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const SERIOUS_KINDS = ["data", "security", "payment"] as const;
/** Issue id -> why the agent judged it serious. */
export type SeriousMap = Record<
  string,
  { kind: (typeof SERIOUS_KINDS)[number]; reason: string }
>;

/** False when either date is unreadable: such an error is not held. */
export function isSingleBurst(i: {
  firstSeen: string;
  lastSeen: string;
}): boolean {
  return Date.parse(i.lastSeen) - Date.parse(i.firstSeen) < SINGLE_BURST_MS;
}

/** False when the date is unreadable: such an error is never closed as quiet. */
export function isQuiet(lastSeen: string, nowMs: number): boolean {
  return nowMs - Date.parse(lastSeen) >= QUIET_MS;
}

/** Validates the agent's serious-errors file. */
export function parseSerious(raw: unknown): SeriousMap {
  const ok =
    isObject(raw) &&
    Object.values(raw).every(
      (v) =>
        isObject(v) &&
        (SERIOUS_KINDS as readonly unknown[]).includes(v.kind) &&
        typeof v.reason === "string" &&
        v.reason.trim() !== "",
    );
  if (!ok)
    throw new Error(
      `serious file must be {"<issue id>": {"kind": "${SERIOUS_KINDS.join("|")}", "reason": "..."}}`,
    );
  return raw as SeriousMap;
}

export interface PriorFinding {
  fingerprint: string;
  status: string;
  detail?: Record<string, unknown> | null;
  taskId?: string | null;
}

export interface FindingRecord {
  fingerprint: string;
  status: "tracking" | "open" | "resolved";
  detail: Record<string, unknown>;
}

export interface ScanResult {
  outcome: "ok" | "no_op";
  metrics: {
    new: number;
    regressed: number;
    unchanged: number;
    resolved: number;
    /** Single bursts held as `tracking`. */
    held: number;
    /** Quiet errors waiting as `tracking` for the quiet close. */
    awaiting_close: number;
    unmapped: number;
    other_repo: number;
  };
  machineState: { projectRepoMap: ProjectRepoMap };
  findings: FindingRecord[];
}

export interface FilterResult {
  kept: ErrorIssue[];
  unmapped: number;
  otherRepo: number;
}

export function filterIssuesForRepo(
  issues: ErrorIssue[],
  map: ProjectRepoMap,
  repo: string,
): FilterResult {
  const kept: ErrorIssue[] = [];
  let unmapped = 0;
  let otherRepo = 0;
  for (const issue of issues) {
    const mapped = map[issue.project];
    if (!mapped) unmapped++;
    else if (mapped.toLowerCase() !== repo.toLowerCase()) otherRepo++;
    else kept.push(issue);
  }
  return { kept, unmapped, otherRepo };
}

const toDetail = (i: ErrorIssue, repo: string): Record<string, unknown> => ({
  shortId: i.shortId,
  title: i.title,
  culprit: i.culprit,
  permalink: i.permalink,
  project: i.project,
  repo,
  count: i.count,
  userCount: i.userCount,
  firstSeen: i.firstSeen,
  lastSeen: i.lastSeen,
});

type Decision =
  | { status: "open"; openedReason?: string }
  | { status: "tracking"; heldReason: "single_burst" | "quiet" | HoldKind };

const isHoldKind = (v: unknown): v is HoldKind =>
  (HOLD_KINDS as readonly unknown[]).includes(v);

const pick = (
  from: Record<string, unknown> | null | undefined,
  fields: readonly string[],
): Record<string, unknown> =>
  Object.fromEntries(
    fields.flatMap((f) => (from?.[f] === undefined ? [] : [[f, from[f]]])),
  );

/**
 * Separate accounts per configuration error, over the unresolved prior
 * findings. An error that names no account is counted by its agent id.
 */
function accountsByErrorKey(prior: PriorFinding[]): Map<string, Set<string>> {
  const byKey = new Map<string, Set<string>>();
  for (const p of prior) {
    const key = p.detail?.errorKey;
    const who = p.detail?.account ?? p.detail?.agent;
    if (p.status === "resolved" || typeof key !== "string") continue;
    if (typeof who !== "string") continue;
    byKey.set(key, (byKey.get(key) ?? new Set()).add(who));
  }
  return byKey;
}

/**
 * Why a fix-step hold no longer applies, or undefined while it does:
 *   - the failure now surfaces somewhere else, so it is judged again;
 *   - an owner's error has spread: MANY_USERS affected users (the provider
 *     carries no account count), or MANY_ACCOUNTS accounts across the holds
 *     sharing its errorKey.
 */
function releaseReason(
  issue: ErrorIssue,
  held: Record<string, unknown>,
  accounts: Map<string, Set<string>>,
): "moved" | "many_accounts" | undefined {
  if (held.culprit !== undefined && held.culprit !== issue.culprit)
    return "moved";
  if (held.heldReason !== "owner") return undefined;
  const sameError = accounts.get(String(held.errorKey))?.size ?? 0;
  if (issue.userCount >= MANY_USERS || sameError >= MANY_ACCOUNTS)
    return "many_accounts";
  return undefined;
}

/** The status an issue the provider lists as unresolved gets this run. */
function decide(
  issue: ErrorIssue,
  before: PriorFinding | undefined,
  serious: SeriousMap[string] | undefined,
  accounts: Map<string, Set<string>>,
  nowMs: number,
): Decision {
  const wasOpen = before?.status === "open";
  if (before && !wasOpen && before.status !== "tracking")
    return { status: "open", openedReason: "returned" };
  const keep: Decision = {
    status: "open",
    openedReason: before?.detail?.openedReason as string | undefined,
  };
  if (wasOpen && before.taskId) return keep;
  // Before the quiet and burst rules: neither may end or replace this hold.
  const heldReason = before?.detail?.heldReason;
  if (before?.status === "tracking" && isHoldKind(heldReason)) {
    const released = releaseReason(issue, before.detail ?? {}, accounts);
    return released
      ? { status: "open", openedReason: released }
      : { status: "tracking", heldReason };
  }
  if (isQuiet(issue.lastSeen, nowMs))
    return { status: "tracking", heldReason: "quiet" };
  if (wasOpen) return keep;
  if (serious)
    return {
      status: "open",
      openedReason: `serious: ${serious.kind}: ${serious.reason}`,
    };
  if (issue.userCount >= MANY_USERS)
    return { status: "open", openedReason: "many_users" };
  if (isSingleBurst(issue))
    return { status: "tracking", heldReason: "single_burst" };
  const readable = !Number.isNaN(
    Date.parse(issue.lastSeen) - Date.parse(issue.firstSeen),
  );
  return {
    status: "open",
    openedReason: readable ? "seen_again" : "unreadable_dates",
  };
}

export async function scanRepo(
  provider: ErrorProvider,
  opts: {
    repo: string;
    projectRepoMap: ProjectRepoMap;
    prior: PriorFinding[];
    serious?: SeriousMap;
    now?: () => number;
  },
): Promise<ScanResult> {
  const issues = await provider.listUnresolvedIssues();
  const { kept, unmapped, otherRepo } = filterIssuesForRepo(
    issues,
    opts.projectRepoMap,
    opts.repo,
  );
  const nowMs = (opts.now ?? Date.now)();
  const providerPrior = opts.prior.filter(
    (p) => !p.fingerprint.startsWith(RELIABILITY_PREFIX),
  );
  const prior = new Map(providerPrior.map((p) => [p.fingerprint, p]));
  const metrics = {
    new: 0,
    regressed: 0,
    unchanged: 0,
    resolved: 0,
    held: 0,
    awaiting_close: 0,
    unmapped,
    other_repo: otherRepo,
  };
  const accounts = accountsByErrorKey(providerPrior);
  const findings: FindingRecord[] = [];
  let newlyTracked = 0;

  for (const issue of kept) {
    const before = prior.get(issue.id);
    const serious = opts.serious?.[issue.id];
    const d = decide(issue, before, serious, accounts, nowMs);
    const detail = {
      ...toDetail(issue, opts.repo),
      ...pick(before?.detail, IDENTITY_FIELDS),
      ...(d.status === "tracking" && isHoldKind(d.heldReason)
        ? pick(before?.detail, HOLD_FIELDS)
        : {}),
    } as Record<string, unknown>;
    if (d.status === "tracking") {
      detail.heldReason = d.heldReason;
      if (d.heldReason === "quiet") metrics.awaiting_close++;
      else metrics.held++;
      if (before?.status !== "tracking") newlyTracked++;
    } else {
      if (d.openedReason) detail.openedReason = d.openedReason;
      if (!before || before.status === "tracking") metrics.new++;
      else if (
        before.status !== "open" ||
        issue.count > Number(before.detail?.count ?? 0)
      )
        metrics.regressed++;
      else metrics.unchanged++;
    }
    findings.push({ fingerprint: issue.id, status: d.status, detail });
  }

  const listed = new Set(issues.map((i) => i.id));
  const mine = new Set(kept.map((i) => i.id));
  for (const p of providerPrior) {
    // A held finding is gone only when the provider no longer lists it at all:
    // losing its project mapping must not read as resolved, then returned.
    const gone =
      (p.status === "open" && !mine.has(p.fingerprint)) ||
      (p.status === "tracking" && !listed.has(p.fingerprint));
    if (!gone) continue;
    metrics.resolved++;
    findings.push({
      fingerprint: p.fingerprint,
      status: "resolved",
      detail: { ...(p.detail ?? {}), repo: opts.repo },
    });
  }

  const changed =
    metrics.new + metrics.regressed + metrics.resolved + newlyTracked > 0;
  return {
    outcome: changed ? "ok" : "no_op",
    metrics,
    machineState: { projectRepoMap: opts.projectRepoMap },
    findings,
  };
}
