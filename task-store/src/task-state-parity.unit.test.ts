/**
 * task-store/src/task-state-parity.unit.test.ts
 *
 * Parity harness (service-layer-consolidation 14.2): feeds the same session
 * fixtures to the admin renderer's own classifiers
 * (admin/src/coding/admin-ui-work-item-pages.ts) and to task-store's rollup
 * (session-rollup.ts + blocked-by.ts), and pins every place they disagree.
 *
 * Written BEFORE the consolidation, so KNOWN_DISAGREEMENTS records the old
 * admin behaviour next to task-store's. Task-store's behaviour is the one
 * that survives the change.
 */

import { describe, expect, it } from "bun:test";
import {
  classifyTaskState,
  computeSessionState,
  computeSessionWaitingTasks,
  computeWaitingSince,
  type TaskItem,
} from "@shipwright/admin/coding/admin-ui-work-item-pages";
import { computeBlockedBy } from "./blocked-by.ts";
import { FixedClock } from "./clock.ts";
import {
  computeSessionRollup,
  type SessionRollupTaskLike,
} from "./session-rollup.ts";
import { CLOSED_STATUSES } from "./statuses.ts";

type FixtureTask = Partial<SessionRollupTaskLike> & {
  id: string;
  status: string;
  updatedAt: string;
};

interface Fixture {
  name: string;
  tasks: FixtureTask[];
  /** `repo#number` pairs whose joined PullRequest.blocked is true. */
  blockedPrs?: string[];
  /** Tasks of other sessions, used only to resolve cross-session deps. */
  external?: FixtureTask[];
}

const T1 = "2026-09-01T00:00:00.000Z";
const T2 = "2026-09-02T00:00:00.000Z";
const T3 = "2026-09-03T00:00:00.000Z";

