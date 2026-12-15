/**
 * agent/src/coding/pr-cron-labels.ts
 *
 * PR label reconciler (sibling of pr-census.ts). Every open PR linked to a
 * task-store task (join on repo + pr, any originKind including none) gets the
 * `shipwright` label; PRs whose task was opened by a registered system cron
 * (`originKind === "cron"` and `originRef` is a system-cron id) also get a
 * `cron:<originRef>` label so humans can see which cron job opened it. Any
 * other `cron:*` label on a task-linked PR (e.g. a leaked cuid) is removed.
 * PRs with no linked task are left untouched.
 *
 * Labelling covers open PRs plus PRs merged in the last 24h, so a task-linked
 * PR opened and merged between sweeps still gets its labels. Stale-label
 * removal stays open-only.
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

/** Shape of one `gh pr list --state open|merged --json number,labels` result. */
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

/** One PR to strip stale `cron:*` labels from. */
export interface CronLabelRemoval {
  prNumber: number;
  names: string[];
}

export interface PrCronLabelsDeps {
  getScopedRepos: () => string[];
  /** Clock for the merged-PR window; defaults to the wall clock. */
  now?: () => Date;
  /** Ids of registered system crons (task-store `GET /system-crons`). */
  listSystemCronIds: () => Promise<string[]>;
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
  /** `gh pr edit <pr> --remove-label <a,b> --repo <repo>`. */
  removeLabel: (
    repo: string,
    prNumber: number,
    names: string[],
  ) => Promise<void>;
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

function indexTasksByPr(
  tasks: CronLabelTaskRecord[],
): Map<number, CronLabelTaskRecord> {
  const tasksByPr = new Map<number, CronLabelTaskRecord>();
  for (const task of tasks) {
    if (task.pr !== null && task.pr !== undefined) {
      tasksByPr.set(task.pr, task);
    }
  }
  return tasksByPr;
}

/** The task's cron originRef when it qualifies for a `cron:` label, else null. */
function qualifyingCronRef(
  task: CronLabelTaskRecord,
  systemCronIds: ReadonlySet<string>,
): string | null {
  const ref = task.originRef;
  return task.originKind === "cron" &&
    typeof ref === "string" &&
    systemCronIds.has(ref)
    ? ref
    : null;
}

/**
 * Select task-linked open PRs carrying a `cron:*` label their task does not
 * qualify for. A qualifying label is kept; PRs with no linked task are skipped.
 */
export function selectLabelsToRemove(
  prs: GhOpenPr[],
  tasks: CronLabelTaskRecord[],
  systemCronIds: ReadonlySet<string>,
): CronLabelRemoval[] {
  const tasksByPr = indexTasksByPr(tasks);
  const removals: CronLabelRemoval[] = [];
  for (const pr of prs) {
    const task = tasksByPr.get(pr.number);
    if (!task) continue;
    const ref = qualifyingCronRef(task, systemCronIds);
    const keep = ref === null ? null : cronLabelName(ref);
    const names = (pr.labels ?? [])
      .map((l) => l.name)
      .filter((n) => n.startsWith(CRON_LABEL_PREFIX) && n !== keep);
    if (names.length > 0) removals.push({ prNumber: pr.number, names });
  }
  return removals;
}

/**
 * Select open PRs that need labels. Any PR linked to a task needs
 * `shipwright`; a task opened by a system cron also needs
 * `cron:<originRef>`. Labels the PR already carries are omitted, and PRs with
 * nothing missing (or no linked task) are skipped.
 */
export function selectPrsToLabel(
  prs: GhOpenPr[],
  tasks: CronLabelTaskRecord[],
  systemCronIds: ReadonlySet<string>,
): CronLabelTarget[] {
  const tasksByPr = indexTasksByPr(tasks);

  const targets: CronLabelTarget[] = [];
  for (const pr of prs) {
    const task = tasksByPr.get(pr.number);
    if (!task) continue;
    const wanted: LabelSpec[] = [SHIPWRIGHT_LABEL];
    const originRef = qualifyingCronRef(task, systemCronIds);
    if (originRef !== null) {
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

const MERGED_WINDOW_MS = 24 * 60 * 60 * 1000;

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function processRepo(
  deps: PrCronLabelsDeps,
  repo: string,
  systemCronIds: ReadonlySet<string>,
): Promise<void> {
  const tasks = await deps.listTasksWithPr(repo);
  if (tasks.length === 0) return;

  const owner = ownerOfRepo(repo);
  const openPrs = await deps.ghJson<GhOpenPr[]>(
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
    owner,
  );

  // PRs merged in the last 24h still get labels. A failure here must not stop
  // the open sweep, so it degrades to no merged PRs.
  const since = new Date(
    (deps.now ?? (() => new Date()))().getTime() - MERGED_WINDOW_MS,
  ).toISOString();
  let mergedPrs: GhOpenPr[] = [];
  try {
    mergedPrs = await deps.ghJson<GhOpenPr[]>(
      [
        "pr",
        "list",
        "--state",
        "merged",
        "--search",
        `merged:>=${since}`,
        "--json",
        "number,labels",
        "--limit",
        "100",
        "--repo",
        repo,
      ],
      owner,
    );
  } catch (err) {
    console.warn(
      `[pr-cron-labels] failed to list merged PRs for ${repo}:`,
      errMsg(err),
    );
  }

  for (const removal of selectLabelsToRemove(openPrs, tasks, systemCronIds)) {
    try {
      await deps.removeLabel(repo, removal.prNumber, removal.names);
    } catch (err) {
      console.warn(
        `[pr-cron-labels] failed to remove ${removal.names.join(",")} from ${repo}#${removal.prNumber}:`,
        errMsg(err),
      );
    }
  }

  // Open and merged lists are deduped by PR number so each PR is targeted once.
  const labelable = [
    ...new Map([...openPrs, ...mergedPrs].map((p) => [p.number, p])).values(),
  ];
  const targets = selectPrsToLabel(labelable, tasks, systemCronIds);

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
  // Without the registry we cannot tell which labels qualify; skip the sweep
  // rather than strip or add labels blindly.
  let systemCronIds: Set<string>;
  try {
    systemCronIds = new Set(await deps.listSystemCronIds());
  } catch (err) {
    console.warn("[pr-cron-labels] failed to list system crons:", errMsg(err));
    return;
  }
  for (const repo of repos) {
    try {
      await processRepo(deps, repo, systemCronIds);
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
    listSystemCronIds: async () => {
      const res = await doFetch(`${baseUrl}/system-crons`, { headers });
      if (!res.ok) {
        throw new Error(`task-store GET /system-crons → ${res.status}`);
      }
      const data = (await res.json()) as { systemCrons?: { id: string }[] };
      return (data.systemCrons ?? []).map((c) => c.id);
    },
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
    removeLabel: (repo, prNumber, names) =>
      opts.ghRun(
        [
          "pr",
          "edit",
          String(prNumber),
          "--remove-label",
          names.join(","),
          "--repo",
          repo,
        ],
        ownerOfRepo(repo),
      ),
  };
}
