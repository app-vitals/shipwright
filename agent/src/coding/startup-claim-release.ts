/**
 * agent/src/coding/startup-claim-release.ts
 *
 * Start-up claim release. The agent runs as a single replica with a Recreate
 * rollout, so when a pod is replaced the in-progress run dies and its task or
 * PR claim stays held until the stale-claim reaper frees it (~1h, counting a
 * skip). Once per process, before the first loop dispatch, this pass releases
 * every claim this agent still holds from before the process started: such a
 * claim cannot belong to a live run, so it is an orphan.
 *
 * Release goes through the existing POST /tasks/:id/release and
 * POST /prs/:id/release routes, which clear only the claim fields (and reset
 * in_progress -> pending / a non-terminal reviewState -> pending). They never
 * touch skipCount, lastSkipReason, branch or pr, and a posted/approved review
 * keeps its state. The saved session (keyed dev-task:{taskId}) lives in the
 * agent's own session store and is untouched, so the next dispatch resumes it.
 *
 * Shape mirrors claim-invariant-reconciler.ts: injected deps, a pure core,
 * per-item error isolation, and a buildProductionDeps() factory. Fail-soft:
 * errors are logged, and `runOnceBounded` gives up after a timeout so the
 * first dispatch is never held up for long.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

/** The fields of a task or PR record this pass reads. */
export interface ClaimRecord {
  id: string;
  /** Tasks only. */
  status?: string;
  claimedBy: string | null;
  claimedAt?: string | null;
  heartbeatAt?: string | null;
  /** PRs only. */
  reviewState?: string;
}

export interface StartupClaimReleaseDeps {
  /** This agent's claim identity (SHIPWRIGHT_AGENT_ID). */
  agentId: string;
  /** Process start time (epoch ms), from the injected clock. */
  startedAtMs: number;
  getScopedRepos: () => string[];
  /** In-progress tasks claimed by this agent (all pages). */
  listClaimedTasks: () => Promise<ClaimRecord[]>;
  /** Fresh read of one task; null when it no longer exists. */
  getTask: (id: string) => Promise<ClaimRecord | null>;
  releaseTask: (id: string) => Promise<void>;
  /** Open PR records in a repo that carry a claim (all pages). */
  listClaimedPrs: (repo: string) => Promise<ClaimRecord[]>;
  /** Fresh read of one PR record; null when it no longer exists. */
  getPr: (id: string) => Promise<ClaimRecord | null>;
  releasePr: (id: string) => Promise<void>;
}

// ─── Selection rule ───────────────────────────────────────────────────────────

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * True when `record` is a claim this agent left behind in an earlier process:
 * claimed by `agentId`, (for a task) in_progress, with `claimedAt` and
 * `heartbeatAt` both strictly before `startedAtMs`. A missing or unparseable
 * `claimedAt` is kept (unknown age); a null `heartbeatAt` means it was never
 * heartbeated, so it cannot be newer than the start.
 */
export function isOrphanedClaim(
  record: ClaimRecord,
  kind: "task" | "pr",
  agentId: string,
  startedAtMs: number,
): boolean {
  if (!record.claimedBy || record.claimedBy !== agentId) return false;
  if (kind === "task" && record.status !== "in_progress") return false;
  const claimedAt = parseMs(record.claimedAt);
  if (claimedAt === null || claimedAt >= startedAtMs) return false;
  if (record.heartbeatAt) {
    const heartbeatAt = parseMs(record.heartbeatAt);
    if (heartbeatAt === null || heartbeatAt >= startedAtMs) return false;
  }
  return true;
}

// ─── Core ─────────────────────────────────────────────────────────────────────

const LOG = "[startup-claim-release]";

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function releaseOrphans(
  kind: "task" | "pr",
  candidates: ClaimRecord[],
  deps: StartupClaimReleaseDeps,
  signal: AbortSignal | undefined,
): Promise<number> {
  let released = 0;
  for (const candidate of candidates) {
    if (signal?.aborted) break;
    if (!isOrphanedClaim(candidate, kind, deps.agentId, deps.startedAtMs)) {
      continue;
    }
    try {
      // Re-read just before releasing: the listing may be stale.
      const fresh = await (kind === "task"
        ? deps.getTask(candidate.id)
        : deps.getPr(candidate.id));
      if (
        !fresh ||
        !isOrphanedClaim(fresh, kind, deps.agentId, deps.startedAtMs)
      ) {
        continue;
      }
      if (signal?.aborted) break;
      await (kind === "task"
        ? deps.releaseTask(candidate.id)
        : deps.releasePr(candidate.id));
      released += 1;
    } catch (err) {
      console.error(
        `${LOG} failed to release ${kind} ${candidate.id}:`,
        errMsg(err),
      );
    }
  }
  return released;
}

