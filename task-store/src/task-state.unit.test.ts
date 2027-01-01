/**
 * task-store/src/task-state.unit.test.ts
 *
 * Unit tests for classifyTaskState / bucketTaskColumn, moved here from the
 * admin renderer's tests when task-store became the single source (14.2).
 */

import { describe, expect, test } from "bun:test";
import { computeBlockedBy } from "./blocked-by.ts";
import { FixedClock } from "./clock.ts";
import {
  computeSessionRollup,
  type SessionRollupTaskLike,
} from "./session-rollup.ts";
import {
  bucketTaskColumn,
  classifyBlockState,
  classifyTaskState,
  isUnstartedTask,
  REVIEW_BLOCK_PREFIXES,
  type TaskStateLike,
  type UnstartedTaskLike,
} from "./task-state.ts";

type Task = TaskStateLike & { id: string; title: string };

// ─── classifyTaskState (HBV-1.2) ─────────────────────────────────────────────
// Mirrors task-store/src/task-service.ts's list()/listReady()/listBlocked()
// grouping: blockedBy is computed server-side for every status (not just
// pending), so classifyTaskState must check it before the in_progress/
// pr_open/approved branch — otherwise an in_progress task carrying an
// unresolved dependency or hitl block gets misbucketed as "in_progress".

describe("classifyTaskState", () => {
  const BASE: Task = {
    id: "TASK-1",
    title: "Some task",
    status: "pending",
  };

  test.each(["in_progress", "pr_open", "approved"] as const)(
    "status %s with non-empty blockedBy classifies as blocked",
    (status) => {
      const task: Task = {
        ...BASE,
        status,
        blockedBy: [{ type: "hitl" }],
      };
      expect(classifyTaskState(task)).toBe("blocked");
    },
  );

  test.each(["in_progress", "pr_open", "approved"] as const)(
    "status %s with empty blockedBy still classifies as in_progress",
    (status) => {
      const task: Task = { ...BASE, status, blockedBy: [] };
      expect(classifyTaskState(task)).toBe("in_progress");
    },
  );

  test.each(["in_progress", "pr_open", "approved"] as const)(
    "status %s with no blockedBy field still classifies as in_progress",
    (status) => {
      const task: Task = { ...BASE, status };
      expect(classifyTaskState(task)).toBe("in_progress");
    },
  );

  test.each(["merged", "done", "deployed", "released", "cancelled"] as const)(
    "closed status %s takes precedence over a stale non-empty blockedBy",
    (status) => {
      const task: Task = {
        ...BASE,
        status,
        blockedBy: [{ type: "dependency", id: "TASK-0", status: "pending" }],
      };
      expect(classifyTaskState(task)).toBe("closed");
    },
  );

  test("explicit status blocked classifies as blocked", () => {
    const task: Task = { ...BASE, status: "blocked" };
    expect(classifyTaskState(task)).toBe("blocked");
  });

  test("pending status with unresolved blockedBy classifies as blocked", () => {
    const task: Task = {
      ...BASE,
      status: "pending",
      blockedBy: [{ type: "dependency", id: "TASK-0", status: "pending" }],
    };
    expect(classifyTaskState(task)).toBe("blocked");
  });

  test("pending status with no blockedBy classifies as ready", () => {
    const task: Task = { ...BASE, status: "pending", blockedBy: [] };
    expect(classifyTaskState(task)).toBe("ready");
  });
});

// ─── bucketTaskColumn (AXR-1.2) ──────────────────────────────────────────────
// Single source of truth for the 5-column task board (Queued / Claimed /
// In Progress / Blocked-HITL / Done), consumed later by AXR-1.3's board UI.
// Every task must resolve to exactly one column — including the edge case
// where both the task itself (status/hitl/blockedBy) and its joined PR
// (pr.blocked) are separately blocked.