export const FIXTURES: Fixture[] = [
  { name: "empty-session", tasks: [] },
  {
    name: "all-closed",
    tasks: [
      { id: "a", status: "merged", updatedAt: T1 },
      { id: "b", status: "cancelled", updatedAt: T2 },
    ],
  },
  {
    name: "single-pending",
    tasks: [{ id: "a", status: "pending", updatedAt: T1 }],
  },
  {
    name: "in-progress-and-pr-open",
    tasks: [
      { id: "a", status: "in_progress", updatedAt: T1 },
      { id: "b", status: "pr_open", updatedAt: T2 },
      { id: "c", status: "approved", updatedAt: T3 },
    ],
  },
  {
    name: "explicit-blocked",
    tasks: [
      { id: "a", status: "blocked", blockedReason: "x", updatedAt: T2 },
      { id: "b", status: "pending", updatedAt: T1 },
    ],
  },
  {
    name: "hitl-no-deps",
    tasks: [{ id: "a", status: "pending", hitl: true, updatedAt: T1 }],
  },
  {
    name: "hitl-with-unmet-dep",
    tasks: [
      { id: "a", status: "pending", updatedAt: T1 },
      {
        id: "b",
        status: "pending",
        hitl: true,
        dependencies: ["a"],
        updatedAt: T2,
      },
    ],
  },
  {
    name: "hitl-with-satisfied-dep",
    tasks: [
      { id: "a", status: "done", updatedAt: T1 },
      {
        id: "b",
        status: "pending",
        hitl: true,
        dependencies: ["a"],
        updatedAt: T2,
      },
    ],
  },
  {
    name: "pending-with-unmet-dep-only",
    tasks: [
      { id: "a", status: "pending", updatedAt: T1 },
      { id: "b", status: "pending", dependencies: ["a"], updatedAt: T2 },
    ],
  },
  {
    name: "in-progress-with-unmet-dep",
    tasks: [
      { id: "a", status: "pending", updatedAt: T1 },
      { id: "b", status: "in_progress", dependencies: ["a"], updatedAt: T2 },
    ],
  },
  {
    name: "blocked-status-with-unmet-dep",
    tasks: [
      { id: "a", status: "pending", updatedAt: T1 },
      { id: "b", status: "blocked", dependencies: ["a"], updatedAt: T2 },
    ],
  },
  {
    name: "pr-blocked-in-progress",
    tasks: [{ id: "a", status: "pr_open", pr: 7, updatedAt: T1 }],
    blockedPrs: ["org/repo#7"],
  },
  {
    name: "pr-blocked-and-status-blocked",
    tasks: [{ id: "a", status: "blocked", pr: 7, updatedAt: T1 }],
    blockedPrs: ["org/repo#7"],
  },
  {
    name: "pr-blocked-and-hitl",
    tasks: [{ id: "a", status: "pr_open", pr: 7, hitl: true, updatedAt: T1 }],
    blockedPrs: ["org/repo#7"],
  },
  {
    name: "pr-blocked-but-closed",
    tasks: [
      { id: "a", status: "merged", pr: 7, updatedAt: T1 },
      { id: "b", status: "pending", updatedAt: T2 },
    ],
    blockedPrs: ["org/repo#7"],
  },
  {
    name: "pr-number-collision-across-repos",
    tasks: [
      { id: "a", status: "pr_open", pr: 7, repo: "org/one", updatedAt: T1 },
      { id: "b", status: "pr_open", pr: 7, repo: "org/two", updatedAt: T2 },
    ],
    blockedPrs: ["org/two#7"],
  },
  {
    name: "pr-not-blocked",
    tasks: [{ id: "a", status: "pr_open", pr: 7, updatedAt: T1 }],
    blockedPrs: ["org/repo#8"],
  },
  {
    name: "waiting-since-earliest-of-several",
    tasks: [
      { id: "a", status: "pending", hitl: true, updatedAt: T3 },
      { id: "b", status: "blocked", updatedAt: T1 },
      { id: "c", status: "in_progress", updatedAt: "2026-08-01T00:00:00.000Z" },
    ],
  },
  {
    name: "waiting-since-offset-timestamp",
    tasks: [
      {
        id: "a",
        status: "pending",
        hitl: true,
        updatedAt: "2026-09-01T02:00:00+02:00",
      },
    ],
  },
  {
    name: "cross-session-dep-closed",
    tasks: [
      {
        id: "b",
        status: "pending",
        hitl: true,
        dependencies: ["x"],
        updatedAt: T1,
      },
    ],
    external: [{ id: "x", status: "done", updatedAt: T1 }],
  },
  {
    name: "cross-session-dep-unresolved",
    tasks: [
      {
        id: "b",
        status: "pending",
        hitl: true,
        dependencies: ["x"],
        updatedAt: T1,
      },
    ],
  },
  {
    name: "flagged-dep-gate-unmet",
    tasks: [
      { id: "a", status: "merged", updatedAt: T1 },
      {
        id: "b",
        status: "pending",
        hitl: true,
        dependencies: ["a@deployed"],
        updatedAt: T2,
      },
    ],
  },
  {
    name: "same-branch-bundled-dep",
    tasks: [
      { id: "a", status: "pr_open", branch: "feat/x", updatedAt: T1 },
      {
        id: "b",
        status: "pending",
        hitl: true,
        branch: "feat/x",
        dependencies: ["a"],
        updatedAt: T2,
      },
    ],
  },
];

function makeRollupTask(t: FixtureTask): SessionRollupTaskLike {
  return {
    title: t.id,
    branch: null,
    dependencies: [],
    pr: null,
    hitl: null,
    blockedReason: null,
    repo: "org/repo",
    assignee: null,
    claimedBy: null,
    createdAt: T1,
    ...t,
  };
}

/** What the task-store serves on each task: blockedBy resolved over the pool. */
function toAdminTask(
  t: SessionRollupTaskLike,
  pool: SessionRollupTaskLike[],
): TaskItem {
  return {
    ...t,
    blockedBy: computeBlockedBy(t, pool),
  } as unknown as TaskItem;
}

