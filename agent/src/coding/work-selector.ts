/**
 * agent/src/coding/work-selector.ts
 *
 * Pure helper: selectNextWorkItem(tasks, prs) → WorkItem | null
 *
 * Given a list of ready tasks (aged by createdAt) and a list of ready PRs
 * (aged by COALESCE(readyForReviewAt, readyForPatchAt),
 * already filtered by the caller to only the pipeline phases currently
 * enabled), returns the single best ready item across both entity types:
 * highest effective priority first (high > medium > low), then oldest first.
 * A `low` item older than SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS (default 7)
 * competes as `medium`; `high` never ages; a missing/unknown priority counts
 * as `medium`. No phase bias.
 *
 * The priority constants mirror task-store/src/priority.ts (agent/src has no
 * dependency on task-store). Kept isolated
 * from the loop orchestrator (WL-3.3) so it stays cleanly testable via
 * fixtures.
 *
 * `tasks` is already the ready-only candidate set (task-store's ?ready=true
 * query), so dependency satisfaction is computed server-side before this
 * function ever sees the list — a task is selectable purely on
 * status === "pending" and createdAt age.
 *
 * `prs` is, likewise, already an unclaimed-only candidate set — the
 * check-review/check-patch/check-merge collectors (LPF-2.2) request only
 * unclaimed PR records from the task-store via its `?ready=true` filter (or,
 * for check-review's specific need to distinguish "no record" from "claimed
 * record", perform an equivalent claim check inline before ever returning a
 * candidate). No local claim-filtering happens in this function — a PR
 * candidate is selectable purely on age, the same trust level task
 * candidates get above.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export interface WorkTaskCandidate {
  id: string;
  createdAt: string;
  title?: string;
  /**
   * Which task-type phase produced this candidate (PDR-4.1). Mirrors
   * WorkPrCandidate.phase's pattern: tagged once at each candidate's single
   * construction site (check-dev-task.ts leaves it unset, check-plan.ts sets
   * "plan"), and read by rankWorkItems/the loop orchestrator to route the
   * winning item to the right one-shot command. Optional, defaulting to
   * "dev-task", so every pre-PDR-4.1 candidate/fixture keeps its exact
   * current meaning.
   */
  phase?: "dev-task" | "plan" | "command";
  /** Task priority (low | medium | high). Missing/unknown counts as medium. */
  priority?: string;
  /**
   * The task's `repo` ("org/repo"), carried through from the task-store
   * record. Required for `phase: "plan"` candidates, whose dispatched command
   * is `/shipwright:plan-session {repo} {session} --autonomous {id}` rather
   * than dev-task's bare `{id}`. Also populated for dev-task candidates (when
   * the task has one) so the loop can derive the gh owner hint (GOR-1.3).
   */
  repo?: string;
  /** The task's planning-session slug. See `repo` above. */
  session?: string;
}

export interface WorkPrCandidate {
  id: string;
  age: string;
  phase?: "review" | "patch" | "merge";
  /** PR priority (low | medium | high). Missing/unknown counts as medium. */
  priority?: string;
  title?: string;
  /**
   * The PR author's GitHub login (POM-1.2) — forwarded by loop-orchestrator's
   * claimPr wrapper to POST /prs/claim so the task-store can derive `origin`
   * server-side. Named to mirror GitHub's own `author.login` field.
   */
  authorLogin?: string;
  /**
   * The PR's head branch name (POM-1.2) — forwarded alongside authorLogin.
   * Named `headRefName` (mirroring GitHub's own field) rather than the
   * task-store's shorter `headRef` column name; the rename happens at the
   * HTTP boundary in check-helpers.ts's claimPr().
   */
  headRefName?: string;
  /**
   * True when the PR author is a bot per the GitHub client's `is_bot` field
   * (POF-1.1/POF-1.2) — forwarded by loop-orchestrator's claimPr wrapper to
   * POST /prs/claim alongside authorLogin/headRefName so the task-store can
   * derive `origin` server-side ahead of the legacy login-string matching.
   * Mirrors task-store's POF-1.1 `DeriveOriginInput.authorIsBot`.
   */
  authorIsBot?: boolean;
  /**
   * True when the PR carries a label indicating CI/automation opened it
   * (POF-1.1/POF-1.2) — forwarded alongside authorIsBot. Mirrors
   * task-store's POF-1.1 `DeriveOriginInput.hasAutomatedLabel`.
   */
  hasAutomatedLabel?: boolean;
  /**
   * True when the PR carries a label indicating Shipwright itself opened it
   * (POF-1.1/POF-1.2) — forwarded alongside authorIsBot. Mirrors
   * task-store's POF-1.1 `DeriveOriginInput.hasShipwrightLabel`.
   */
  hasShipwrightLabel?: boolean;
  commitSha: string;
}

type WorkItem =
  | { type: "task"; task: WorkTaskCandidate }
  | { type: "pr"; pr: WorkPrCandidate };

/**
 * Full ranked view of a work candidate — used by rankWorkItems() below. A
 * task candidate carries its own optional `phase` tag (PDR-4.1: "dev-task"
 * or "plan"); an untagged one falls back to "dev-task", which is exactly
 * what every pre-PDR-4.1 task candidate meant when the field didn't exist.
 * Every real caller of getReviewCandidates/getPatchCandidates/
 * getMergeCandidates always sets WorkPrCandidate.phase (it's set once at
 * each candidate's single construction site, unconditionally) — so by the
 * time a PR candidate reaches rankWorkItems(), phase is never actually
 * undefined in practice, even though the field's declared type is optional
 * for backward compatibility with existing fixtures/tests. If an
 * unpopulated PR candidate ever did reach this function, it falls back to
 * "review" (documented here rather than silently defaulting elsewhere) —
 * an arbitrary but harmless choice, since ordering (the only thing
 * rankWorkItems is relied on for) is unaffected by phase.
 */