describe("bucketTaskColumn", () => {
  const BASE: Task = {
    id: "TASK-1",
    title: "Some task",
    status: "pending",
  };

  test.each(["merged", "deployed", "released", "done", "cancelled"] as const)(
    "status %s buckets as done",
    (status) => {
      expect(bucketTaskColumn({ ...BASE, status })).toBe("done");
    },
  );

  test("status done wins over hitl:true (done takes precedence)", () => {
    const task: Task = { ...BASE, status: "done", hitl: true };
    expect(bucketTaskColumn(task)).toBe("done");
  });

  test("status done wins over a blocked joined PR (done takes precedence)", () => {
    const task: Task = { ...BASE, status: "done" };
    expect(bucketTaskColumn(task, true)).toBe("done");
  });

  test("explicit status blocked buckets as blocked_hitl", () => {
    const task: Task = { ...BASE, status: "blocked" };
    expect(bucketTaskColumn(task)).toBe("blocked_hitl");
  });

  test("hitl:true and not yet done buckets as blocked_hitl", () => {
    const task: Task = { ...BASE, status: "in_progress", hitl: true };
    expect(bucketTaskColumn(task)).toBe("blocked_hitl");
  });

  test("joined PR blocked:true buckets as blocked_hitl even when the task itself is not blocked", () => {
    const task: Task = { ...BASE, status: "in_progress" };
    expect(bucketTaskColumn(task, true)).toBe("blocked_hitl");
  });

  test("non-empty blockedBy (unresolved dependency) buckets as blocked_hitl even with status pending", () => {
    const task: Task = {
      ...BASE,
      status: "pending",
      blockedBy: [{ type: "dependency", id: "REL-2.2", status: "pending" }],
    };
    expect(bucketTaskColumn(task)).toBe("blocked_hitl");
  });

  test("non-empty blockedBy (hitl wait) buckets as blocked_hitl even with status in_progress", () => {
    const task: Task = {
      ...BASE,
      status: "in_progress",
      blockedBy: [{ type: "hitl" }],
    };
    expect(bucketTaskColumn(task)).toBe("blocked_hitl");
  });

  test("empty blockedBy does not force blocked_hitl", () => {
    const task: Task = { ...BASE, status: "pending", blockedBy: [] };
    expect(bucketTaskColumn(task)).toBe("queued");
  });

  test("both task-level blocked (status) AND PR-level blocked resolve to the single blocked_hitl bucket", () => {
    const task: Task = { ...BASE, status: "blocked" };
    expect(bucketTaskColumn(task, true)).toBe("blocked_hitl");
  });

  test("both task-level blocked (hitl) AND PR-level blocked resolve to the single blocked_hitl bucket", () => {
    const task: Task = { ...BASE, status: "in_progress", hitl: true };
    expect(bucketTaskColumn(task, true)).toBe("blocked_hitl");
  });

  test.each(["in_progress", "pr_open", "approved"] as const)(
    "status %s with no blockers buckets as in_progress",
    (status) => {
      const task: Task = { ...BASE, status };
      expect(bucketTaskColumn(task)).toBe("in_progress");
    },
  );

  test("pending status with a claimedBy buckets as claimed", () => {
    const task: Task = {
      ...BASE,
      status: "pending",
      claimedBy: "agent-1",
    };
    expect(bucketTaskColumn(task)).toBe("claimed");
  });

  test("pending status with no claimedBy buckets as queued", () => {
    const task: Task = { ...BASE, status: "pending", claimedBy: null };
    expect(bucketTaskColumn(task)).toBe("queued");
  });

  test("pending status with claimedBy undefined buckets as queued", () => {
    const task: Task = { ...BASE, status: "pending" };
    expect(bucketTaskColumn(task)).toBe("queued");
  });

  test("prBlocked false does not force blocked_hitl for an otherwise-in_progress task", () => {
    const task: Task = { ...BASE, status: "in_progress" };
    expect(bucketTaskColumn(task, false)).toBe("in_progress");
  });
});

