/**
 * plugins/shipwright/scripts/error-patrol/quiet-close.ts
 *
 * The quiet-close rule: an error with no new event for 14 days (isQuiet) and no
 * active task is resolved in the provider and its finding is recorded as
 * resolved with `detail.closedAs: "went_quiet"`, never as fixed. A provider
 * reopens it if it returns, and the next scan opens it at once.
 *
 * - Quietness is read from a fresh provider listing. An issue the listing does
 *   not hold is left alone: absence says nothing about its last event. A failed
 *   or truncated listing closes nothing.
 * - "No active task" means the finding's linked task and every error-fix task
 *   covering the issue (by id or confirmed cluster member) is cancelled or
 *   missing. deployed/done tasks count too: error-resolve resolves those as fixed.
 * - The dead task link is cleared on close, so an error that returns is filed
 *   again (error-fix skips a finding that has a `taskId`).
 * - A finding is written only after the provider call succeeds.
 * - At most QUIET_CLOSE_CAP closes per run, longest quiet first.
 */

import { type ActiveTask, isIssueActive } from "./cluster.ts";
import type { ErrorProvider } from "./provider.ts";
import { isQuiet, type PriorFinding } from "./repo-filter.ts";

export const QUIET_CLOSE_CAP = 20;

/** Every task status but cancelled. */
const LIVE_STATUSES =
  "pending,in_progress,blocked,pr_open,approved,merged,released,deployed,done";

export interface StoreOpts {
  baseUrl: string;
  token: string;
  fetchFn?: typeof fetch;
  /** Named on writes by admin tokens; omitted for agent tokens. */
  accountId?: string;
}

export interface QuietCloseInput {
  provider: ErrorProvider;
  cronId: string;
  repo: string;
  dryRun?: boolean;
  cap?: number;
  now?: () => number;
}

export interface QuietCloseSummary {
  closed: string[];
  /** Dry run only: what would be closed. */
  wouldClose: string[];
  /** The provider call failed: the finding is left as it was. */
  failed: string[];
  /** Resolved in the provider, but the store write failed. */
  unrecorded: string[];
  /** Eligible to be checked, left for a later run by the cap. */
  deferred: number;
}

interface Page<T> {
  findings?: T[];
  tasks?: T[];
  nextCursor?: string | null;
}

/** Authorized task-store requests, with cursor paging for list reads. */
export function client(o: StoreOpts) {
  const fetchFn = o.fetchFn ?? fetch;
  const headers = {
    Authorization: `Bearer ${o.token}`,
    "Content-Type": "application/json",
  };
  const send = (path: string, init: RequestInit = {}) =>
    fetchFn(`${o.baseUrl}${path}`, { ...init, headers });

  async function list<T>(
    resource: "findings" | "tasks",
    path: string,
    query: Record<string, string>,
  ): Promise<T[]> {
    const all: T[] = [];
    let cursor: string | null | undefined;
    do {
      const qs = new URLSearchParams(query);
      if (cursor) qs.set("cursor", cursor);
      const res = await send(`${path}?${qs}`);
      if (!res.ok) throw new Error(`GET ${path} failed: HTTP ${res.status}`);
      const body = (await res.json()) as Page<T>;
      all.push(...(body[resource] ?? []));
      cursor = body.nextCursor;
    } while (cursor);
    return all;
  }

  return { send, list };
}

/**
 * A linked task is dead when it is cancelled or missing. It may carry any id,
 * so it is looked up on its own. A lookup that fails says nothing: `unknown`.
 */
export async function linkedTaskState(
  store: Pick<ReturnType<typeof client>, "send">,
  taskId: string,
): Promise<"live" | "dead" | "unknown"> {
  try {
    const res = await store.send(`/tasks/${encodeURIComponent(taskId)}`);
    if (res.status === 404) return "dead";
    if (!res.ok) return "unknown";
    const { status } = (await res.json()) as { status?: string };
    return status === "cancelled" ? "dead" : "live";
  } catch {
    return "unknown";
  }
}

export async function runQuietClose(
  input: QuietCloseInput,
  o: StoreOpts,
): Promise<QuietCloseSummary> {
  const { provider, cronId, repo } = input;
  const cap = input.cap ?? QUIET_CLOSE_CAP;
  const nowMs = (input.now ?? Date.now)();
  const store = client(o);
  const summary: QuietCloseSummary = {
    closed: [],
    wouldClose: [],
    failed: [],
    unrecorded: [],
    deferred: 0,
  };

  const findings: PriorFinding[] = [];
  for (const status of ["open", "tracking"])
    findings.push(
      ...(await store.list<PriorFinding>("findings", "/patrol-findings", {
        cronId,
        repo,
        status,
        limit: "200",
      })),
    );
  if (findings.length === 0) return summary;

  const tasks = await store.list<ActiveTask>("tasks", "/tasks", {
    repo,
    idPrefix: "error-",
    status: LIVE_STATUSES,
    limit: "1000",
  });
  const lastSeen = new Map(
    (await provider.listUnresolvedIssues()).map((i) => [i.id, i.lastSeen]),
  );

  const quiet = findings
    .map((f) => ({ f, seen: lastSeen.get(f.fingerprint) ?? "" }))
    .filter(({ seen }) => isQuiet(seen, nowMs))
    .sort((a, b) => Date.parse(a.seen) - Date.parse(b.seen));

  for (const [index, { f }] of quiet.entries()) {
    const id = f.fingerprint;
    // Failures are capped too, so a provider outage does not try the whole backlog.
    if (
      summary.closed.length + summary.wouldClose.length >= cap ||
      summary.failed.length >= cap
    ) {
      summary.deferred = quiet.length - index;
      break;
    }
    if (isIssueActive(id, tasks)) continue;
    // An unknown state is left for a later run.
    if (f.taskId && (await linkedTaskState(store, f.taskId)) !== "dead")
      continue;
    if (input.dryRun) {
      summary.wouldClose.push(id);
      continue;
    }
    try {
      await provider.resolveIssue(id);
    } catch {
      summary.failed.push(id);
      continue;
    }
    summary.closed.push(id);
    const res = await store.send("/patrol-findings/batch", {
      method: "POST",
      body: JSON.stringify({
        ...(o.accountId ? { accountId: o.accountId } : {}),
        cronId,
        repo,
        findings: [
          {
            fingerprint: id,
            status: "resolved",
            taskId: null,
            detail: {
              ...(f.detail ?? {}),
              closedAs: "went_quiet",
              closedAt: new Date(nowMs).toISOString(),
            },
          },
        ],
      }),
    });
    if (!res.ok) summary.unrecorded.push(id);
  }
  return summary;
}
