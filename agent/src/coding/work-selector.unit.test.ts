/**
 * agent/src/coding/work-selector.unit.test.ts
 *
 * Unit tests for the selectNextWorkItem() pure helper.
 * No I/O — pure logic only.
 */

import { describe, expect, it } from "bun:test";
import {
  rankWorkItems,
  selectNextWorkItem,
  type WorkPrCandidate,
  type WorkTaskCandidate,
} from "./work-selector.ts";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeTask(
  overrides: Partial<WorkTaskCandidate> = {},
): WorkTaskCandidate {
  return {
    id: "task-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    priority: "medium",
    ...overrides,
  };
}

function makePr(overrides: Partial<WorkPrCandidate> = {}): WorkPrCandidate {
  return {
    id: "pr-1",
    age: "2026-01-01T00:00:00.000Z",
    commitSha: "sha-1",
    priority: "medium",
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("selectNextWorkItem", () => {
  it("returns null when both lists are empty", () => {
    expect(selectNextWorkItem([], [])).toBeNull();
  });

  it("returns the oldest task when only tasks are ready", () => {
    const older = makeTask({
      id: "t-older",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const newer = makeTask({
      id: "t-newer",
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    const result = selectNextWorkItem([newer, older], []);
    expect(result).toEqual({ type: "task", task: older });
  });

  it("returns the oldest PR when only PRs are ready", () => {
    const older = makePr({ id: "pr-older", age: "2026-01-01T00:00:00.000Z" });
    const newer = makePr({ id: "pr-newer", age: "2026-01-02T00:00:00.000Z" });
    const result = selectNextWorkItem([], [newer, older]);
    expect(result).toEqual({ type: "pr", pr: older });
  });

  it("picks the oldest item across both entity types — strict FIFO, no phase bias", () => {
    const task = makeTask({ id: "t1", createdAt: "2026-01-02T00:00:00.000Z" });
    const olderPr = makePr({ id: "pr1", age: "2026-01-01T00:00:00.000Z" });
    const result = selectNextWorkItem([task], [olderPr]);
    expect(result).toEqual({ type: "pr", pr: olderPr });
  });

  it("picks the older task over a newer PR", () => {
    const olderTask = makeTask({
      id: "t1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const newerPr = makePr({ id: "pr1", age: "2026-01-02T00:00:00.000Z" });
    const result = selectNextWorkItem([olderTask], [newerPr]);
    expect(result).toEqual({ type: "task", task: olderTask });
  });

  it("selects a PR candidate purely on age, with no local claim re-validation", () => {
    // Regression guard: getReviewCandidates/getPatchCandidates/getMergeCandidates
    // (LPF-2.2) now only ever return unclaimed PRs (server-side ?ready=true
    // filtering), so a WorkPrCandidate no longer carries a claimedBy field at
    // all. The selector must not re-derive or check claim status locally — a
    // PR candidate is selectable purely on age, the same trust level task
    // candidates already get.
    const older = makePr({ id: "pr-older", age: "2026-01-01T00:00:00.000Z" });
    const newer = makePr({ id: "pr-newer", age: "2026-01-02T00:00:00.000Z" });
    const result = selectNextWorkItem([], [newer, older]);
    expect(result).toEqual({ type: "pr", pr: older });
  });

  it("selects strictly by age across a larger mixed fixture set", () => {
    const t1 = makeTask({ id: "t1", createdAt: "2026-03-01T00:00:00.000Z" });
    const t2 = makeTask({ id: "t2", createdAt: "2026-01-15T00:00:00.000Z" });
    const pr1 = makePr({ id: "pr1", age: "2026-02-01T00:00:00.000Z" });
    const pr2 = makePr({ id: "pr2", age: "2026-01-10T00:00:00.000Z" });
    const result = selectNextWorkItem([t1, t2], [pr1, pr2]);
    // pr2 (2026-01-10) is the oldest overall now that claim-filtering is
    // removed — previously this fixture set claimedBy'd pr2 to force t2 to
    // win; that's no longer a thing the selector does.
    expect(result).toEqual({ type: "pr", pr: pr2 });
  });

  it("carries the phase field through unchanged to the winning PR", () => {
    const pr = makePr({
      id: "pr1",
      age: "2026-01-01T00:00:00.000Z",
      phase: "review",
    });
    const result = selectNextWorkItem([], [pr]);
    expect(result).toEqual({
      type: "pr",
      pr: expect.objectContaining({ phase: "review" }),
    });
  });

  it("ranks by age regardless of phase — older review-phase beats newer merge-phase", () => {
    const olderReview = makePr({
      id: "pr-older",
      age: "2026-01-01T00:00:00.000Z",
      phase: "review",
    });
    const newerMerge = makePr({
      id: "pr-newer",
      age: "2026-01-02T00:00:00.000Z",
      phase: "merge",
    });
    const result = selectNextWorkItem([], [newerMerge, olderReview]);
    expect(result).toEqual({ type: "pr", pr: olderReview });
    expect(result?.type === "pr" && result.pr.phase).toBe("review");
  });

  it("ranks merge-phase candidates in strict age FIFO with review/patch", () => {
    const prs = [
      makePr({ id: "o/r#4", age: "2026-01-04T00:00:00.000Z", phase: "merge" }),
      makePr({ id: "o/r#3", age: "2026-01-03T00:00:00.000Z", phase: "merge" }),
      makePr({ id: "o/r#2", age: "2026-01-02T00:00:00.000Z", phase: "patch" }),
      makePr({ id: "o/r#1", age: "2026-01-05T00:00:00.000Z", phase: "review" }),
    ];
    expect(rankWorkItems([], prs).map((i) => [i.id, i.phase])).toEqual([
      ["o/r#2", "patch"],
      ["o/r#3", "merge"],
      ["o/r#4", "merge"],
      ["o/r#1", "review"],
    ]);
    const result = selectNextWorkItem([], [prs[0], prs[1]]);
    expect(result?.type === "pr" && result.pr.phase).toBe("merge");
  });

  it("handles PR without phase set (undefined) in ranking correctly", () => {
    const older = makePr({ id: "pr-older", age: "2026-01-01T00:00:00.000Z" });
    const newer = makePr({
      id: "pr-newer",
      age: "2026-01-02T00:00:00.000Z",
      phase: "patch",
    });
    const result = selectNextWorkItem([], [newer, older]);
    expect(result).toEqual({ type: "pr", pr: older });
    expect(result?.type === "pr" && result.pr.phase).toBeUndefined();
  });

  it("regression: an older dev-task candidate beats a newer PR candidate now that both share one age clock (createdAt) — LPF-3.2 cross-phase fairness fix", () => {
    // Prior to LPF-3.2, check-review.ts/check-patch.ts sourced `age` from
    // readyForReviewAt/readyForPatchAt — a necessarily-recent phase-readiness
    // stamp, not the work item's true origination age. That let a review/
    // patch candidate's freshly-minted readyForXAt timestamp always look
    // "younger" than an old backlog dev-task, starving the dev-task
    // indefinitely even though it was filed first. Post-fix, review/patch
    // candidates source `age` from linkedTask.createdAt ?? pr.createdAt — the
    // same clock dev-task's `task.createdAt` already uses — so true
    // origination age governs selection regardless of which phase most
    // recently touched the item.
    const oldDevTask = makeTask({
      id: "old-backlog-task",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const newerPr = makePr({
      id: "pr-newer",
      age: "2026-01-10T00:00:00.000Z",
      phase: "review",
    });
    const result = selectNextWorkItem([oldDevTask], [newerPr]);
    expect(result).toEqual({ type: "task", task: oldDevTask });
  });
});

describe("rankWorkItems", () => {
  it("carries a task candidate's repo onto its ranked item, and omits the key when the task has none", () => {
    const withRepo = makeTask({ id: "t1", repo: "org/a" });
    const without = makeTask({ id: "t2" });
    const ranked = rankWorkItems([withRepo, without], []);
    const byId = Object.fromEntries(ranked.map((r) => [r.id, r]));
    expect(byId.t1.repo).toBe("org/a");
    expect("repo" in byId.t2).toBe(false);
  });

  it("returns [] when both tasks and prs are empty", () => {
    expect(rankWorkItems([], [])).toEqual([]);
  });

  it("returns the full oldest-first ordering across a mixed task/PR input, matching what repeated selectNextWorkItem calls would produce", () => {
    const t1 = makeTask({ id: "t1", createdAt: "2026-03-01T00:00:00.000Z" });
    const t2 = makeTask({ id: "t2", createdAt: "2026-01-15T00:00:00.000Z" });
    const pr1 = makePr({
      id: "pr1",
      age: "2026-02-01T00:00:00.000Z",
      phase: "review",
    });
    const pr2 = makePr({
      id: "pr2",
      age: "2026-01-10T00:00:00.000Z",
      phase: "patch",
    });

    const ranked = rankWorkItems([t1, t2], [pr1, pr2]);

    expect(ranked.map((r) => r.id)).toEqual(["pr2", "t2", "pr1", "t1"]);

    // Cross-check against repeated selectNextWorkItem() calls with items
    // removed one at a time — the two must agree on ordering.
    let remainingTasks = [t1, t2];
    let remainingPrs = [pr1, pr2];
    const viaRepeatedSelect: string[] = [];
    for (let i = 0; i < 4; i++) {
      const winner = selectNextWorkItem(remainingTasks, remainingPrs);
      if (!winner) break;
      if (winner.type === "task") {
        viaRepeatedSelect.push(winner.task.id);
        remainingTasks = remainingTasks.filter((t) => t.id !== winner.task.id);
      } else {
        viaRepeatedSelect.push(winner.pr.id);
        remainingPrs = remainingPrs.filter((p) => p.id !== winner.pr.id);
      }
    }
    expect(ranked.map((r) => r.id)).toEqual(viaRepeatedSelect);
  });

  it("carries phase/title through correctly for both task and PR items — tasks are synthetically tagged phase: 'dev-task'", () => {
    const task = makeTask({
      id: "t1",
      createdAt: "2026-01-01T00:00:00.000Z",
      title: "Task title",
    });
    const pr = makePr({
      id: "pr1",
      age: "2026-01-02T00:00:00.000Z",
      phase: "merge",
      title: "PR title",
    });

    const ranked = rankWorkItems([task], [pr]);

    expect(ranked).toEqual([
      {
        type: "task",
        id: "t1",
        title: "Task title",
        phase: "dev-task",
        age: "2026-01-01T00:00:00.000Z",
        priority: "medium",
        effectivePriority: "medium",
      },
      {
        type: "pr",
        id: "pr1",
        title: "PR title",
        phase: "merge",
        age: "2026-01-02T00:00:00.000Z",
        priority: "medium",
        effectivePriority: "medium",
      },
    ]);
  });

  it("carries an explicitly-tagged task phase through instead of the dev-task default (PDR-4.1)", () => {
    const planTask = makeTask({
      id: "PDR-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      title: "Plan it",
      phase: "plan",
      repo: "acme/example-repo",
      session: "autonomous-dispatch",
    });

    expect(rankWorkItems([planTask], [])).toEqual([
      {
        type: "task",
        id: "PDR-1",
        title: "Plan it",
        phase: "plan",
        age: "2026-01-01T00:00:00.000Z",
        priority: "medium",
        effectivePriority: "medium",
        repo: "acme/example-repo",
      },
    ]);
  });

  it("still defaults an untagged task candidate to phase 'dev-task' (PDR-4.1 backward compat)", () => {
    const ranked = rankWorkItems([makeTask({ id: "t1" })], []);
    expect(ranked[0]?.phase).toBe("dev-task");
  });

  it("ranks plan and dev-task candidates together by age with no phase bias (PDR-4.1)", () => {
    const planTask = makeTask({
      id: "PDR-1",
      createdAt: "2026-02-01T00:00:00.000Z",
      phase: "plan",
    });
    const devTask = makeTask({
      id: "SWC-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const ranked = rankWorkItems([planTask, devTask], []);
    expect(ranked.map((r) => [r.id, r.phase])).toEqual([
      ["SWC-1", "dev-task"],
      ["PDR-1", "plan"],
    ]);
  });

  it("tie-break on equal age is deterministic: tasks are collected before PRs, and each group preserves input order (stable sort) — documented in rankWorkItems' implementation comment", () => {
    const sameAge = "2026-01-01T00:00:00.000Z";
    const t1 = makeTask({ id: "t1", createdAt: sameAge });
    const t2 = makeTask({ id: "t2", createdAt: sameAge });
    const pr1 = makePr({ id: "pr1", age: sameAge });
    const pr2 = makePr({ id: "pr2", age: sameAge });

    const ranked = rankWorkItems([t1, t2], [pr1, pr2]);

    // All four share the same age. Deterministic tie-break: tasks are
    // appended to the flat candidate list before PRs, and the sort is
    // stable, so ties preserve that build order — tasks-before-PRs, then
    // input order within each group.
    expect(ranked.map((r) => r.id)).toEqual(["t1", "t2", "pr1", "pr2"]);
  });
});

describe("priority ranking", () => {
  const NOW = new Date("2026-02-01T00:00:00.000Z");
  const DAY = 86_400_000;
  const ago = (days: number) =>
    new Date(NOW.getTime() - days * DAY).toISOString();

  it("high beats medium beats low regardless of age, across tasks and PRs", () => {
    const low = makeTask({ id: "low", createdAt: ago(1), priority: "low" });
    const med = makePr({ id: "med", age: ago(3), priority: "medium" });
    const high = makeTask({
      id: "high",
      createdAt: ago(0.5),
      priority: "high",
    });
    const ranked = rankWorkItems([low, high], [med], NOW);
    expect(ranked.map((r) => r.id)).toEqual(["high", "med", "low"]);
    expect(selectNextWorkItem([low, high], [med], NOW)).toEqual({
      type: "task",
      task: high,
    });
  });

  it("orders oldest first within a tier, tasks and PRs sharing one ranking", () => {
    const t = makeTask({ id: "t", createdAt: ago(2), priority: "high" });
    const p = makePr({ id: "p", age: ago(5), priority: "high" });
    expect(rankWorkItems([t], [p], NOW).map((r) => r.id)).toEqual(["p", "t"]);
  });

  it("treats a missing or unknown priority as medium", () => {
    const missing = makeTask({
      id: "missing",
      createdAt: ago(1),
      priority: undefined,
    });
    const unknown = makeTask({
      id: "unknown",
      createdAt: ago(2),
      priority: "weird",
    });
    const low = makeTask({ id: "low", createdAt: ago(3), priority: "low" });
    const ranked = rankWorkItems([low, missing, unknown], [], NOW);
    expect(ranked.map((r) => r.id)).toEqual(["unknown", "missing", "low"]);
    expect(ranked[0]?.priority).toBe("medium");
  });

  it("ages low to medium at exactly 7 days, not before", () => {
    const med = makeTask({ id: "med", createdAt: ago(6), priority: "medium" });
    const justUnder = makeTask({
      id: "under",
      createdAt: ago(6.99),
      priority: "low",
    });
    expect(rankWorkItems([justUnder, med], [], NOW).map((r) => r.id)).toEqual([
      "med",
      "under",
    ]);

    const boundary = makeTask({
      id: "boundary",
      createdAt: ago(7),
      priority: "low",
    });
    // Aged low competes as medium on age: older than the medium task, so first.
    expect(rankWorkItems([med, boundary], [], NOW).map((r) => r.id)).toEqual([
      "boundary",
      "med",
    ]);
  });

  it("never ages high, and an aged low still loses to high", () => {
    const high = makeTask({
      id: "high",
      createdAt: ago(0.1),
      priority: "high",
    });
    const agedLow = makeTask({
      id: "aged",
      createdAt: ago(30),
      priority: "low",
    });
    expect(rankWorkItems([agedLow, high], [], NOW).map((r) => r.id)).toEqual([
      "high",
      "aged",
    ]);
  });

  it("honours SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS", () => {
    const prev = process.env.SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS;
    process.env.SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS = "2";
    try {
      const med = makeTask({
        id: "med",
        createdAt: ago(1),
        priority: "medium",
      });
      const low = makeTask({ id: "low", createdAt: ago(3), priority: "low" });
      expect(rankWorkItems([med, low], [], NOW).map((r) => r.id)).toEqual([
        "low",
        "med",
      ]);
    } finally {
      if (prev === undefined)
        delete process.env.SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS;
      else process.env.SHIPWRIGHT_PRIORITY_LOW_AGING_DAYS = prev;
    }
  });

  it("breaks full ties tasks-before-PRs in input order", () => {
    const at = ago(1);
    const ranked = rankWorkItems(
      [
        makeTask({ id: "t1", createdAt: at }),
        makeTask({ id: "t2", createdAt: at }),
      ],
      [makePr({ id: "p1", age: at })],
      NOW,
    );
    expect(ranked.map((r) => r.id)).toEqual(["t1", "t2", "p1"]);
  });

  it("reports effectivePriority equal to priority for unaged tasks and PRs", () => {
    const ranked = rankWorkItems(
      [
        makeTask({ id: "low", createdAt: ago(1), priority: "low" }),
        makeTask({ id: "high", createdAt: ago(30), priority: "high" }),
      ],
      [makePr({ id: "none", age: ago(30), priority: undefined })],
      NOW,
    );
    expect(ranked.map((r) => [r.id, r.priority, r.effectivePriority])).toEqual([
      ["high", "high", "high"],
      ["none", "medium", "medium"],
      ["low", "low", "low"],
    ]);
  });

  it("reports an aged low item as effectivePriority medium, keeping its declared priority", () => {
    const ranked = rankWorkItems(
      [makeTask({ id: "task", createdAt: ago(7), priority: "low" })],
      [makePr({ id: "pr", age: ago(8), priority: "low" })],
      NOW,
    );
    expect(ranked.map((r) => [r.id, r.priority, r.effectivePriority])).toEqual([
      ["pr", "low", "medium"],
      ["task", "low", "medium"],
    ]);
  });
});