describe("bucketTaskColumn — initiative and idea kinds (INI-1.2)", () => {
  const BASE: Task = { id: "T-1", title: "t", status: "pending" };

  test("open initiative buckets as planning", () => {
    expect(bucketTaskColumn({ ...BASE, kind: "initiative" })).toBe("planning");
  });

  test("open idea buckets as ideas", () => {
    expect(bucketTaskColumn({ ...BASE, kind: "idea" })).toBe("ideas");
  });

  test("initiative/idea win over blocked/hitl signals while open", () => {
    expect(
      bucketTaskColumn({ ...BASE, kind: "initiative", hitl: true }, true),
    ).toBe("planning");
    expect(bucketTaskColumn({ ...BASE, kind: "idea", status: "blocked" })).toBe(
      "ideas",
    );
  });

  test.each(["initiative", "idea"] as const)(
    "closed %s buckets as done",
    (kind) => {
      expect(bucketTaskColumn({ ...BASE, kind, status: "done" })).toBe("done");
      expect(bucketTaskColumn({ ...BASE, kind, status: "cancelled" })).toBe(
        "done",
      );
    },
  );

  test("dev and prd bucketing is unchanged", () => {
    expect(bucketTaskColumn({ ...BASE, kind: "dev" })).toBe("queued");
    expect(bucketTaskColumn({ ...BASE, kind: "prd" })).toBe("queued");
    expect(
      bucketTaskColumn({ ...BASE, kind: "prd", status: "in_progress" }),
    ).toBe("in_progress");
  });
});

// ─── Consistency with the session rollup ─────────────────────────────────────
// Task state and the session rollup are the two derived views the admin
// renders; they must agree. (Replaces the admin-vs-task-store parity harness,
// which was retired when the admin copies were deleted.)

describe("classifyTaskState agrees with computeSessionRollup", () => {
  const T = "2026-09-01T00:00:00.000Z";
  const mk = (over: Partial<SessionRollupTaskLike>): SessionRollupTaskLike => ({
    id: "a",
    title: "a",
    status: "pending",
    dependencies: [],
    hitl: null,
    pr: null,
    createdAt: T,
    updatedAt: T,
    ...over,
  });
  const clock = FixedClock(new Date(T));
  const withState = (tasks: SessionRollupTaskLike[]) =>
    tasks.map((t) => ({
      id: t.id,
      state: classifyTaskState({
        ...t,
        blockedBy: computeBlockedBy(t, tasks),
      }),
    }));

  test("a session is closed exactly when every task classifies closed", () => {
    const closed = [
      mk({ id: "a", status: "merged" }),
      mk({ status: "done", id: "b" }),
    ];
    expect(computeSessionRollup(closed, new Set(), clock).state).toBe("closed");
    expect(withState(closed).every((t) => t.state === "closed")).toBe(true);
    const open = [...closed, mk({ id: "c" })];
    expect(computeSessionRollup(open, new Set(), clock).state).not.toBe(
      "closed",
    );
    expect(withState(open).some((t) => t.state !== "closed")).toBe(true);
  });

  test("every waiting task of kind blocked or hitl classifies blocked", () => {
    const tasks = [
      mk({ id: "a", status: "blocked" }),
      mk({ id: "b", status: "in_progress", hitl: true }),
      mk({ id: "c", status: "in_progress" }),
    ];
    const rollup = computeSessionRollup(tasks, new Set(), clock);
    const states = Object.fromEntries(
      withState(tasks).map((t) => [t.id, t.state]),
    );
    for (const w of rollup.waitingTasks) {
      expect(states[w.id]).toBe("blocked");
    }
    expect(states.c).toBe("in_progress");
    expect(rollup.waitingTasks.map((w) => w.id).sort()).toEqual(["a", "b"]);
  });

  test("a task blocked only by an unmet dependency is blocked but does not make the session wait", () => {
    const tasks = [mk({ id: "a" }), mk({ id: "b", dependencies: ["a"] })];
    expect(withState(tasks)).toEqual([
      { id: "a", state: "ready" },
      { id: "b", state: "blocked" },
    ]);
    expect(computeSessionRollup(tasks, new Set(), clock).state).toBe("active");
  });
});

// ─── isUnstartedTask (patrol-self-cleanup-3.1) ──────────────────────────────
// The close rule's task half: only work nobody has started may be cancelled
// when a patrol's finding goes away.

