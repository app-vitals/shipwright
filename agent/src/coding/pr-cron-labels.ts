/**
 * agent/src/coding/pr-cron-labels.ts
 *
 * Cron PR label reconciler (sibling of pr-census.ts). For each open PR whose
 * linked task (join on repo + pr) was opened by a cron job
 * (`originKind === "cron"` with a non-empty `originRef`), ensure the PR carries
 * a `cron:<originRef>` label so humans can see which cron job opened it.
 *
 * Per repo: `gh label create --force` (idempotent) then `gh pr edit
 * --add-label`. Per-repo and per-PR failures log a warning and continue;
 * `runPrCronLabels` never throws.
 */

import { ownerOfRepo } from "@app-vitals/agent-runtime/gh-helpers";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Minimal task-store Task shape this pass needs. */
export interface CronLabelTaskRecord {
  pr?: number | null;
  originKind?: string | null;
  originRef?: string | null;
}

/** Shape of one `gh pr list --state open --json number,labels` result. */
export interface GhOpenPr {
  number: number;
  labels?: { name: string }[];
}

/** One PR to label. */
export interface CronLabelTarget {
  prNumber: number;
  label: string;
  description: string;
}

export interface PrCronLabelsDeps {
  getScopedRepos: () => string[];
  ghJson: <T>(args: string[], owner: string) => Promise<T>;
  /** All task-store tasks for a repo with a non-null `pr`. */
  listTasksWithPr: (repo: string) => Promise<CronLabelTaskRecord[]>;
  /** `gh label create <name> --description <d> --force --repo <repo>`. */
  createLabel: (
    repo: string,
    name: string,
    description: string,
  ) => Promise<void>;
  /** `gh pr edit <pr> --add-label <name> --repo <repo>`. */
  addLabel: (repo: string, prNumber: number, name: string) => Promise<void>;
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** GitHub's label-name limit is 50 characters. */
export const MAX_LABEL_LENGTH = 50;
export const CRON_LABEL_PREFIX = "cron:";

// ─── Pure selection ───────────────────────────────────────────────────────────

/** `cron:<originRef>` truncated to GitHub's 50-char label limit. */
export function cronLabelName(originRef: string): string {
  return `${CRON_LABEL_PREFIX}${originRef}`.slice(0, MAX_LABEL_LENGTH);
}

/**
 * Select open PRs that need a cron label: the linked task is cron-originated
 * with a non-empty originRef and the PR lacks the label. PRs with no linked
 * task are skipped.
 */
export function selectPrsToLabel(
  prs: GhOpenPr[],
  tasks: CronLabelTaskRecord[],
): CronLabelTarget[] {
  const tasksByPr = new Map<number, CronLabelTaskRecord>();
  for (const task of tasks) {
    if (task.pr !== null && task.pr !== undefined) {
      tasksByPr.set(task.pr, task);
    }
  }

  const targets: CronLabelTarget[] = [];
  for (const pr of prs) {
    const task = tasksByPr.get(pr.number);
    if (!task || task.originKind !== "cron") continue;
    const originRef = task.originRef;
    if (typeof originRef !== "string" || originRef.length === 0) continue;

    const label = cronLabelName(originRef);
    if ((pr.labels ?? []).some((l) => l.name === label)) continue;

    targets.push({
      prNumber: pr.number,
      label,
      description: `Opened by the Shipwright ${originRef} cron job`,
    });
  }
  return targets;
}

// ─── Runner ───────────────────────────────────────────────────────────────────

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function processRepo(
  deps: PrCronLabelsDeps,
  repo: string,
): Promise<void> {
  const tasks = await deps.listTasksWithPr(repo);
  if (tasks.length === 0) return;

  const prs = await deps.ghJson<GhOpenPr[]>(
    [
      "pr",
      "list",
      "--state",
      "open",
      "--json",
      "number,labels",
      "--limit",
      "100",
      "--repo",
      repo,
    ],
    ownerOfRepo(repo),
  );

  for (const target of selectPrsToLabel(prs, tasks)) {
    try {
      await deps.createLabel(repo, target.label, target.description);
      await deps.addLabel(repo, target.prNumber, target.label);
    } catch (err) {
      console.warn(
        `[pr-cron-labels] failed to label ${repo}#${target.prNumber}:`,
        errMsg(err),
      );
    }
  }
}

/** Run one sweep across every scoped repo. Never throws. */
export async function runPrCronLabels(deps: PrCronLabelsDeps): Promise<void> {
  let repos: string[];
  try {
    repos = deps.getScopedRepos();
  } catch (err) {
    console.warn(
      "[pr-cron-labels] failed to resolve scoped repos:",
      errMsg(err),
    );
    return;
  }
  for (const repo of repos) {
    try {
      await processRepo(deps, repo);
    } catch (err) {
      console.warn(`[pr-cron-labels] failed to process ${repo}:`, errMsg(err));
    }
  }
}

// ─── Production deps ──────────────────────────────────────────────────────────

const TASK_PAGE_LIMIT = 50;

interface TaskListResponseJson {
  tasks: CronLabelTaskRecord[];
  nextCursor?: string | null;
}

/**
 * Production deps, mirroring pr-census.ts's `buildProductionDeps`: task-store
 * over HTTP (env-var URL/token, paginated, filtered client-side to tasks with
 * a PR) plus injected `gh` helpers.
 */
export function buildProductionDeps(opts: {
  ghJson: <T>(args: string[], owner: string) => Promise<T>;
  ghRun: (args: string[], owner: string) => Promise<void>;
  getScopedRepos: () => string[];
  fetchFn?: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}): PrCronLabelsDeps {
  const baseUrl = (process.env.SHIPWRIGHT_TASK_STORE_URL ?? "")
    .trim()
    .replace(/\/$/, "");
  const token = (process.env.SHIPWRIGHT_TASK_STORE_TOKEN ?? "").trim();
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  const doFetch = opts.fetchFn ?? fetch;

  return {
    getScopedRepos: opts.getScopedRepos,
    ghJson: opts.ghJson,
    listTasksWithPr: async (repo) => {
      const tasks: CronLabelTaskRecord[] = [];
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams({
          repo,
          limit: String(TASK_PAGE_LIMIT),
          ...(cursor !== null ? { cursor } : {}),
        });
        const res = await doFetch(`${baseUrl}/tasks?${params}`, { headers });
        if (!res.ok) {
          throw new Error(`task-store GET /tasks?${params} → ${res.status}`);
        }
        const data = (await res.json()) as
          | CronLabelTaskRecord[]
          | TaskListResponseJson;
        if (Array.isArray(data)) {
          tasks.push(...data);
          cursor = null;
        } else {
          tasks.push(...data.tasks);
          cursor = data.nextCursor ?? null;
        }
      } while (cursor !== null);
      return tasks.filter((t) => t.pr !== null && t.pr !== undefined);
    },
    createLabel: (repo, name, description) =>
      opts.ghRun(
        [
          "label",
          "create",
          name,
          "--description",
          description,
          "--force",
          "--repo",
          repo,
        ],
        ownerOfRepo(repo),
      ),
    addLabel: (repo, prNumber, name) =>
      opts.ghRun(
        ["pr", "edit", String(prNumber), "--add-label", name, "--repo", repo],
        ownerOfRepo(repo),
      ),
  };
}
