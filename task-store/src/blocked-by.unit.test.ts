/**
 * task-store/src/blocked-by.unit.test.ts
 *
 * Unit tests for the computeBlockedBy() pure helper.
 * No I/O — pure logic only.
 */

import { describe, expect, it } from "bun:test";
import { computeBlockedBy } from "./blocked-by.ts";
import type { ReadyTaskLike } from "./ready.ts";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeTask(overrides: Partial<ReadyTaskLike> = {}): ReadyTaskLike {
  return {
    id: "task-1",
    status: "pending",
    branch: null,
    dependencies: [],
    pr: null,
    hitl: null,
    blockedReason: null,
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("computeBlockedBy", () => {
  it("returns empty array when task has no HITL and no dependencies", () => {
    const task = makeTask({ id: "t1" });
    const result = computeBlockedBy(task, [task]);
    expect(result).toEqual([]);
  });

  it("returns empty array when HITL is false and no dependencies", () => {
    const task = makeTask({ id: "t1", hitl: false });
    const result = computeBlockedBy(task, [task]);
    expect(result).toEqual([]);
  });

  it("includes plain { type: 'hitl' } block when hitl=true", () => {
    const task = makeTask({ id: "t1", hitl: true });
    const result = computeBlockedBy(task, [task]);
    expect(result).toEqual([{ type: "hitl" }]);
  });

  it("includes { type: 'blocked', reason } when status=blocked with a reason", () => {
    const task = makeTask({
      id: "t1",
      status: "blocked",
      blockedReason: "waiting on infra",
    });
    const result = computeBlockedBy(task, [task]);
    expect(result).toEqual([{ type: "blocked", reason: "waiting on infra" }]);
  });

  it("includes { type: 'blocked', reason: null } when status=blocked with no reason", () => {
    const task = makeTask({
      id: "t1",
      status: "blocked",
      blockedReason: null,
    });
    const result = computeBlockedBy(task, [task]);
    expect(result).toEqual([{ type: "blocked", reason: null }]);
  });

  it("does not include a blocked entry when status is not 'blocked'", () => {
    const task = makeTask({ id: "t1", status: "pending" });
    const result = computeBlockedBy(task, [task]);
    expect(result).toEqual([]);
  });

  it("includes both hitl and blocked entries (hitl first) when status=blocked and hitl=true", () => {
    const task = makeTask({
      id: "t1",
      status: "blocked",
      hitl: true,
      blockedReason: "manual gate",
    });
    const result = computeBlockedBy(task, [task]);
    expect(result).toEqual([
      { type: "hitl" },
      { type: "blocked", reason: "manual gate" },
    ]);
  });

  it("includes blocked and dependency entries when status=blocked with an unsatisfied dep", () => {
    const dep = makeTask({ id: "dep-1", status: "pending" });
    const task = makeTask({
      id: "t1",
      status: "blocked",
      blockedReason: "stuck",
      dependencies: ["dep-1"],
    });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([
      { type: "blocked", reason: "stuck" },
      { type: "dependency", id: "dep-1", status: "pending" },
    ]);
  });

  it("includes dep block for dependency in non-terminal status (pending)", () => {
    const dep = makeTask({ id: "dep-1", status: "pending" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([
      { type: "dependency", id: "dep-1", status: "pending" },
    ]);
  });

  it("includes dep block for dependency in non-terminal status (in_progress)", () => {
    const dep = makeTask({ id: "dep-1", status: "in_progress" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([
      { type: "dependency", id: "dep-1", status: "in_progress" },
    ]);
  });

  it("returns empty array when dependency is in terminal status (merged)", () => {
    const dep = makeTask({ id: "dep-1", status: "merged" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([]);
  });

  it("returns empty array when dependency is in terminal status (done)", () => {
    const dep = makeTask({ id: "dep-1", status: "done" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([]);
  });

  it("returns empty array when dependency is in terminal status (deployed)", () => {
    const dep = makeTask({ id: "dep-1", status: "deployed" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([]);
  });

  it("returns empty array when dependency is in terminal status (released, MPD-1.1)", () => {
    const dep = makeTask({ id: "dep-1", status: "released" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([]);
  });

  it("returns empty array when dependency is in terminal status (cancelled)", () => {
    const dep = makeTask({ id: "dep-1", status: "cancelled" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([]);
  });

  it("returns empty array when same-branch dep has pr_open status (bundled)", () => {
    const dep = makeTask({
      id: "dep-1",
      status: "pr_open",
      branch: "feat/shared",
    });
    const task = makeTask({
      id: "t1",
      dependencies: ["dep-1"],
      branch: "feat/shared",
    });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([]);
  });

  it("returns empty array when same-branch dep has approved status (bundled)", () => {
    const dep = makeTask({
      id: "dep-1",
      status: "approved",
      branch: "feat/shared",
    });
    const task = makeTask({
      id: "t1",
      dependencies: ["dep-1"],
      branch: "feat/shared",
    });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([]);
  });

  it("includes dep block when cross-branch dep has pr_open status (not satisfied)", () => {
    const dep = makeTask({
      id: "dep-1",
      status: "pr_open",
      branch: "feat/other",
      pr: 42,
    });
    const task = makeTask({
      id: "t1",
      dependencies: ["dep-1"],
      branch: "feat/main",
    });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([
      { type: "dependency", id: "dep-1", status: "pr_open" },
    ]);
  });

  it("includes dep block for dep with approved status on different branch", () => {
    const dep = makeTask({
      id: "dep-1",
      status: "approved",
      branch: "feat/other",
    });
    const task = makeTask({
      id: "t1",
      dependencies: ["dep-1"],
      branch: "feat/main",
    });
    const result = computeBlockedBy(task, [task, dep]);
    expect(result).toEqual([
      { type: "dependency", id: "dep-1", status: "approved" },
    ]);
  });

  it("includes dep block when dep is missing from allTasks", () => {
    const task = makeTask({ id: "t1", dependencies: ["missing-dep"] });
    const result = computeBlockedBy(task, [task]);
    expect(result).toEqual([
      { type: "dependency", id: "missing-dep", status: "unknown" },
    ]);
  });

  it("accumulates multiple blocks: hitl + multiple unsatisfied deps", () => {
    const dep1 = makeTask({ id: "dep-1", status: "in_progress" });
    const dep2 = makeTask({ id: "dep-2", status: "pending" });
    const task = makeTask({
      id: "t1",
      hitl: true,
      dependencies: ["dep-1", "dep-2"],
    });
    const result = computeBlockedBy(task, [task, dep1, dep2]);
    expect(result).toEqual([
      { type: "hitl" },
      { type: "dependency", id: "dep-1", status: "in_progress" },
      { type: "dependency", id: "dep-2", status: "pending" },
    ]);
  });

  it("handles mixed deps: one satisfied, one not", () => {
    const satisfied = makeTask({ id: "dep-done", status: "done" });
    const blocking = makeTask({ id: "dep-pending", status: "pending" });
    const task = makeTask({
      id: "t1",
      dependencies: ["dep-done", "dep-pending"],
    });
    const result = computeBlockedBy(task, [task, satisfied, blocking]);
    expect(result).toEqual([
      { type: "dependency", id: "dep-pending", status: "pending" },
    ]);
  });
});

// ─── Per-edge @released / @deployed gates ────────────────────────────────────

describe("computeBlockedBy flagged dependency edges", () => {
  const dep = (status: string, extra: Partial<ReadyTaskLike> = {}) =>
    makeTask({ id: "B", status, ...extra });
  const blockedFor = (
    entry: string,
    depStatus: string,
    stamps: Partial<ReadyTaskLike> = {},
  ) =>
    computeBlockedBy(makeTask({ id: "A", dependencies: [entry] }), [
      dep(depStatus, stamps),
    ]);
  const T = "2026-01-01T00:00:00.000Z";

  it("B@released blocks without releasedAt and reports the bare id", () => {
    for (const s of ["pending", "pr_open", "merged"]) {
      expect(blockedFor("B@released", s)).toEqual([
        { type: "dependency", id: "B", status: s },
      ]);
    }
    expect(blockedFor("B@released", "merged", { deployedAt: T })).toEqual([
      { type: "dependency", id: "B", status: "merged" },
    ]);
  });

  it("B@released clears on releasedAt at any closed status, and at done/cancelled", () => {
    for (const s of ["merged", "released", "deployed"]) {
      expect(blockedFor("B@released", s, { releasedAt: T })).toEqual([]);
    }
    for (const s of ["done", "cancelled"]) {
      expect(blockedFor("B@released", s)).toEqual([]);
    }
  });

  it("B@deployed gates on deployedAt: a released task with no deployedAt blocks", () => {
    for (const s of ["pr_open", "merged", "released"]) {
      expect(blockedFor("B@deployed", s, { releasedAt: T })).toEqual([
        { type: "dependency", id: "B", status: s },
      ]);
    }
    expect(
      blockedFor("B@deployed", "deployed", { releasedAt: T, deployedAt: T }),
    ).toEqual([]);
    for (const s of ["done", "cancelled"]) {
      expect(blockedFor("B@deployed", s)).toEqual([]);
    }
  });

  it("flagged edge ignores same-branch bundling", () => {
    const a = makeTask({
      id: "A",
      branch: "feat/x",
      dependencies: ["B@released"],
    });
    const b = dep("pr_open", { branch: "feat/x" });
    expect(computeBlockedBy(a, [b])).toEqual([
      { type: "dependency", id: "B", status: "pr_open" },
    ]);
  });

  it("unflagged edge behaves as before (merged satisfies, same-branch pr_open bundles)", () => {
    expect(blockedFor("B", "merged")).toEqual([]);
    const a = makeTask({ id: "A", branch: "feat/x", dependencies: ["B"] });
    expect(computeBlockedBy(a, [dep("pr_open", { branch: "feat/x" })])).toEqual(
      [],
    );
  });

  it("unknown flagged id reports bare id with status unknown", () => {
    const a = makeTask({ id: "A", dependencies: ["GHOST@deployed"] });
    expect(computeBlockedBy(a, [])).toEqual([
      { type: "dependency", id: "GHOST", status: "unknown" },
    ]);
  });
});

describe("computeBlockedBy with an unbundled branch config", () => {
  const unbundled = (repo?: string | null, branch?: string | null) =>
    repo === "org/mine" && branch === "rel";

  for (const status of ["pr_open", "approved"]) {
    it(`reports a same-branch ${status} dependency as blocking on an unbundled branch`, () => {
      const dep = makeTask({
        id: "dep-1",
        status,
        repo: "org/mine",
        branch: "rel",
      });
      const task = makeTask({
        id: "t1",
        repo: "org/mine",
        branch: "rel",
        dependencies: ["dep-1"],
      });
      expect(computeBlockedBy(task, [task, dep], unbundled)).toEqual([
        { type: "dependency", id: "dep-1", status },
      ]);
    });
  }

  it("treats a merged same-branch dependency as satisfied on an unbundled branch", () => {
    const dep = makeTask({
      id: "dep-1",
      status: "merged",
      repo: "org/mine",
      branch: "rel",
    });
    const task = makeTask({
      id: "t1",
      repo: "org/mine",
      branch: "rel",
      dependencies: ["dep-1"],
    });
    expect(computeBlockedBy(task, [task, dep], unbundled)).toEqual([]);
  });

  it("still bundles on a branch that is not listed", () => {
    const dep = makeTask({
      id: "dep-1",
      status: "pr_open",
      repo: "org/mine",
      branch: "feat/other",
    });
    const task = makeTask({
      id: "t1",
      repo: "org/mine",
      branch: "feat/other",
      dependencies: ["dep-1"],
    });
    expect(computeBlockedBy(task, [task, dep], unbundled)).toEqual([]);
  });
});
