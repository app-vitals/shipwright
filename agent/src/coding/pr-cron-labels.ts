/**
 * agent/src/coding/pr-cron-labels.ts
 *
 * PR label reconciler (sibling of pr-census.ts). Every open PR linked to a
 * task-store task (join on repo + pr, any originKind including none) gets the
 * `shipwright` label; PRs whose task was opened by a cron job
 * (`originKind === "cron"` with a non-empty `originRef`) also get a
 * `cron:<originRef>` label so humans can see which cron job opened it. PRs with
 * no linked task are left untouched.
 *
 * Per repo: each needed label is upserted once (`gh label create --force` with
 * an explicit colour, only when at least one PR needs it), then one
 * `gh pr edit --add-label` per PR. Per-repo and per-PR failures log a warning
 * and continue; `runPrCronLabels` never throws.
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

/** A label to upsert on a repo. */
export interface LabelSpec {
  name: string;
  description: string;
  color: string;
}

/** One PR to label, with every label it is missing. */
export interface CronLabelTarget {
  prNumber: number;
  labels: LabelSpec[];
}

export interface PrCronLabelsDeps {
  getScopedRepos: () => string[];
  ghJson: <T>(args: string[], owner: string) => Promise<T>;
  /** All task-store tasks for a repo with a non-null `pr`. */
  listTasksWithPr: (repo: string) => Promise<CronLabelTaskRecord[]>;
  /** `gh label create <name> --description <d> --color <c> --force --repo <repo>`. */
  createLabel: (
    repo: string,
    name: string,
    description: string,
    color: string,
  ) => Promise<void>;
  /** `gh pr edit <pr> --add-label <a,b> --repo <repo>`. */
  addLabel: (repo: string, prNumber: number, names: string[]) => Promise<void>;
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** GitHub's label-name limit is 50 characters. */
export const MAX_LABEL_LENGTH = 50;
export const CRON_LABEL_PREFIX = "cron:";
export const SHIPWRIGHT_LABEL: LabelSpec = {
  name: "shipwright",
  description: "Opened by a Shipwright agent",
  color: "4F8EF7",
};
/** Fixed colour for every `cron:<ref>` label (avoids gh's random default). */
export const CRON_LABEL_COLOR = "8B5CF6";

// ─── Pure selection ───────────────────────────────────────────────────────────

/** `cron:<originRef>` truncated to GitHub's 50-char label limit. */
export function cronLabelName(originRef: string): string {
  return `${CRON_LABEL_PREFIX}${originRef}`.slice(0, MAX_LABEL_LENGTH);
}

/**
 * Select open PRs that need labels. Any PR linked to a task needs
 * `shipwright`; a cron-originated task with a non-empty originRef also needs
 * `cron:<originRef>`. Labels the PR already carries are omitted, and PRs with
 * nothing missing (or no linked task) are skipped.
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
    if (!task) continue;
    const wanted: LabelSpec[] = [SHIPWRIGHT_LABEL];
    const originRef = task.originRef;
    if (
      task.originKind === "cron" &&
      typeof originRef === "string" &&
      originRef.length > 0
    ) {
      wanted.push({
        name: cronLabelName(originRef),
        description: `Opened by the Shipwright ${originRef} cron job`,
        color: CRON_LABEL_COLOR,
      });
    }
    const have = new Set((pr.labels ?? []).map((l) => l.name));
    const labels = wanted.filter((l) => !have.has(l.name));
    if (labels.length > 0) targets.push({ prNumber: pr.number, labels });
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

  const targets = selectPrsToLabel(prs, tasks);

  // Upsert each needed label once per repo; labels that fail to upsert are
  // not applied.
  const specs = new Map<string, LabelSpec>();
  for (const t of targets) for (const l of t.labels) specs.set(l.name, l);
  const ready = new Set<string>();
  for (const spec of specs.values()) {
    try {
      await deps.createLabel(repo, spec.name, spec.description, spec.color);
      ready.add(spec.name);
    } catch (err) {
      console.warn(
        `[pr-cron-labels] failed to create label ${spec.name} on ${repo}:`,
        errMsg(err),
      );
    }
  }

  for (const target of targets) {
    const names = target.labels.map((l) => l.name).filter((n) => ready.has(n));
    if (names.length === 0) continue;
    try {
      await deps.addLabel(repo, target.prNumber, names);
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
    createLabel: (repo, name, description, color) =>
      opts.ghRun(
        [
          "label",
          "create",
          name,
          "--description",
          description,
          "--color",
          color,
          "--force",
          "--repo",
          repo,
        ],
        ownerOfRepo(repo),
      ),
    addLabel: (repo, prNumber, names) =>
      opts.ghRun(
        [
          "pr",
          "edit",
          String(prNumber),
          "--add-label",
          names.join(","),
          "--repo",
          repo,
        ],
        ownerOfRepo(repo),
      ),
  };
}