describe("isUnstartedTask", () => {
  const PENDING: UnstartedTaskLike = {
    status: "pending",
    claimedBy: null,
    startedAt: null,
    pr: null,
    prUrl: null,
    blockedReason: null,
  };

  test("a pending, unclaimed task with no PR is unstarted", () => {
    expect(isUnstartedTask(PENDING)).toBe(true);
  });

  test("a pending task waiting on a dependency or a human is still unstarted", () => {
    expect(
      isUnstartedTask({
        ...PENDING,
        hitl: true,
        blockedBy: [{ type: "hitl" }],
      }),
    ).toBe(true);
  });

  test.each([...REVIEW_BLOCK_PREFIXES])(
    "a task created blocked for review (%s) is unstarted",
    (prefix) => {
      expect(
        isUnstartedTask({
          ...PENDING,
          status: "blocked",
          blockedReason: `${prefix} pick a provider`,
        }),
      ).toBe(true);
    },
  );

  test("a task blocked for any other reason is started", () => {
    expect(
      isUnstartedTask({
        ...PENDING,
        status: "blocked",
        blockedReason: "gate: dev-task missing tests",
      }),
    ).toBe(false);
    expect(
      isUnstartedTask({ ...PENDING, status: "blocked", blockedReason: null }),
    ).toBe(false);
  });

  test("a review-blocked task a run already started is started", () => {
    expect(
      isUnstartedTask({
        ...PENDING,
        status: "blocked",
        blockedReason: "needs-review: retry after the run failed",
        startedAt: "2026-12-01T00:00:00.000Z",
      }),
    ).toBe(false);
  });

  test("a claimed task is started", () => {
    expect(isUnstartedTask({ ...PENDING, claimedBy: "agent-1" })).toBe(false);
  });

  test("a task with a startedAt stamp is started", () => {
    expect(
      isUnstartedTask({ ...PENDING, startedAt: "2026-12-01T00:00:00.000Z" }),
    ).toBe(false);
  });

  test("a task with a PR is started", () => {
    expect(isUnstartedTask({ ...PENDING, pr: 12 })).toBe(false);
    expect(
      isUnstartedTask({ ...PENDING, prUrl: "https://example.test/pull/12" }),
    ).toBe(false);
    expect(
      isUnstartedTask({
        ...PENDING,
        status: "blocked",
        blockedReason: "needs-review: q",
        pr: 12,
      }),
    ).toBe(false);
  });

  test.each(["in_progress", "pr_open", "approved"] as const)(
    "status %s is started",
    (status) => {
      expect(isUnstartedTask({ ...PENDING, status })).toBe(false);
    },
  );

  test.each(["merged", "done", "deployed", "released", "cancelled"] as const)(
    "closed status %s is never closed again",
    (status) => {
      expect(isUnstartedTask({ ...PENDING, status })).toBe(false);
    },
  );
});

// ─── classifyBlockState (block-reasons 2.2) ──────────────────────────────────

describe("classifyBlockState", () => {
  const dep = { type: "dependency", id: "d", status: "pending" } as const;
  const hitl = { type: "hitl" } as const;
  const explicit = { type: "blocked", reason: null } as const;

  test.each([
    ["status blocked", "blocked", [explicit], "blocked"],
    [
      "status blocked with an unmet dependency",
      "blocked",
      [explicit, dep],
      "blocked",
    ],
    ["unmet dependency", "pending", [dep], "waiting_on_dependency"],
    ["dependency and hitl", "pending", [hitl, dep], "waiting_on_dependency"],
    ["hitl only", "pending", [hitl], "waiting_on_person"],
    ["in flight, unmet dependency", "pr_open", [dep], "waiting_on_dependency"],
    ["ready", "pending", [], null],
    ["in progress", "in_progress", [], null],
    ["closed", "merged", [hitl, dep], null],
  ] as const)("%s", (_name, status, blockedBy, expected) => {
    expect(classifyBlockState({ status, blockedBy: [...blockedBy] })).toBe(
      expected,
    );
  });
});
