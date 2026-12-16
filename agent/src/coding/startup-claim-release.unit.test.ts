/**
 * agent/src/coding/startup-claim-release.unit.test.ts
 *
 * Unit tests for the start-up claim release: the pure selection rule
 * (isOrphanedClaim) and releaseStartupClaims() with injected doubles.
 */

import { describe, expect, test } from "bun:test";
import {
  type ClaimRecord,
  isOrphanedClaim,
  releaseStartupClaims,
  type StartupClaimReleaseDeps,
} from "./startup-claim-release.ts";

const AGENT = "agent-a";
const START = Date.parse("2026-01-01T12:00:00Z");
const BEFORE = "2026-01-01T11:00:00Z";
const AFTER = "2026-01-01T12:00:05Z";

function task(over: Partial<ClaimRecord> = {}): ClaimRecord {
  return {
    id: "t1",
    status: "in_progress",
    claimedBy: AGENT,
    claimedAt: BEFORE,
    heartbeatAt: BEFORE,
    ...over,
  };
}

describe("isOrphanedClaim", () => {
  test("own claim from before the process start is an orphan", () => {
    expect(isOrphanedClaim(task(), "task", AGENT, START)).toBe(true);
  });
  test("another agent's claim is never an orphan", () => {
    expect(
      isOrphanedClaim(task({ claimedBy: "agent-b" }), "task", AGENT, START),
    ).toBe(false);
  });
  test("unclaimed record is not an orphan", () => {
    expect(
      isOrphanedClaim(task({ claimedBy: null }), "task", AGENT, START),
    ).toBe(false);
  });
  test("claim taken after start is kept", () => {
    expect(
      isOrphanedClaim(
        task({ claimedAt: AFTER, heartbeatAt: AFTER }),
        "task",
        AGENT,
        START,
      ),
    ).toBe(false);
  });
  test("claim heartbeated after start is kept", () => {
    expect(
      isOrphanedClaim(task({ heartbeatAt: AFTER }), "task", AGENT, START),
    ).toBe(false);
  });
  test("timestamp equal to start is not before start", () => {
    expect(
      isOrphanedClaim(
        task({ claimedAt: new Date(START).toISOString() }),
        "task",
        AGENT,
        START,
      ),
    ).toBe(false);
  });
  test("missing or unparseable claimedAt is kept", () => {
    expect(
      isOrphanedClaim(task({ claimedAt: null }), "task", AGENT, START),
    ).toBe(false);
    expect(
      isOrphanedClaim(task({ claimedAt: "nope" }), "task", AGENT, START),
    ).toBe(false);
  });
  test("null heartbeatAt does not block release", () => {
    expect(
      isOrphanedClaim(task({ heartbeatAt: null }), "task", AGENT, START),
    ).toBe(true);
  });
  test("a task must be in_progress", () => {
    expect(
      isOrphanedClaim(task({ status: "pending" }), "task", AGENT, START),
    ).toBe(false);
    expect(
      isOrphanedClaim(task({ status: "blocked" }), "task", AGENT, START),
    ).toBe(false);
  });
  test("a PR needs no status, only a claim", () => {
    expect(
      isOrphanedClaim(
        task({ status: undefined, reviewState: "posted" }),
        "pr",
        AGENT,
        START,
      ),
    ).toBe(true);
  });
});

function makeDeps(over: Partial<StartupClaimReleaseDeps> = {}) {
  const released: string[] = [];
  const records: Record<string, ClaimRecord> = {};
  const deps: StartupClaimReleaseDeps = {
    agentId: AGENT,
    startedAtMs: START,
    getScopedRepos: () => ["org/r"],
    listClaimedTasks: async () => [task({ id: "t1" })],
    getTask: async (id) => records[id] ?? task({ id }),
    releaseTask: async (id) => {
      released.push(`task:${id}`);
    },
    listClaimedPrs: async () => [],
    getPr: async (id) => records[id] ?? task({ id, status: undefined }),
    releasePr: async (id) => {
      released.push(`pr:${id}`);
    },
    ...over,
  };
  return { deps, released, records };
}

describe("releaseStartupClaims", () => {
  test("releases orphan tasks and PRs", async () => {
    const { deps, released } = makeDeps({
      listClaimedPrs: async () => [task({ id: "p1", status: undefined })],
    });
    await releaseStartupClaims(deps);
    expect(released).toEqual(["task:t1", "pr:p1"]);
  });

  test("re-reads the record and skips when it was re-claimed since listing", async () => {
    const { deps, released, records } = makeDeps();
    records.t1 = task({ id: "t1", claimedAt: AFTER, heartbeatAt: AFTER });
    await releaseStartupClaims(deps);
    expect(released).toEqual([]);
  });

  test("skips when the re-read finds the record gone", async () => {
    const { deps, released } = makeDeps({ getTask: async () => null });
    await releaseStartupClaims(deps);
    expect(released).toEqual([]);
  });

  test("never releases another agent's claim even if the list returns it", async () => {
    const { deps, released } = makeDeps({
      listClaimedTasks: async () => [task({ claimedBy: "agent-b" })],
    });
    await releaseStartupClaims(deps);
    expect(released).toEqual([]);
  });

  test("one failing item does not stop the rest", async () => {
    const { deps, released } = makeDeps({
      listClaimedTasks: async () => [task({ id: "t1" }), task({ id: "t2" })],
      releaseTask: async (id) => {
        if (id === "t1") throw new Error("boom");
        released.push(`task:${id}`);
      },
    });
    await releaseStartupClaims(deps);
    expect(released).toEqual(["task:t2"]);
  });

  test("a task listing failure does not stop the PR pass", async () => {
    const { deps, released } = makeDeps({
      listClaimedTasks: async () => {
        throw new Error("down");
      },
      listClaimedPrs: async () => [task({ id: "p1", status: undefined })],
    });
    await releaseStartupClaims(deps);
    expect(released).toEqual(["pr:p1"]);
  });

  test("a per-repo PR listing failure does not stop other repos", async () => {
    const { deps, released } = makeDeps({
      getScopedRepos: () => ["org/a", "org/b"],
      listClaimedTasks: async () => [],
      listClaimedPrs: async (repo) => {
        if (repo === "org/a") throw new Error("down");
        return [task({ id: "p2", status: undefined })];
      },
    });
    await releaseStartupClaims(deps);
    expect(released).toEqual(["pr:p2"]);
  });

  test("stops releasing once the signal is aborted", async () => {
    const ac = new AbortController();
    const { deps, released } = makeDeps({
      listClaimedTasks: async () => [task({ id: "t1" }), task({ id: "t2" })],
      releaseTask: async (id) => {
        released.push(`task:${id}`);
        ac.abort();
      },
    });
    await releaseStartupClaims(deps, ac.signal);
    expect(released).toEqual(["task:t1"]);
  });
});