/** The task-store's own per-task 4-state rule (listBlocked/listReady/state tabs). */
function taskStoreTaskState(
  t: SessionRollupTaskLike,
  pool: SessionRollupTaskLike[],
): "ready" | "in_progress" | "blocked" | "closed" {
  if ((CLOSED_STATUSES as readonly string[]).includes(t.status))
    return "closed";
  if (t.status === "blocked") return "blocked";
  if (computeBlockedBy(t, pool).length > 0) return "blocked";
  if (["in_progress", "pr_open", "approved"].includes(t.status))
    return "in_progress";
  return "ready";
}

interface Observed {
  sessionState: unknown;
  waitingSince: unknown;
  waitingKinds: unknown;
  taskStates: unknown;
}

function runBoth(f: Fixture): { admin: Observed; taskStore: Observed } {
  const tasks = f.tasks.map(makeRollupTask);
  const external = (f.external ?? []).map(makeRollupTask);
  const pool = [...tasks, ...external];
  const blockedPairs = new Set(f.blockedPrs ?? []);
  // task-store's session rollup receives blocked PR NUMBERS only
  // (PullRequestService.lookupBlockedPrNumbers), not (repo, number) pairs.
  const blocked = new Set(
    [...blockedPairs].map((p) => Number(p.split("#")[1])),
  );

  const rollup = computeSessionRollup(
    tasks,
    blocked,
    FixedClock(new Date(T3)),
    undefined,
    external,
  );

  const adminTasks = tasks.map((t) => toAdminTask(t, pool));
  const prsByTaskId = Object.fromEntries(
    tasks
      .filter((t) => t.pr != null && blockedPairs.has(`${t.repo}#${t.pr}`))
      .map((t) => [t.id, { blocked: true }]),
  );
  const waiting = computeSessionWaitingTasks(adminTasks, prsByTaskId as never);

  return {
    admin: {
      sessionState: computeSessionState(adminTasks, waiting),
      waitingSince: computeWaitingSince(waiting),
      waitingKinds: waiting.map((w) => `${w.task.id}:${w.kind}`),
      taskStates: adminTasks.map((t) => `${t.id}:${classifyTaskState(t)}`),
    },
    taskStore: {
      sessionState: rollup.state,
      waitingSince: rollup.waitingSince,
      waitingKinds: rollup.waitingTasks.map((w) => `${w.id}:${w.kind}`),
      taskStates: tasks.map((t) => `${t.id}:${taskStoreTaskState(t, pool)}`),
    },
  };
}

/**
 * Every (fixture, field) where the old admin output differs from task-store.
 * Task-store's value wins. Empty values mean both agree for every fixture.
 */
export const KNOWN_DISAGREEMENTS: Record<
  string,
  Partial<Record<keyof Observed, { admin: unknown; taskStore: unknown }>>
> = {
  // Admin returns the raw `updatedAt` string; task-store normalises to UTC ISO.
  "waiting-since-offset-timestamp": {
    waitingSince: {
      admin: "2026-09-01T02:00:00+02:00",
      taskStore: "2026-09-01T00:00:00.000Z",
    },
  },
  // Admin joins the PR per task on (repo, number); task-store's rollup is fed
  // blocked PR numbers only, so a blocked org/two#7 also flags org/one#7.
  "pr-number-collision-across-repos": {
    waitingKinds: {
      admin: ["b:pr_blocked"],
      taskStore: ["a:pr_blocked", "b:pr_blocked"],
    },
    waitingSince: {
      admin: "2026-09-02T00:00:00.000Z",
      taskStore: "2026-09-01T00:00:00.000Z",
    },
  },
};

describe("admin renderer vs task-store rollup: shared fixtures", () => {
  for (const f of FIXTURES) {
    it(`fixture ${f.name}`, () => {
      const { admin, taskStore } = runBoth(f);
      const known = KNOWN_DISAGREEMENTS[f.name] ?? {};
      for (const field of Object.keys(admin) as (keyof Observed)[]) {
        const pinned = known[field];
        if (pinned) {
          expect({
            field,
            admin: admin[field],
            taskStore: taskStore[field],
          }).toEqual({
            field,
            ...pinned,
          });
        } else {
          expect({ field, v: admin[field] }).toEqual({
            field,
            v: taskStore[field],
          });
        }
      }
    });
  }
});
