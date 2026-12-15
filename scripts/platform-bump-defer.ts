/**
 * scripts/platform-bump-defer.ts
 *
 * Defers the platform bump while a task owns the bump branch (RCR-5.5).
 * Consumer tasks use chore/platform-release as their branch, so a live task
 * on it means a developer owns the bump and a force-push would clobber their
 * work. For a minor or patch, live means in_progress, pr_open, or pending and
 * ready (no unmet blockedBy); a pending task still waiting on dependencies is
 * not live work and does not hold the branch. For a major (X.0.0), any open
 * task on the branch defers, pending with unmet dependencies included: an
 * adoption task that depends on <id>@released can become ready minutes after
 * the release is tagged, so a major waits only while such a task exists and
 * bumps when none does. bump-agent.yml runs this before it
 * changes anything: on a hit it reports "deferred behind task X" through the
 * conductor's signal (an artifact named `bump-deferred-<task id>`, see the
 * release-conductor runbook's bump-workflows outcomes) and ends successfully.
 *
 * Fails closed: when the lookup cannot be completed the script exits 1 with a
 * clear message, so the bump never proceeds on a guess.
 *
 * Usage (CI): TASK_STORE_URL=... TASK_STORE_TOKEN=... \
 *   [TASK_STORE_ACCOUNT_ID=...] \
 *   bun scripts/platform-bump-defer.ts <repo> <branch> [<version>]
 * (a missing or non-X.Y.Z version is treated as a non-major: today's rule).
 * Prints `deferred=true|false` and `task=<id>` (when deferred) on stdout, in
 * GITHUB_OUTPUT format. Exit 0 = decision made, exit 1 = lookup failed.
 */

export const OPEN_STATUSES = ["pending", "in_progress", "pr_open"] as const;

export interface TaskRef {
  id: string;
  status?: string;
  repo?: string;
  branch?: string | null;
  /** Derived by the task store; non-empty means the task is not ready. */
  blockedBy?: unknown[];
}

/** A pending task is live only when the store reports no unmet blockedBy. */
function isLive(t: TaskRef): boolean {
  if (t.status === "pending") {
    // Fail closed: a missing/malformed blockedBy is not evidence of being blocked.
    return !Array.isArray(t.blockedBy) || t.blockedBy.length === 0;
  }
  return t.status === "in_progress" || t.status === "pr_open";
}

/** A semver major release is X.0.0 (semantic-release cuts X.0.0 for breaking changes). */
export function isMajorVersion(version: string | undefined): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version?.trim() ?? "");
  return m !== null && m[2] === "0" && m[3] === "0";
}

/**
 * First deferring task on `repo`/`branch`, in the order returned; null when
 * none. A major defers behind any open task (the lookup only returns open
 * statuses); a minor or patch only behind a live one.
 */
export function findDeferringTask(
  tasks: readonly TaskRef[],
  repo: string,
  branch: string,
  major = false,
): TaskRef | null {
  return (
    tasks.find(
      (t) => t.branch === branch && t.repo === repo && (major || isLive(t)),
    ) ?? null
  );
}

/** The conductor reads this artifact name; the task id must be a safe file/artifact name. */
export function deferralArtifactName(taskId: string): string {
  return `bump-deferred-${taskId}`;
}

/** Task ids go into an artifact name and a shell-visible output: refuse odd shapes. */
export function isSafeTaskId(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id);
}

export class LookupError extends Error {}

/** Look up open tasks (blockedBy included, so pending ones can be judged) on the branch, one request per open status. */
export async function lookupOpenTasks(
  fetchFn: typeof fetch,
  baseUrl: string,
  token: string,
  branch: string,
  accountId?: string,
): Promise<TaskRef[]> {
  const out: TaskRef[] = [];
  for (const status of OPEN_STATUSES) {
    const url = new URL("/tasks", baseUrl);
    url.searchParams.set("status", status);
    url.searchParams.set("branch", branch);
    url.searchParams.set("fields", "status,repo,branch,blockedBy");
    url.searchParams.set("limit", "1000");
    if (accountId) url.searchParams.set("accountId", accountId);
    let res: Response;
    try {
      res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (err) {
      throw new LookupError(
        `task-store lookup failed (${status}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      throw new LookupError(
        `task-store lookup failed (${status}): HTTP ${res.status}`,
      );
    }
    const body = (await res.json().catch(() => null)) as {
      tasks?: unknown;
    } | null;
    if (!body || !Array.isArray(body.tasks)) {
      throw new LookupError(
        `task-store lookup failed (${status}): unexpected response shape`,
      );
    }
    out.push(...(body.tasks as TaskRef[]));
  }
  return out;
}

export async function decide(
  fetchFn: typeof fetch,
  env: Record<string, string | undefined>,
  repo: string,
  branch: string,
  version?: string,
): Promise<{ deferred: false } | { deferred: true; taskId: string }> {
  const baseUrl = env.TASK_STORE_URL?.trim();
  const token = env.TASK_STORE_TOKEN?.trim();
  if (!baseUrl || !token) {
    throw new LookupError(
      "TASK_STORE_URL and TASK_STORE_TOKEN must be set to check for a task on the bump branch",
    );
  }
  // Read-only. TASK_STORE_ACCOUNT_ID narrows the lookup to one account; unset
  // it looks in every account, which is intended: a task in any account that
  // owns the bump branch must defer the bump.
  const accountId = env.TASK_STORE_ACCOUNT_ID?.trim() || undefined;
  const tasks = await lookupOpenTasks(
    fetchFn,
    baseUrl,
    token,
    branch,
    accountId,
  );
  const hit = findDeferringTask(tasks, repo, branch, isMajorVersion(version));
  if (!hit) return { deferred: false };
  if (!isSafeTaskId(hit.id)) {
    throw new LookupError(`task-store returned an unusable task id: ${hit.id}`);
  }
  return { deferred: true, taskId: hit.id };
}

if (import.meta.main) {
  const [repo, branch, version] = process.argv.slice(2);
  if (!repo || !branch) {
    console.error("usage: platform-bump-defer.ts <repo> <branch> [<version>]");
    process.exit(2);
  }
  try {
    const result = await decide(fetch, process.env, repo, branch, version);
    console.log(`deferred=${result.deferred}`);
    if (result.deferred) {
      console.log(`task=${result.taskId}`);
      console.error(
        `::notice::Bump deferred behind task ${result.taskId}: it is open on ${branch}, so a developer owns the bump. Nothing was pushed.`,
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `::error::Cannot tell whether a task owns ${branch}: ${msg}. Failing closed: the bump is not pushed.`,
    );
    process.exit(1);
  }
}
