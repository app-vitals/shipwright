/**
 * task-store/src/session-rollup.unit.test.ts
 *
 * Unit tests for the computeSessionRollup() pure helper.
 * No I/O — pure logic only. Time is injected via FixedClock.
 */

import { describe, expect, it } from "bun:test";
import { FixedClock } from "./clock.ts";
import {
  computeSessionRollup,
  type SessionRollupTaskLike,
} from "./session-rollup.ts";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeTask(
  overrides: Partial<SessionRollupTaskLike> = {},
): SessionRollupTaskLike {
  return {
    id: "task-1",
    title: "Task one",
    status: "pending",
    branch: null,
    dependencies: [],
    pr: null,
    hitl: null,
    blockedReason: null,
    repo: "app-vitals/shipwright",
    assignee: null,
    claimedBy: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

const clock = FixedClock(new Date("2026-09-11T00:00:00.000Z"));

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("computeSessionRollup", () => {
  it("returns state 'waiting' with a hitl waitingTasks entry when hitl=true and dependencies are satisfied", () => {
    const dep = makeTask({ id: "dep-1", status: "done" });
    const task = makeTask({
      id: "t1",
      hitl: true,
      dependencies: ["dep-1"],
      updatedAt: "2026-09-05T00:00:00.000Z",
    });
    const result = computeSessionRollup([task, dep], new Set(), clock);
    expect(result.state).toBe("waiting");
    expect(result.waitingTasks).toEqual([
      { id: "t1", kind: "hitl", title: "Task one" },
    ]);
  });

  it("returns state 'active' (no waitingTasks) when hitl=true but has an unmet dependency", () => {
    const dep = makeTask({ id: "dep-1", status: "pending" });
    const task = makeTask({ id: "t1", hitl: true, dependencies: ["dep-1"] });
    const result = computeSessionRollup([task, dep], new Set(), clock);
    expect(result.state).toBe("active");
    expect(result.waitingTasks).toEqual([]);
  });

  it("returns state 'waiting' with a pr_blocked waitingTasks entry when task.pr is in prBlockedSet", () => {
    const task = makeTask({ id: "t1", pr: 42 });
    const result = computeSessionRollup([task], new Set([42]), clock);
    expect(result.state).toBe("waiting");
    expect(result.waitingTasks).toEqual([
      { id: "t1", kind: "pr_blocked", title: "Task one" },
    ]);
  });

  it("does not report pr_blocked when task.pr is set but not present in prBlockedSet", () => {
    const task = makeTask({ id: "t1", pr: 42, status: "in_progress" });
    const result = computeSessionRollup([task], new Set([99]), clock);
    expect(result.state).toBe("active");
    expect(result.waitingTasks).toEqual([]);
  });

  it("reports archived: true via the optional session param, alongside computed state", () => {
    const task = makeTask({ id: "t1", status: "in_progress" });
    const result = computeSessionRollup([task], new Set(), clock, {
      archivedAt: "2026-09-01T00:00:00.000Z",
    });
    expect(result.archived).toBe(true);
    expect(result.state).toBe("active");
  });

  it("reports archived: false when no session param is passed", () => {
    const task = makeTask({ id: "t1" });
    const result = computeSessionRollup([task], new Set(), clock);
    expect(result.archived).toBe(false);
  });

  it("reports archived: false when session param has a null archivedAt", () => {
    const task = makeTask({ id: "t1" });
    const result = computeSessionRollup([task], new Set(), clock, {
      archivedAt: null,
    });
    expect(result.archived).toBe(false);
  });

  it("returns state 'empty' with zeroed counts and null timestamps for an empty task list", () => {
    const result = computeSessionRollup([], new Set(), clock);
    expect(result.state).toBe("empty");
    expect(result.counts).toEqual({ total: 0, open: 0, closed: 0 });
    expect(result.lastActivityAt).toBeNull();
    expect(result.waitingSince).toBeNull();
    expect(result.agentIds).toEqual([]);
    expect(result.repos).toEqual([]);
    expect(result.waitingTasks).toEqual([]);
    expect(result.archived).toBe(false);
  });

  it("combines an empty task list with archived: true", () => {
    const result = computeSessionRollup([], new Set(), clock, {
      archivedAt: "2026-09-01T00:00:00.000Z",
    });
    expect(result.state).toBe("empty");
    expect(result.archived).toBe(true);
  });

  it("returns state 'closed' when every task has a terminal status", () => {
    const t1 = makeTask({ id: "t1", status: "merged" });
    const t2 = makeTask({ id: "t2", status: "done" });
    const result = computeSessionRollup([t1, t2], new Set(), clock);
    expect(result.state).toBe("closed");
    expect(result.waitingTasks).toEqual([]);
  });

  it("returns state 'waiting' with a blocked waitingTasks entry when status='blocked'", () => {
    const task = makeTask({
      id: "t1",
      status: "blocked",
      blockedReason: "waiting on infra",
    });
    const result = computeSessionRollup([task], new Set(), clock);
    expect(result.state).toBe("waiting");
    expect(result.waitingTasks).toEqual([
      { id: "t1", kind: "blocked", title: "Task one" },
    ]);
  });

  it("carries each waiting task's title for hitl, blocked and pr_blocked kinds", () => {
    const tasks = [
      makeTask({ id: "h", title: "Rotate key", hitl: true }),
      makeTask({ id: "b", title: "Parked", status: "blocked" }),
      makeTask({ id: "p", title: "PR stuck", pr: 7 }),
    ];
    const result = computeSessionRollup(tasks, new Set([7]), clock);
    expect(result.waitingTasks).toEqual([
      { id: "h", kind: "hitl", title: "Rotate key" },
      { id: "b", kind: "blocked", title: "Parked" },
      { id: "p", kind: "pr_blocked", title: "PR stuck" },
    ]);
  });

  it("returns state 'active' for a mix of open non-waiting tasks", () => {
    const t1 = makeTask({ id: "t1", status: "in_progress" });
    const t2 = makeTask({ id: "t2", status: "pr_open" });
    const result = computeSessionRollup([t1, t2], new Set(), clock);
    expect(result.state).toBe("active");
    expect(result.waitingTasks).toEqual([]);
  });

  describe("counts", () => {
    it("computes total/open/closed counts across the task list", () => {
      const t1 = makeTask({ id: "t1", status: "in_progress" });
      const t2 = makeTask({ id: "t2", status: "merged" });
      const t3 = makeTask({ id: "t3", status: "done" });
      const result = computeSessionRollup([t1, t2, t3], new Set(), clock);
      expect(result.counts).toEqual({ total: 3, open: 1, closed: 2 });
    });
  });

  describe("agentIds and repos", () => {
    it("collects distinct non-null agent identifiers, preferring claimedBy over assignee", () => {
      const t1 = makeTask({
        id: "t1",
        claimedBy: "agent-a",
        assignee: "agent-x",
      });
      const t2 = makeTask({ id: "t2", claimedBy: null, assignee: "agent-b" });
      const t3 = makeTask({ id: "t3", claimedBy: "agent-a", assignee: null });
      const t4 = makeTask({ id: "t4", claimedBy: null, assignee: null });
      const result = computeSessionRollup([t1, t2, t3, t4], new Set(), clock);
      expect(result.agentIds.slice().sort()).toEqual(["agent-a", "agent-b"]);
    });

    it("collects distinct non-null repos", () => {
      const t1 = makeTask({ id: "t1", repo: "org/repo-a" });
      const t2 = makeTask({ id: "t2", repo: "org/repo-b" });
      const t3 = makeTask({ id: "t3", repo: "org/repo-a" });
      const t4 = makeTask({ id: "t4", repo: null });
      const result = computeSessionRollup([t1, t2, t3, t4], new Set(), clock);
      expect(result.repos.slice().sort()).toEqual(["org/repo-a", "org/repo-b"]);
    });
  });

  describe("lastActivityAt", () => {
    it("is the max updatedAt across all tasks regardless of state", () => {
      const t1 = makeTask({
        id: "t1",
        status: "merged",
        updatedAt: "2026-09-01T00:00:00.000Z",
      });
      const t2 = makeTask({
        id: "t2",
        status: "done",
        updatedAt: "2026-09-05T00:00:00.000Z",
      });
      const result = computeSessionRollup([t1, t2], new Set(), clock);
      expect(result.lastActivityAt).toBe("2026-09-05T00:00:00.000Z");
    });
  });

  describe("waitingSince", () => {
    it("is the earliest updatedAt among currently-waiting tasks", () => {
      const t1 = makeTask({
        id: "t1",
        status: "blocked",
        updatedAt: "2026-09-05T00:00:00.000Z",
      });
      const t2 = makeTask({
        id: "t2",
        status: "blocked",
        updatedAt: "2026-09-02T00:00:00.000Z",
      });
      const t3 = makeTask({
        id: "t3",
        status: "in_progress",
        updatedAt: "2026-09-09T00:00:00.000Z",
      });
      const result = computeSessionRollup([t1, t2, t3], new Set(), clock);
      expect(result.state).toBe("waiting");
      expect(result.waitingSince).toBe("2026-09-02T00:00:00.000Z");
    });

    it("is null when state is not 'waiting'", () => {
      const t1 = makeTask({ id: "t1", status: "in_progress" });
      const result = computeSessionRollup([t1], new Set(), clock);
      expect(result.waitingSince).toBeNull();
    });
  });

  describe("waiting kind precedence", () => {
    it("reports 'blocked' rather than 'hitl' when a task is both status='blocked' and hitl=true with satisfied deps", () => {
      const task = makeTask({
        id: "t1",
        status: "blocked",
        hitl: true,
        blockedReason: "manual gate",
      });
      const result = computeSessionRollup([task], new Set(), clock);
      expect(result.waitingTasks).toEqual([
        { id: "t1", kind: "blocked", title: "Task one" },
      ]);
    });

    it("reports 'blocked' rather than 'pr_blocked' when both apply", () => {
      const task = makeTask({ id: "t1", status: "blocked", pr: 7 });
      const result = computeSessionRollup([task], new Set([7]), clock);
      expect(result.waitingTasks).toEqual([
        { id: "t1", kind: "blocked", title: "Task one" },
      ]);
    });

    it("reports 'pr_blocked' rather than 'hitl' when both apply and dependencies are satisfied", () => {
      const task = makeTask({ id: "t1", hitl: true, pr: 7 });
      const result = computeSessionRollup([task], new Set([7]), clock);
      expect(result.waitingTasks).toEqual([
        { id: "t1", kind: "pr_blocked", title: "Task one" },
      ]);
    });
  });

  describe("dependency-only waits", () => {
    it("does not count a task whose only blocked-by reason is an unsatisfied dependency", () => {
      const dep = makeTask({ id: "dep-1", status: "pending" });
      const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
      const result = computeSessionRollup([task, dep], new Set(), clock);
      expect(result.waitingTasks.map((w) => w.id)).not.toContain("t1");
      expect(result.state).toBe("active");
    });
  });
  describe("externalTasks (cross-session dependency resolution)", () => {
    const hitlTask = (deps: string[]) =>
      makeTask({ id: "t1", hitl: true, dependencies: deps });

    it("treats a closed external dependency as satisfied, so a hitl task is waiting", () => {
      const ext = makeTask({ id: "ext-1", status: "done" });
      const result = computeSessionRollup(
        [hitlTask(["ext-1"])],
        new Set(),
        clock,
        undefined,
        [ext],
      );
      expect(result.state).toBe("waiting");
      expect(result.waitingTasks).toEqual([
        { id: "t1", kind: "hitl", title: "Task one" },
      ]);
    });

    it("treats an open external dependency as unmet, so the hitl task is not waiting", () => {
      const ext = makeTask({ id: "ext-1", status: "pending" });
      const result = computeSessionRollup(
        [hitlTask(["ext-1"])],
        new Set(),
        clock,
        undefined,
        [ext],
      );
      expect(result.state).toBe("active");
      expect(result.waitingTasks).toEqual([]);
    });

    it("is unchanged when externalTasks is absent (dep resolves as unknown)", () => {
      const result = computeSessionRollup(
        [hitlTask(["ext-1"])],
        new Set(),
        clock,
      );
      expect(result.state).toBe("active");
      expect(result.waitingTasks).toEqual([]);
    });

    it("keeps an id missing from externalTasks unmet", () => {
      const ext = makeTask({ id: "other", status: "done" });
      const result = computeSessionRollup(
        [hitlTask(["ext-1"])],
        new Set(),
        clock,
        undefined,
        [ext],
      );
      expect(result.waitingTasks).toEqual([]);
    });

    it("never counts external tasks in counts, agents, repos or lastActivityAt", () => {
      const ext = makeTask({
        id: "ext-1",
        status: "done",
        repo: "other/repo",
        claimedBy: "ext-agent",
        updatedAt: "2026-10-01T00:00:00.000Z",
      });
      const result = computeSessionRollup(
        [hitlTask(["ext-1"])],
        new Set(),
        clock,
        undefined,
        [ext],
      );
      expect(result.counts).toEqual({ total: 1, open: 1, closed: 0 });
      expect(result.agentIds).toEqual([]);
      expect(result.repos).toEqual(["app-vitals/shipwright"]);
      expect(result.lastActivityAt).toBe("2026-09-01T00:00:00.000Z");
    });
  });

  describe("totalHours / distinctLayers", () => {
    it("sums hours treating null/undefined as 0 and counts distinct non-empty layers", () => {
      const result = computeSessionRollup(
        [
          makeTask({ id: "a", hours: 1.5, layer: "api" }),
          makeTask({ id: "b", hours: null, layer: "api" }),
          makeTask({ id: "c", layer: "" }),
          makeTask({ id: "d", hours: 2, layer: null }),
          makeTask({ id: "e", hours: 0.5, layer: "ui", status: "done" }),
        ],
        new Set(),
        clock,
      );
      expect(result.totalHours).toBe(4);
      expect(result.distinctLayers).toBe(2);
    });

    it("is 0 / 0 for an empty session and for tasks without hours or layers", () => {
      const empty = computeSessionRollup([], new Set(), clock);
      expect(empty.totalHours).toBe(0);
      expect(empty.distinctLayers).toBe(0);
      const bare = computeSessionRollup([makeTask()], new Set(), clock);
      expect(bare.totalHours).toBe(0);
      expect(bare.distinctLayers).toBe(0);
    });

    it("ignores external dependency tasks", () => {
      const ext = makeTask({ id: "ext", hours: 9, layer: "infra" });
      const result = computeSessionRollup(
        [makeTask({ hours: 1, layer: "api" })],
        new Set(),
        clock,
        undefined,
        [ext],
      );
      expect(result.totalHours).toBe(1);
      expect(result.distinctLayers).toBe(1);
    });
  });
});
