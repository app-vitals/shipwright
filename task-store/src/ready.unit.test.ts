/**
 * task-store/src/ready.unit.test.ts
 *
 * Direct unit tests for the resolveReadyTasks() dependency-satisfaction logic.
 * No I/O — pure logic only. isPrMerged is injected as a plain async function
 * (dependency injection, not a global/module mock).
 */

import { afterEach, describe, expect, it } from "bun:test";
import { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl.ts";
import { type ReadyTaskLike, resolveReadyTasks } from "./ready.ts";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeTask(overrides: Partial<ReadyTaskLike> = {}): ReadyTaskLike {
  return {
    id: "task-1",
    status: "pending",
    branch: null,
    dependencies: [],
    pr: null,
    hitl: null,
    kind: "dev",
    claimedAt: null,
    heartbeatAt: null,
    ...overrides,
  };
}

const FIXED_NOW = new Date("2026-08-05T00:00:00.000Z");
const fixedNow = () => FIXED_NOW;

/** isPrMerged stub that always throws — use when the test asserts it must
 * never be called (e.g. dep.pr is null so the check should short-circuit). */
const isPrMergedShouldNotBeCalled = async (): Promise<boolean> => {
  throw new Error("isPrMerged should not have been called");
};

const isPrMergedAlwaysFalse = async (): Promise<boolean> => false;

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("resolveReadyTasks", () => {
  it("excludes a task whose status is not pending", async () => {
    const task = makeTask({ id: "t1", status: "in_progress" });
    const result = await resolveReadyTasks([task], isPrMergedShouldNotBeCalled);
    expect(result).toEqual([]);
  });

  it("excludes a task with hitl === true even if otherwise ready", async () => {
    const task = makeTask({ id: "t1", hitl: true });
    const result = await resolveReadyTasks([task], isPrMergedShouldNotBeCalled);
    expect(result).toEqual([]);
  });

  it("excludes a skip-blocked task (status blocked, hitl false) even if otherwise ready", async () => {
    const task = makeTask({
      id: "t1",
      status: "blocked",
      hitl: false,
      blockedReason: "3 consecutive skips: reason-a",
    });
    const result = await resolveReadyTasks([task], isPrMergedShouldNotBeCalled);
    expect(result).toEqual([]);
  });

  it("excludes a task with kind === 'prd' even if otherwise ready (TKD-1.1)", async () => {
    const task = makeTask({ id: "t1", kind: "prd" });
    const result = await resolveReadyTasks([task], isPrMergedShouldNotBeCalled);
    expect(result).toEqual([]);
  });

  it.each(["initiative", "idea"])(
    "excludes a task with kind === '%s' even if otherwise ready (INI-1.1)",
    async (kind) => {
      const task = makeTask({ id: "t1", kind });
      const result = await resolveReadyTasks(
        [task],
        isPrMergedShouldNotBeCalled,
      );
      expect(result).toEqual([]);
    },
  );

  it("includes a task with kind === 'dev' (the default for every pre-TKD-1.1 row)", async () => {
    const task = makeTask({ id: "t1", kind: "dev" });
    const result = await resolveReadyTasks([task], isPrMergedShouldNotBeCalled);
    expect(result).toEqual([task]);
  });

  it("includes a dev task with kind unset (defaults to dev)", async () => {
    const task = makeTask({ id: "t1", kind: undefined });
    const result = await resolveReadyTasks([task], isPrMergedShouldNotBeCalled);
    expect(result).toEqual([task]);
  });

  it("includes a pending task with no dependencies", async () => {
    const task = makeTask({ id: "t1" });
    const result = await resolveReadyTasks([task], isPrMergedShouldNotBeCalled);
    expect(result).toEqual([task]);
  });

  it("excludes a task when a dependency ID does not resolve to a known task", async () => {
    const task = makeTask({ id: "t1", dependencies: ["missing-dep"] });
    const result = await resolveReadyTasks([task], isPrMergedShouldNotBeCalled);
    expect(result).toEqual([]);
  });

  it("includes a task when dependency status is merged (terminal)", async () => {
    const dep = makeTask({ id: "dep-1", status: "merged" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
    );
    expect(result).toEqual([task]);
  });

  it("includes a task when dependency status is done (terminal)", async () => {
    const dep = makeTask({ id: "dep-1", status: "done" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
    );
    expect(result).toEqual([task]);
  });

  it("includes a task when dependency status is deployed (terminal)", async () => {
    const dep = makeTask({ id: "dep-1", status: "deployed" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
    );
    expect(result).toEqual([task]);
  });

  it("includes a task when dependency status is released (terminal, MPD-1.1)", async () => {
    const dep = makeTask({ id: "dep-1", status: "released" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
    );
    expect(result).toEqual([task]);
  });

  it("includes a task when dependency status is cancelled (terminal)", async () => {
    const dep = makeTask({ id: "dep-1", status: "cancelled" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
    );
    expect(result).toEqual([task]);
  });

  it("includes a task when same-branch dependency has pr_open status (bundled)", async () => {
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
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
    );
    expect(result).toEqual([task]);
  });

  it("includes a task when same-branch dependency has approved status (bundled)", async () => {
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
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
    );
    expect(result).toEqual([task]);
  });

  it("excludes a task when same-branch dependency has a non-satisfying status (pending)", async () => {
    // dep-1 is itself "pending" with no deps of its own, so it resolves as
    // ready independently — assert on t1's exclusion specifically, not on
    // the full result set being empty.
    const dep = makeTask({
      id: "dep-1",
      status: "pending",
      branch: "feat/shared",
    });
    const task = makeTask({
      id: "t1",
      dependencies: ["dep-1"],
      branch: "feat/shared",
    });
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
    );
    expect(result.map((t) => t.id)).not.toContain("t1");
  });

  it("includes a task when cross-branch pr_open dependency's PR is merged", async () => {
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
    const isPrMerged = async (prNumber: number) => {
      expect(prNumber).toBe(42);
      return true;
    };
    const result = await resolveReadyTasks([task, dep], isPrMerged);
    expect(result).toEqual([task]);
  });

  it("excludes a task when cross-branch pr_open dependency's PR is not merged", async () => {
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
    const result = await resolveReadyTasks([task, dep], isPrMergedAlwaysFalse);
    expect(result).toEqual([]);
  });

  it("excludes a task when pr_open dependency has no pr set, without calling isPrMerged", async () => {
    const dep = makeTask({
      id: "dep-1",
      status: "pr_open",
      branch: "feat/other",
      pr: null,
    });
    const task = makeTask({
      id: "t1",
      dependencies: ["dep-1"],
      branch: "feat/main",
    });
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
    );
    expect(result).toEqual([]);
  });

  it("excludes a task when dependency has an arbitrary non-satisfying status", async () => {
    const dep = makeTask({ id: "dep-1", status: "blocked" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1"] });
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
    );
    expect(result).toEqual([]);
  });

  it("returns only the ready tasks from a mixed input array, preserving original order", async () => {
    const readyTask1 = makeTask({ id: "ready-1" });
    const notPending = makeTask({ id: "not-pending", status: "in_progress" });
    const hitlBlocked = makeTask({ id: "hitl-blocked", hitl: true });
    const readyTask2 = makeTask({ id: "ready-2" });
    const unsatisfiedDep = makeTask({
      id: "unsatisfied",
      dependencies: ["missing"],
    });

    const tasks = [
      readyTask1,
      notPending,
      hitlBlocked,
      readyTask2,
      unsatisfiedDep,
    ];
    const result = await resolveReadyTasks(tasks, isPrMergedShouldNotBeCalled);

    expect(result).toEqual([readyTask1, readyTask2]);
  });

  it("excludes a task when it has multiple dependencies and only one is unsatisfied", async () => {
    // dep-pending is itself "pending" with no deps of its own, so it resolves
    // as ready independently — assert on t1's exclusion specifically, not on
    // the full result set being empty.
    const satisfiedDep = makeTask({ id: "dep-done", status: "done" });
    const unsatisfiedDep = makeTask({ id: "dep-pending", status: "pending" });
    const task = makeTask({
      id: "t1",
      dependencies: ["dep-done", "dep-pending"],
    });
    const result = await resolveReadyTasks(
      [task, satisfiedDep, unsatisfiedDep],
      isPrMergedShouldNotBeCalled,
    );
    expect(result.map((t) => t.id)).not.toContain("t1");
  });

  it("includes a task when it has multiple dependencies and all are satisfied", async () => {
    const dep1 = makeTask({ id: "dep-1", status: "done" });
    const dep2 = makeTask({ id: "dep-2", status: "merged" });
    const task = makeTask({ id: "t1", dependencies: ["dep-1", "dep-2"] });
    const result = await resolveReadyTasks(
      [task, dep1, dep2],
      isPrMergedShouldNotBeCalled,
    );
    expect(result).toEqual([task]);
  });

  describe("same-branch exclusivity", () => {
    it("does not exclude a pending task for a fresh in_progress sibling on the same branch in a different repo", async () => {
      const sibling = makeTask({
        id: "sibling",
        status: "in_progress",
        repo: "org/other",
        branch: "feat/shared",
        heartbeatAt: new Date(FIXED_NOW.getTime() - 1_000).toISOString(),
      });
      const task = makeTask({
        id: "t1",
        repo: "org/mine",
        branch: "feat/shared",
      });
      const result = await resolveReadyTasks(
        [task, sibling],
        isPrMergedShouldNotBeCalled,
        fixedNow,
      );
      expect(result.map((t) => t.id)).toEqual(["t1"]);
    });

    it("still excludes a pending task for a fresh in_progress sibling on the same branch in the same repo", async () => {
      const sibling = makeTask({
        id: "sibling",
        status: "in_progress",
        repo: "org/mine",
        branch: "feat/shared",
        heartbeatAt: new Date(FIXED_NOW.getTime() - 1_000).toISOString(),
      });
      const task = makeTask({
        id: "t1",
        repo: "org/mine",
        branch: "feat/shared",
      });
      const result = await resolveReadyTasks(
        [task, sibling],
        isPrMergedShouldNotBeCalled,
        fixedNow,
      );
      expect(result).toEqual([]);
    });

    it("excludes a pending task when a fresh in_progress sibling shares its branch (heartbeatAt)", async () => {
      const sibling = makeTask({
        id: "sibling",
        status: "in_progress",
        branch: "feat/shared",
        heartbeatAt: new Date(FIXED_NOW.getTime() - 1_000).toISOString(),
      });
      const task = makeTask({ id: "t1", branch: "feat/shared" });
      const result = await resolveReadyTasks(
        [task, sibling],
        isPrMergedShouldNotBeCalled,
        fixedNow,
      );
      expect(result).toEqual([]);
    });

    it("excludes a pending task when a fresh in_progress sibling shares its branch (claimedAt, no heartbeatAt)", async () => {
      const sibling = makeTask({
        id: "sibling",
        status: "in_progress",
        branch: "feat/shared",
        claimedAt: new Date(FIXED_NOW.getTime() - 1_000).toISOString(),
        heartbeatAt: null,
      });
      const task = makeTask({ id: "t1", branch: "feat/shared" });
      const result = await resolveReadyTasks(
        [task, sibling],
        isPrMergedShouldNotBeCalled,
        fixedNow,
      );
      expect(result).toEqual([]);
    });

    it("does not exclude a pending task when the in_progress sibling's claim is stale (older than DEFAULT_CLAIM_TTL_MS)", async () => {
      const sibling = makeTask({
        id: "sibling",
        status: "in_progress",
        branch: "feat/shared",
        heartbeatAt: new Date(
          FIXED_NOW.getTime() - DEFAULT_CLAIM_TTL_MS - 1_000,
        ).toISOString(),
      });
      const task = makeTask({ id: "t1", branch: "feat/shared" });
      const result = await resolveReadyTasks(
        [task, sibling],
        isPrMergedShouldNotBeCalled,
        fixedNow,
      );
      expect(result).toEqual([task]);
    });

    it("does not exclude a pending task when the in_progress sibling is on a different branch", async () => {
      const sibling = makeTask({
        id: "sibling",
        status: "in_progress",
        branch: "feat/other",
        heartbeatAt: new Date(FIXED_NOW.getTime() - 1_000).toISOString(),
      });
      const task = makeTask({ id: "t1", branch: "feat/shared" });
      const result = await resolveReadyTasks(
        [task, sibling],
        isPrMergedShouldNotBeCalled,
        fixedNow,
      );
      expect(result).toEqual([task]);
    });

    it("does not exclude a pending task with no branch set", async () => {
      const sibling = makeTask({
        id: "sibling",
        status: "in_progress",
        branch: null,
        heartbeatAt: new Date(FIXED_NOW.getTime() - 1_000).toISOString(),
      });
      const task = makeTask({ id: "t1", branch: null });
      const result = await resolveReadyTasks(
        [task, sibling],
        isPrMergedShouldNotBeCalled,
        fixedNow,
      );
      expect(result).toEqual([task]);
    });

    it("does not exclude a task from being blocked by itself when it happens to be in_progress-like in the list (self is skipped as a sibling)", async () => {
      // Only the task itself is present with a shared branch — since a task
      // can never be its own sibling, and this record is 'pending' (not
      // in_progress) anyway, it must be included.
      const task = makeTask({ id: "t1", branch: "feat/solo" });
      const result = await resolveReadyTasks(
        [task],
        isPrMergedShouldNotBeCalled,
        fixedNow,
      );
      expect(result).toEqual([task]);
    });

    it("uses the default now() when no now function is injected (production default, real time)", async () => {
      // No in_progress siblings at all — this exercises the default
      // `now: () => new Date()` parameter path without needing determinism.
      const task = makeTask({ id: "t1", branch: "feat/shared" });
      const result = await resolveReadyTasks(
        [task],
        isPrMergedShouldNotBeCalled,
      );
      expect(result).toEqual([task]);
    });

    describe("SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS override", () => {
      const ENV_KEY = "SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS";
      const originalValue = process.env[ENV_KEY];

      afterEach(() => {
        if (originalValue === undefined) {
          delete process.env[ENV_KEY];
        } else {
          process.env[ENV_KEY] = originalValue;
        }
      });

      it("excludes a sibling that is fresh under a custom (longer) TTL but would be stale under the default", async () => {
        process.env[ENV_KEY] = String(DEFAULT_CLAIM_TTL_MS * 2);
        const sibling = makeTask({
          id: "sibling",
          status: "in_progress",
          branch: "feat/shared",
          heartbeatAt: new Date(
            FIXED_NOW.getTime() - DEFAULT_CLAIM_TTL_MS - 1_000,
          ).toISOString(),
        });
        const task = makeTask({ id: "t1", branch: "feat/shared" });
        const result = await resolveReadyTasks(
          [task, sibling],
          isPrMergedShouldNotBeCalled,
          fixedNow,
        );
        // Under the default TTL this sibling's claim is stale (excluded from
        // the guard); under the custom, longer TTL it's still fresh, so t1
        // stays blocked.
        expect(result).toEqual([]);
      });

      it("does not exclude a sibling that is stale under a custom (shorter) TTL even though it would be fresh under the default", async () => {
        process.env[ENV_KEY] = String(30_000);
        const sibling = makeTask({
          id: "sibling",
          status: "in_progress",
          branch: "feat/shared",
          heartbeatAt: new Date(FIXED_NOW.getTime() - 60_000).toISOString(),
        });
        const task = makeTask({ id: "t1", branch: "feat/shared" });
        const result = await resolveReadyTasks(
          [task, sibling],
          isPrMergedShouldNotBeCalled,
          fixedNow,
        );
        // Under the default TTL (65min) this sibling would still be fresh;
        // under the custom, shorter 30s TTL, it's stale, so t1 is unblocked.
        expect(result).toEqual([task]);
      });
    });
  });
});

// ─── Per-edge @released / @deployed gates ────────────────────────────────────

describe("resolveReadyTasks flagged dependency edges", () => {
  const ready = async (
    entry: string,
    depStatus: string,
    opts: {
      sameBranch?: boolean;
      pr?: number | null;
      merged?: boolean;
      releasedAt?: string | null;
      deployedAt?: string | null;
    } = {},
  ) => {
    const branch = opts.sameBranch ? "feat/x" : "feat/other";
    const task = makeTask({ id: "A", branch: "feat/x", dependencies: [entry] });
    const dep = makeTask({
      id: "B",
      status: depStatus,
      branch,
      pr: opts.pr ?? null,
      releasedAt: opts.releasedAt ?? null,
      deployedAt: opts.deployedAt ?? null,
    });
    const res = await resolveReadyTasks(
      [task, dep],
      async () => opts.merged ?? false,
      fixedNow,
    );
    return res.some((t) => t.id === "A");
  };

  const T = "2026-01-01T00:00:00.000Z";

  it("B@released is gated on releasedAt, not on the exact status", async () => {
    for (const s of ["merged", "pr_open", "approved", "pending"])
      expect(await ready("B@released", s)).toBe(false);
    for (const s of ["merged", "released", "deployed"])
      expect(await ready("B@released", s, { releasedAt: T })).toBe(true);
    for (const s of ["done", "cancelled"])
      expect(await ready("B@released", s)).toBe(true);
  });

  it("B@released is satisfied by a deployed task without releasedAt", async () => {
    expect(await ready("B@released", "deployed")).toBe(true);
    expect(await ready("B@released", "deployed", { deployedAt: T })).toBe(
      true,
    );
  });

  it("B@deployed is gated on deployedAt", async () => {
    for (const s of ["merged", "released", "pr_open"])
      expect(await ready("B@deployed", s, { releasedAt: T })).toBe(false);
    expect(
      await ready("B@deployed", "deployed", { releasedAt: T, deployedAt: T }),
    ).toBe(true);
    for (const s of ["done", "cancelled"])
      expect(await ready("B@deployed", s)).toBe(true);
  });

  it("flagged edge bypasses same-branch bundling", async () => {
    expect(await ready("B@released", "pr_open", { sameBranch: true })).toBe(
      false,
    );
    expect(await ready("B", "pr_open", { sameBranch: true })).toBe(true);
  });

  it("flagged edge bypasses cross-branch pr_open merged check", async () => {
    expect(await ready("B@released", "pr_open", { pr: 7, merged: true })).toBe(
      false,
    );
    expect(await ready("B", "pr_open", { pr: 7, merged: true })).toBe(true);
  });

  it("unknown flagged id is not ready", async () => {
    const task = makeTask({ id: "A", dependencies: ["GHOST@deployed"] });
    expect(
      await resolveReadyTasks([task], isPrMergedAlwaysFalse, fixedNow),
    ).toEqual([]);
  });
});

describe("resolveReadyTasks with an unbundled branch config", () => {
  const unbundled = (repo?: string | null, branch?: string | null) =>
    repo === "org/mine" && branch === "rel";
  const merged = async () => true;

  for (const status of ["pr_open", "approved"]) {
    it(`does not satisfy a same-branch ${status} dependency on an unbundled branch`, async () => {
      const dep = makeTask({
        id: "dep-1",
        status,
        repo: "org/mine",
        branch: "rel",
        pr: 5,
      });
      const task = makeTask({
        id: "t1",
        repo: "org/mine",
        branch: "rel",
        dependencies: ["dep-1"],
      });
      const result = await resolveReadyTasks(
        [task, dep],
        isPrMergedAlwaysFalse,
        fixedNow,
        unbundled,
      );
      expect(result.map((t) => t.id)).toEqual([]);
    });
  }

  it("satisfies a same-branch pr_open dependency on an unbundled branch once its PR is merged", async () => {
    const dep = makeTask({
      id: "dep-1",
      status: "pr_open",
      repo: "org/mine",
      branch: "rel",
      pr: 5,
    });
    const task = makeTask({
      id: "t1",
      repo: "org/mine",
      branch: "rel",
      dependencies: ["dep-1"],
    });
    const result = await resolveReadyTasks(
      [task, dep],
      merged,
      fixedNow,
      unbundled,
    );
    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("satisfies a merged same-branch dependency on an unbundled branch", async () => {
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
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
      fixedNow,
      unbundled,
    );
    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("still bundles on a branch that is not listed", async () => {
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
    const result = await resolveReadyTasks(
      [task, dep],
      isPrMergedShouldNotBeCalled,
      fixedNow,
      unbundled,
    );
    expect(result.map((t) => t.id)).toEqual(["t1"]);
  });

  it("still serializes tasks on an unbundled branch (fresh in_progress sibling)", async () => {
    const sibling = makeTask({
      id: "sibling",
      status: "in_progress",
      repo: "org/mine",
      branch: "rel",
      heartbeatAt: new Date(FIXED_NOW.getTime() - 1_000).toISOString(),
    });
    const task = makeTask({ id: "t1", repo: "org/mine", branch: "rel" });
    const result = await resolveReadyTasks(
      [task, sibling],
      isPrMergedShouldNotBeCalled,
      fixedNow,
      unbundled,
    );
    expect(result).toEqual([]);
  });
});