export interface RankedWorkItem {
  type: "task" | "pr";
  id: string;
  title?: string;
  phase: "dev-task" | "plan" | "command" | "review" | "patch" | "merge";
  age: string;
  /** Normalized declared priority (before low-aging), surfaced in the snapshot. */
  priority: Priority;
  /** Priority after low-aging: the value this item was ranked by. */
  effectivePriority: Priority;
  /**
   * The task's `org/repo`, present only for task items whose candidate carried
   * one. PR ids already encode their repo (`org/repo#N`), so PR items omit it.
   * Lets the admin annotate eligible agents for task rows.
   */
  repo?: string;
}

// ─── Priority ranking (mirrors task-store/src/priority.ts) ───────────────────

export type Priority = "low" | "medium" | "high";

const DEFAULT_LOW_AGING_DAYS = 7;
const DAY_MS = 86_400_000;
const TIER: Record<Priority, number> = { low: 1, medium: 2, high: 3 };

/** Reads SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS; invalid/negative falls back to 7. */
function lowAgingDays(): number {
  const raw = process.env.SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS?.trim();
  if (!raw) return DEFAULT_LOW_AGING_DAYS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_LOW_AGING_DAYS;
}

function normalizePriority(value: unknown): Priority {
  if (typeof value !== "string") return "medium";
  switch (value.trim().toLowerCase()) {
    case "urgent":
    case "critical":
    case "high":
      return "high";
    case "low":
      return "low";
    default:
      return "medium";
  }
}

/** Highest normalized priority among raw values (a PR linked to many tasks). */
export function highestPriority(values: unknown[]): Priority {
  let best: Priority = "medium";
  let bestTier = 0;
  for (const v of values) {
    const p = normalizePriority(v);
    if (TIER[p] > bestTier) {
      best = p;
      bestTier = TIER[p];
    }
  }
  return best;
}

/** A low item at/over the aging threshold ranks as medium. */
function agePriority(priority: Priority, age: string, now: number): Priority {
  if (priority !== "low") return priority;
  const ageMs = now - new Date(age).getTime();
  return ageMs >= lowAgingDays() * DAY_MS ? "medium" : "low";
}

interface Candidate {
  item: WorkItem;
  age: string;
  priority: Priority;
  effectivePriority: Priority;
}

/** Tasks first, then PRs (stable-sort tie-break), each with its effective priority. */
function buildCandidates(
  tasks: WorkTaskCandidate[],
  prs: WorkPrCandidate[],
  now: number,
): Candidate[] {
  const make = (item: WorkItem, age: string, raw?: string): Candidate => {
    const priority = normalizePriority(raw);
    const effectivePriority = agePriority(priority, age, now);
    return { item, age, priority, effectivePriority };
  };
  return [
    ...tasks.map((task) =>
      make({ type: "task", task }, task.createdAt, task.priority),
    ),
    ...prs.map((pr) => make({ type: "pr", pr }, pr.age, pr.priority)),
  ];
}

/** Higher effective priority first, then older first. */
function compareCandidates(a: Candidate, b: Candidate): number {
  const byPriority = TIER[b.effectivePriority] - TIER[a.effectivePriority];
  if (byPriority !== 0) return byPriority;
  return a.age < b.age ? -1 : a.age > b.age ? 1 : 0;
}

/**
 * Select the single best ready item across tasks and PRs: highest effective
 * priority, then oldest. Returns null when nothing is ready. `now` is
 * injectable for deterministic aging tests.
 *
 * `tasks` is trusted as already-ready (status === "pending" and dependency
 * satisfaction both guaranteed by task-store's ?ready=true endpoint), so no
 * local status re-check happens here.
 */
export function selectNextWorkItem(
  tasks: WorkTaskCandidate[],
  prs: WorkPrCandidate[],
  now: Date = new Date(),
): WorkItem | null {
  let best: Candidate | null = null;
  for (const c of buildCandidates(tasks, prs, now.getTime())) {
    if (!best || compareCandidates(c, best) < 0) best = c;
  }
  return best ? best.item : null;
}

/**
 * Rank ALL ready items (tasks and PRs) best-first — the full-list counterpart
 * to selectNextWorkItem()'s single winner; both share compareCandidates, so
 * the ordering matches repeatedly selecting and removing the winner.
 * Returns [] when both inputs are empty.
 *
 * Tie-break on equal priority and age is deterministic: tasks are appended before
 * PRs and Array.prototype.sort is stable, so ties keep tasks-before-PRs, then
 * input order within each group.
 */
export function rankWorkItems(
  tasks: WorkTaskCandidate[],
  prs: WorkPrCandidate[],
  now: Date = new Date(),
): RankedWorkItem[] {
  return buildCandidates(tasks, prs, now.getTime())
    .sort(compareCandidates)
    .map(({ item, age, priority, effectivePriority }): RankedWorkItem => {
      if (item.type === "task") {
        return {
          type: "task",
          id: item.task.id,
          title: item.task.title,
          // Untagged means dev-task, the only task phase before PDR-4.1.
          phase: item.task.phase ?? "dev-task",
          age,
          priority,
          effectivePriority,
          ...(item.task.repo ? { repo: item.task.repo } : {}),
        };
      }
      return {
        type: "pr",
        id: item.pr.id,
        title: item.pr.title,
        // Every real caller sets phase; "review" is an unreachable fallback.
        phase: item.pr.phase ?? "review",
        age,
        priority,
        effectivePriority,
      };
    });
}