/** Release this agent's leftover claims from before the process started. */
export async function releaseStartupClaims(
  deps: StartupClaimReleaseDeps,
  signal?: AbortSignal,
): Promise<void> {
  let tasks = 0;
  let prs = 0;

  try {
    const claimed = await deps.listClaimedTasks();
    tasks = await releaseOrphans("task", claimed, deps, signal);
  } catch (err) {
    console.error(`${LOG} failed to list claimed tasks:`, errMsg(err));
  }

  for (const repo of deps.getScopedRepos()) {
    if (signal?.aborted) break;
    try {
      const claimed = await deps.listClaimedPrs(repo);
      prs += await releaseOrphans("pr", claimed, deps, signal);
    } catch (err) {
      console.error(
        `${LOG} failed to list claimed PRs for ${repo}:`,
        errMsg(err),
      );
    }
  }

  console.log(`${LOG} released tasks=${tasks} prs=${prs}`);
}

/**
 * Wrap `run` so it executes at most once per process and never blocks its
 * caller longer than `timeoutMs`. Every call returns the same promise, which
 * always resolves: errors are logged, and on timeout the run is signalled to
 * stop and the caller moves on.
 */
export function runOnceBounded(
  run: (signal: AbortSignal) => Promise<void>,
  timeoutMs: number,
): () => Promise<void> {
  let started: Promise<void> | undefined;
  return () => {
    started ??= (async () => {
      const ac = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          console.error(`${LOG} timed out after ${timeoutMs}ms; continuing`);
          ac.abort();
          resolve();
        }, timeoutMs);
      });
      try {
        await Promise.race([run(ac.signal), timeout]);
      } catch (err) {
        console.error(`${LOG} failed:`, errMsg(err));
      } finally {
        clearTimeout(timer);
      }
    })();
    return started;
  };
}

// ─── Production deps ──────────────────────────────────────────────────────────

const PAGE_LIMIT = 200;

export function buildProductionDeps(opts: {
  agentId: string;
  startedAtMs: number;
  getScopedRepos: () => string[];
  fetchFn?: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}): StartupClaimReleaseDeps {
  const baseUrl = (process.env.SHIPWRIGHT_TASK_STORE_URL ?? "")
    .trim()
    .replace(/\/$/, "");
  const token = (process.env.SHIPWRIGHT_TASK_STORE_TOKEN ?? "").trim();
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  const doFetch = opts.fetchFn ?? fetch;

  async function getJson(path: string): Promise<unknown | null> {
    const res = await doFetch(`${baseUrl}${path}`, { headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`task-store GET ${path} → ${res.status}`);
    return res.json();
  }

  async function post(path: string): Promise<void> {
    const res = await doFetch(`${baseUrl}${path}`, {
      method: "POST",
      headers,
      body: "{}",
    });
    if (!res.ok) throw new Error(`task-store POST ${path} → ${res.status}`);
  }

  async function listAll(
    path: string,
    params: Record<string, string>,
    key: "tasks" | "prs",
  ): Promise<ClaimRecord[]> {
    const out: ClaimRecord[] = [];
    let cursor: string | null = null;
    do {
      const qs = new URLSearchParams({
        ...params,
        limit: String(PAGE_LIMIT),
        ...(cursor ? { cursor } : {}),
      });
      const data = (await getJson(`${path}?${qs}`)) as {
        [k: string]: unknown;
        nextCursor?: string | null;
      } | null;
      out.push(...((data?.[key] as ClaimRecord[] | undefined) ?? []));
      cursor = data?.nextCursor ?? null;
    } while (cursor);
    return out;
  }

  return {
    agentId: opts.agentId,
    startedAtMs: opts.startedAtMs,
    getScopedRepos: opts.getScopedRepos,
    listClaimedTasks: () =>
      listAll(
        "/tasks",
        {
          claimedBy: opts.agentId,
          status: "in_progress",
          fields: "status,claimedBy,claimedAt,heartbeatAt",
        },
        "tasks",
      ),
    getTask: async (id) =>
      (await getJson(`/tasks/${encodeURIComponent(id)}`)) as ClaimRecord | null,
    releaseTask: (id) => post(`/tasks/${encodeURIComponent(id)}/release`),
    // GET /prs has no claimedBy filter: list the repo's open PR records
    // (a small set) with a field projection and filter client-side.
    listClaimedPrs: (repo) =>
      listAll(
        "/prs",
        {
          repo,
          state: "open",
          fields: "claimedBy,claimedAt,heartbeatAt,reviewState",
        },
        "prs",
      ),
    getPr: async (id) =>
      (await getJson(`/prs/${encodeURIComponent(id)}`)) as ClaimRecord | null,
    releasePr: (id) => post(`/prs/${encodeURIComponent(id)}/release`),
  };
}
