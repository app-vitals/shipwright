/**
 * agent/src/coding/pr-state-reconciler.unit.test.ts
 *
 * Unit tests for reconcilePrState() — self-heals task-store PullRequest
 * records left state:"open" after an untracked merge/close on GitHub.
 *
 * Also covers reconcileReviewState() (CHU-2.2) — self-heals task-store
 * reviewState:"pending" records that are actually terminal on GitHub
 * (an out-of-band reviewer posted directly to GitHub, bypassing every
 * code path that writes to the task-store).
 *
 * Uses injected fake task-store list/patch functions and a fake ghJson — no
 * real network/gh calls, per this repo's unit-test isolation contract.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Clock, FixedClock } from "@app-vitals/agent-runtime/clock";
import type { PrReviewData, ReviewNode, ReviewThread } from "./check-patch.ts";
import { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl.ts";
import {
  __resetPrOpenTasksCursorForTests,
  buildProductionDeps,
  buildReviewStateProductionDeps,
  derivePrTelemetry,
  deriveTaskPrLink,
  type GhPrView,
  isPrNotFoundError,
  type PrOpenTaskRecord,
  type PrReviewStateReconcilerDeps,
  type PrReviewStateRecord,
  type PrStateReconcilerDeps,
  type PrStateRecord,
  reconcilePrOpenTasks,
  reconcilePrState,
  reconcileReviewState,
  SCOPE_DEGRADED,
} from "./pr-state-reconciler.ts";

/**
 * Fake keyset paging over an in-memory list. The cursor is opaque to the code
 * under test; the fake encodes the start index as a string.
 */
function fakeCursorPage<T>(
  all: T[],
  limit: number,
  cursor: string | null,
): { items: T[]; nextCursor: string | null } {
  const start = cursor === null ? 0 : Number(cursor);
  const end = start + limit;
  return {
    items: all.slice(start, end),
    nextCursor: end < all.length ? String(end) : null,
  };
}

// ─── Fakes ────────────────────────────────────────────────────────────────────

interface ListPrsCall {
  repo: string;
  state: string;
  limit: number;
  cursor: string | null;
  /** Optional as of RPS-1.1 — reconcilePrState's scan no longer passes a cutoff. */
  updatedSince?: string;
}

interface ListTasksCall {
  limit: number;
  cursor: string | null;
}

interface PatchCall {
  id: string;
  fields: Record<string, unknown>;
}

/** Default fake "now" — a fixed, clearly-fake timestamp so tests never rely on the real clock. */
const FAKE_NOW = "2026-07-15T00:00:00.000Z";

interface MakeDepsOptions {
  repos?: string[];
  /** repo -> full page of state:"open" records (pagination is simulated by slicing). */
  openRecords?: Record<string, PrStateRecord[]>;
  /** "repo#prNumber" -> gh view result, or an Error to throw for that lookup. */
  ghResults?: Record<string, GhPrView | Error>;
  pageLimit?: number;
  /** pr_open tasks for the new reconcile-tasks pass; defaults to [] so existing tests are unaffected. */
  prOpenTasks?: PrOpenTaskRecord[];
  /** in_progress tasks for the PR-link pass; defaults to []. */
  inProgressTasks?: PrOpenTaskRecord[];
  /** "repo#branch" -> open PRs for the head branch, or an Error to throw. */
  openPrsForBranch?: Record<
    string,
    Array<{ number: number; createdAt: string }> | Error
  >;
  /** "repo#branch" -> merged-PR-list result, or an Error to throw, for the branch-fallback path. */
  branchResults?: Record<string, Array<{ number: number }> | Error>;
  now?: () => string;
  /** Defaults to `() => repos` so every existing test keeps passing unchanged. */
  getScopedRepos?: () => string[];
  /**
   * "repo#branch" -> full list of task-store tasks sharing that branch
   * (BBR-1.1's bundle-mate guard). Defaults to a lazy single-task stand-in
   * derived per-call from the branch alone (a single-element array) so every
   * pre-existing test — none of which configures this — keeps auto-healing
   * exactly as before. Tests exercising the bundle case override this map
   * with a >1-length array for the branch under test. Tests exercising
   * RSG-1.2's degraded-scope guard set the entry to `SCOPE_DEGRADED` — this
   * fake's `listAllTasksForBranch` returns it verbatim (mirroring how
   * `buildProductionDeps`'s real implementation surfaces "still degraded
   * after retry" to its callers), letting both BBR-1.1 call sites be tested
   * against the sentinel without going through the retry/delay machinery
   * itself (that machinery is covered separately by the
   * `buildProductionDeps` describe block below).
   */
  tasksForBranch?: Record<
    string,
    PrOpenTaskRecord[] | typeof SCOPE_DEGRADED | Error
  >;
  /** Recorded GitHub commit totals keyed `org/repo#N`; a missing key (or an Error) makes the fetch fail. */
  commitCounts?: Record<string, number | Error>;
  /** Merged-state records per repo for the count-backfill pass. */
  mergedRecords?: Record<string, PrStateRecord[]>;
  /** Counts at open keyed `org/repo#N`; a missing key (or an Error) makes the fetch fail. */
  openCounts?: Record<string, number | Error>;
}

function makeDeps({
  repos = ["acme/example-repo"],
  openRecords = {},
  ghResults = {},
  pageLimit = 50,
  prOpenTasks = [],
  inProgressTasks = [],
  openPrsForBranch = {},
  branchResults = {},
  now = () => FAKE_NOW,
  getScopedRepos = () => repos,
  tasksForBranch = {},
  commitCounts = {},
  mergedRecords = {},
  openCounts = {},
}: MakeDepsOptions = {}): {
  deps: PrStateReconcilerDeps;
  listCalls: ListPrsCall[];
  patchCalls: PatchCall[];
  taskPatchCalls: PatchCall[];
  listPrOpenTasksCalls: ListTasksCall[];
  delayCalls: number[];
  listAllTasksForBranchCalls: string[];
  commitCountCalls: string[];
  openCountCalls: string[];
  mergedListCalls: Array<{ repo: string; updatedSince: string }>;
} {
  const commitCountCalls: string[] = [];
  const openCountCalls: string[] = [];
  const mergedListCalls: Array<{ repo: string; updatedSince: string }> = [];
  const listCalls: ListPrsCall[] = [];
  const patchCalls: PatchCall[] = [];
  const taskPatchCalls: PatchCall[] = [];
  const listPrOpenTasksCalls: ListTasksCall[] = [];
  const delayCalls: number[] = [];
  const listAllTasksForBranchCalls: string[] = [];

  const deps: PrStateReconcilerDeps = {
    getRepos: () => repos,
    getScopedRepos,
    pageLimit,
    listOpenPrRecords: async (
      repo: string,
      limit: number,
      cursor: string | null,
      updatedSince?: string,
    ) => {
      listCalls.push({ repo, state: "open", limit, cursor, updatedSince });
      const all = openRecords[repo] ?? [];
      return fakeCursorPage(all, limit, cursor);
    },
    patchPrRecord: async (id: string, fields: Record<string, unknown>) => {
      patchCalls.push({ id, fields });
    },
    ghPrCommitCount: async (repo: string, prNumber: number) => {
      const key = `${repo}#${prNumber}`;
      commitCountCalls.push(key);
      const result = commitCounts[key];
      if (result === undefined) throw new Error(`no commit count for ${key}`);
      if (result instanceof Error) throw result;
      return result;
    },
    ghPrOpenCommitCount: async (repo: string, prNumber: number) => {
      const key = `${repo}#${prNumber}`;
      openCountCalls.push(key);
      const result = openCounts[key];
      if (result === undefined) throw new Error(`no open count for ${key}`);
      if (result instanceof Error) throw result;
      return { count: result };
    },
    listMergedPrRecords: async (
      repo: string,
      limit: number,
      cursor: string | null,
      updatedSince: string,
    ) => {
      mergedListCalls.push({ repo, updatedSince });
      return fakeCursorPage(mergedRecords[repo] ?? [], limit, cursor);
    },
    ghViewPr: async (repo: string, prNumber: number) => {
      const key = `${repo}#${prNumber}`;
      const result = ghResults[key];
      if (result instanceof Error) throw result;
      if (!result) throw new Error(`no fake gh result configured for ${key}`);
      return result;
    },
    listPrOpenTasks: async (limit: number, cursor: string | null) => {
      listPrOpenTasksCalls.push({ limit, cursor });
      return fakeCursorPage(prOpenTasks, limit, cursor);
    },
    listInProgressTasks: async (limit: number, cursor: string | null) =>
      fakeCursorPage(inProgressTasks, limit, cursor),
    ghListOpenPrsForBranch: async (repo: string, branch: string) => {
      const result = openPrsForBranch[`${repo}#${branch}`];
      if (result instanceof Error) throw result;
      return result ?? [];
    },
    updateTaskStatus: async (id: string, fields: Record<string, unknown>) => {
      taskPatchCalls.push({ id, fields });
    },
    ghListMergedPrsForBranch: async (repo: string, branch: string) => {
      const key = `${repo}#${branch}`;
      const result = branchResults[key];
      if (result instanceof Error) throw result;
      return result ?? [];
    },
    now,
    listAllTasksForBranch: async (repo: string, branch: string) => {
      const key = `${repo}#${branch}`;
      listAllTasksForBranchCalls.push(key);
      const result = tasksForBranch[key];
      if (result instanceof Error) throw result;
      // Default: a single-element stand-in so every pre-existing test (none
      // of which configures tasksForBranch) keeps auto-healing exactly as
      // before — see the field's doc comment on MakeDepsOptions above.
      return result ?? [{ id: "single-task-stand-in", repo, branch }];
    },
    delay: async (ms: number) => {
      delayCalls.push(ms);
    },
  };

  return {
    deps,
    listCalls,
    patchCalls,
    taskPatchCalls,
    listPrOpenTasksCalls,
    delayCalls,
    listAllTasksForBranchCalls,
    commitCountCalls,
    openCountCalls,
    mergedListCalls,
  };
}

function makeRecord(overrides: Partial<PrStateRecord> = {}): PrStateRecord {
  return {
    id: "pr-1",
    repo: "acme/example-repo",
    prNumber: 1,
    state: "open",
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("isPrNotFoundError", () => {
  test("true for an Error whose message contains gh's not-found signature (PR number 9999)", () => {
    const err = new Error(
      "gh pr view 9999 --repo acme/example-repo --json state,mergedAt,headRefName failed (exit 1): GraphQL: Could not resolve to a PullRequest with the number of 9999. (repository.pullRequest)",
    );
    expect(isPrNotFoundError(err)).toBe(true);
  });

  test("true for a different PR number — not a fragile exact-string match", () => {
    const err = new Error(
      "gh pr view 42 --repo acme/other-repo --json state,mergedAt,headRefName failed (exit 1): GraphQL: Could not resolve to a PullRequest with the number of 42. (repository.pullRequest)",
    );
    expect(isPrNotFoundError(err)).toBe(true);
  });

  test("false for a generic Error (rate limit shape)", () => {
    const err = new Error(
      "gh pr view 5 --repo acme/example-repo --json state,mergedAt,headRefName failed (exit 1): API rate limit exceeded",
    );
    expect(isPrNotFoundError(err)).toBe(false);
  });

  test("false for a generic Error (502 shape)", () => {
    const err = new Error(
      "gh pr view 6 --repo acme/example-repo --json state,mergedAt,headRefName failed (exit 1): HTTP 502 (Bad Gateway)",
    );
    expect(isPrNotFoundError(err)).toBe(false);
  });

  test("false for a non-Error thrown value", () => {
    expect(
      isPrNotFoundError(
        "Could not resolve to a PullRequest with the number of 9999.",
      ),
    ).toBe(false);
    expect(
      isPrNotFoundError({
        message: "Could not resolve to a PullRequest with the number of 9999.",
      }),
    ).toBe(false);
    expect(isPrNotFoundError(undefined)).toBe(false);
  });
});

describe("reconcilePrState", () => {
  test("open on GitHub stays open — no PATCH issued", async () => {
    const record = makeRecord({ id: "pr-1", prNumber: 1 });
    const { deps, patchCalls } = makeDeps({
      openRecords: { "acme/example-repo": [record] },
      ghResults: {
        "acme/example-repo#1": { state: "OPEN", mergedAt: null },
      },
    });

    await reconcilePrState(deps);

    expect(patchCalls).toHaveLength(0);
  });

  test("listOpenPrRecords is called with NO updatedSince — the open-PR-record scan is no longer recency-filtered (RPS-1.1)", async () => {
    const record = makeRecord({ id: "pr-1", prNumber: 1 });
    const { deps, listCalls } = makeDeps({
      openRecords: { "acme/example-repo": [record] },
      ghResults: {
        "acme/example-repo#1": { state: "OPEN", mergedAt: null },
      },
      now: () => "2026-07-19T23:15:00.000Z",
    });

    await reconcilePrState(deps);

    expect(listCalls).toHaveLength(1);
    expect(listCalls[0]).toEqual({
      repo: "acme/example-repo",
      state: "open",
      limit: 50,
      cursor: null,
      updatedSince: undefined,
    });
  });

  // ─── RPS-1.1: drop the recency filter from the open-PR-record scan ────────
  //
  // The fakes above (`makeDeps`'s `listOpenPrRecords`) don't actually
  // implement server-side recency filtering — they always return whatever
  // `openRecords` configures, regardless of any `updatedSince` passed in. The
  // two tests below build a bespoke fake that DOES model the task-store's
  // real `updatedSince` `gte` filtering behavior, so they can demonstrate the
  // actual regression: a record whose `updatedAt` predates the old 6h
  // `RECONCILER_UPDATED_SINCE_WINDOW_MS` cutoff — the exact shape confirmed
  // live on app-vitals/shipwright#2542 and #2570, both genuinely MERGED on
  // GitHub since 2026-08-11 but stuck at state:"open" for three-plus weeks —
  // is still returned and reconciled now that no cutoff is ever sent.
  describe("stale record outside the old 6h recency window (regression for shipwright#2542/#2570)", () => {
    const STALE_RECORD_UPDATED_AT = "2026-06-01T00:00:00.000Z"; // far older than any 6h window before FAKE_NOW

    /**
     * Builds a `PrStateReconcilerDeps` whose `listOpenPrRecords` mirrors the
     * real task-store's `updatedSince` `gte` semantics: when a cutoff is
     * passed, a record older than it is excluded — proving the old
     * PSR-1.1-era behavior would have dropped this record forever, and the
     * new RPS-1.1 behavior (never passing a cutoff) does not.
     */
    function makeStaleRecordDeps(ghResult: GhPrView): {
      deps: PrStateReconcilerDeps;
      listCalls: Array<{ updatedSince?: string }>;
      patchCalls: PatchCall[];
    } {
      const record = makeRecord({ id: "pr-stale", prNumber: 2542 });
      const listCalls: Array<{ updatedSince?: string }> = [];
      const patchCalls: PatchCall[] = [];

      const deps: PrStateReconcilerDeps = {
        getRepos: () => ["acme/example-repo"],
        getScopedRepos: () => ["acme/example-repo"],
        listOpenPrRecords: async (
          _repo: string,
          _limit: number,
          cursor: string | null,
          updatedSince?: string,
        ) => {
          listCalls.push({ updatedSince });
          if (cursor !== null) return { items: [], nextCursor: null };
          if (
            updatedSince !== undefined &&
            STALE_RECORD_UPDATED_AT < updatedSince
          ) {
            return { items: [], nextCursor: null }; // would have been excluded by the old recency filter
          }
          return { items: [record], nextCursor: null };
        },
        patchPrRecord: async (id: string, fields: Record<string, unknown>) => {
          patchCalls.push({ id, fields });
        },
        ghViewPr: async () => ghResult,
        ghPrCommitCount: async () => {
          throw new Error("not configured");
        },
        ghPrOpenCommitCount: async () => {
          throw new Error("not configured");
        },
        listMergedPrRecords: async () => ({ items: [], nextCursor: null }),
        listInProgressTasks: async () => ({ items: [], nextCursor: null }),
        ghListOpenPrsForBranch: async () => [],
        listPrOpenTasks: async () => ({ items: [], nextCursor: null }),
        updateTaskStatus: async () => {},
        ghListMergedPrsForBranch: async () => [],
        now: () => FAKE_NOW,
        listAllTasksForBranch: async () => [
          { id: "single-task-stand-in", repo: "acme/example-repo" },
        ],
        delay: async () => {},
      };

      return { deps, listCalls, patchCalls };
    }

    test("merged long ago on GitHub, no recent record update — still returned and reconciled", async () => {
      const { deps, listCalls, patchCalls } = makeStaleRecordDeps({
        state: "MERGED",
        mergedAt: "2026-08-11T00:00:00.000Z",
      });

      await reconcilePrState(deps);

      // No cutoff was ever sent, so the stale-simulating fake never excludes it.
      expect(listCalls[0]?.updatedSince).toBeUndefined();
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0].id).toBe("pr-stale");
      expect(patchCalls[0].fields.state).toBe("merged");
      expect(patchCalls[0].fields.mergedAt).toBe("2026-08-11T00:00:00.000Z");
    });

    test("still open on GitHub -> no-op behavior is unchanged for an old record too", async () => {
      const { deps, listCalls, patchCalls } = makeStaleRecordDeps({
        state: "OPEN",
        mergedAt: null,
      });

      await reconcilePrState(deps);

      expect(listCalls[0]?.updatedSince).toBeUndefined();
      expect(patchCalls).toHaveLength(0);
    });
  });

  test("merged on GitHub gets reconciled — state + mergedAt synced, claim fields cleared", async () => {
    const record = makeRecord({ id: "pr-2", prNumber: 2 });
    const { deps, patchCalls } = makeDeps({
      openRecords: { "acme/example-repo": [record] },
      ghResults: {
        "acme/example-repo#2": {
          state: "MERGED",
          mergedAt: "2026-07-14T09:00:00.000Z",
        },
      },
    });

    await reconcilePrState(deps);

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-2");
    expect(patchCalls[0].fields.state).toBe("merged");
    expect(patchCalls[0].fields.mergedAt).toBe("2026-07-14T09:00:00.000Z");
    expect(patchCalls[0].fields.claimedBy).toBeNull();
    expect(patchCalls[0].fields.claimedAt).toBeNull();
    expect(patchCalls[0].fields.heartbeatAt).toBeNull();
    expect(patchCalls[0].fields.phase).toBeNull();
  });

  test("closed on GitHub gets reconciled — state synced, no mergedAt, claim fields cleared", async () => {
    const record = makeRecord({ id: "pr-3", prNumber: 3 });
    const { deps, patchCalls } = makeDeps({
      openRecords: { "acme/example-repo": [record] },
      ghResults: {
        "acme/example-repo#3": { state: "CLOSED", mergedAt: null },
      },
    });

    await reconcilePrState(deps);

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-3");
    expect(patchCalls[0].fields.state).toBe("closed");
    expect(patchCalls[0].fields.mergedAt).toBeUndefined();
    expect(patchCalls[0].fields.claimedBy).toBeNull();
    expect(patchCalls[0].fields.claimedAt).toBeNull();
    expect(patchCalls[0].fields.heartbeatAt).toBeNull();
    expect(patchCalls[0].fields.phase).toBeNull();
  });

  test("gh lookup failure for one PR does not abort reconciliation of the others in the same batch", async () => {
    const recordA = makeRecord({ id: "pr-a", prNumber: 10 });
    const recordB = makeRecord({ id: "pr-b", prNumber: 11 });
    const recordC = makeRecord({ id: "pr-c", prNumber: 12 });
    const { deps, patchCalls } = makeDeps({
      openRecords: { "acme/example-repo": [recordA, recordB, recordC] },
      ghResults: {
        "acme/example-repo#10": {
          state: "MERGED",
          mergedAt: "2026-07-14T00:00:00.000Z",
        },
        "acme/example-repo#11": new Error("gh pr view failed: rate limited"),
        "acme/example-repo#12": { state: "CLOSED", mergedAt: null },
      },
    });

    await reconcilePrState(deps);

    // pr-a and pr-c reconciled despite pr-b's lookup failure
    expect(patchCalls).toHaveLength(2);
    const ids = patchCalls.map((c) => c.id).sort();
    expect(ids).toEqual(["pr-a", "pr-c"]);
  });

  test("paginates beyond the default page limit — scans a second page", async () => {
    const page1 = Array.from({ length: 2 }, (_, i) =>
      makeRecord({ id: `pr-p1-${i}`, prNumber: 100 + i }),
    );
    const page2 = Array.from({ length: 1 }, (_, i) =>
      makeRecord({ id: `pr-p2-${i}`, prNumber: 200 + i }),
    );
    const ghResults: Record<string, GhPrView> = {};
    for (const r of [...page1, ...page2]) {
      ghResults[`acme/example-repo#${r.prNumber}`] = {
        state: "OPEN",
        mergedAt: null,
      };
    }

    const { deps, listCalls } = makeDeps({
      openRecords: { "acme/example-repo": [...page1, ...page2] },
      ghResults,
      pageLimit: 2,
    });

    await reconcilePrState(deps);

    // Two pages fetched: first page (full, 2 items, nextCursor "2") then the
    // cursor-"2" page (1 item, nextCursor null)
    expect(listCalls).toHaveLength(2);
    expect(listCalls[0]).toMatchObject({
      repo: "acme/example-repo",
      limit: 2,
      cursor: null,
    });
    expect(listCalls[1]).toMatchObject({
      repo: "acme/example-repo",
      limit: 2,
      cursor: "2",
    });
  });

  test("scans multiple repos independently", async () => {
    const recordA = makeRecord({
      id: "pr-repoA",
      repo: "acme/repo-a",
      prNumber: 1,
    });
    const recordB = makeRecord({
      id: "pr-repoB",
      repo: "acme/repo-b",
      prNumber: 1,
    });
    const { deps, patchCalls } = makeDeps({
      repos: ["acme/repo-a", "acme/repo-b"],
      openRecords: {
        "acme/repo-a": [recordA],
        "acme/repo-b": [recordB],
      },
      ghResults: {
        "acme/repo-a#1": {
          state: "MERGED",
          mergedAt: "2026-07-14T00:00:00.000Z",
        },
        "acme/repo-b#1": { state: "OPEN", mergedAt: null },
      },
    });

    await reconcilePrState(deps);

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-repoA");
  });

  test("no repos configured — no-op, no PATCH calls", async () => {
    const { deps, patchCalls, listCalls } = makeDeps({ repos: [] });

    await reconcilePrState(deps);

    expect(listCalls).toHaveLength(0);
    expect(patchCalls).toHaveLength(0);
  });

  test("no open records for a repo — no-op for that repo", async () => {
    const { deps, patchCalls } = makeDeps({
      repos: ["acme/example-repo"],
      openRecords: {},
    });

    await reconcilePrState(deps);

    expect(patchCalls).toHaveLength(0);
  });

  // ─── scope filtering (WL-4.4) ─────────────────────────────────────────────

  test("a repo present locally but absent from getScopedRepos() is excluded from the reconciled set", async () => {
    const recordInScope = makeRecord({
      id: "pr-repoA",
      repo: "acme/repo-a",
      prNumber: 1,
    });
    const recordOutOfScope = makeRecord({
      id: "pr-repoB",
      repo: "acme/repo-b",
      prNumber: 1,
    });
    const { deps, patchCalls, listCalls } = makeDeps({
      repos: ["acme/repo-a", "acme/repo-b"],
      openRecords: {
        "acme/repo-a": [recordInScope],
        "acme/repo-b": [recordOutOfScope],
      },
      ghResults: {
        "acme/repo-a#1": {
          state: "MERGED",
          mergedAt: "2026-07-14T00:00:00.000Z",
        },
        "acme/repo-b#1": {
          state: "MERGED",
          mergedAt: "2026-07-14T00:00:00.000Z",
        },
      },
      getScopedRepos: () => ["acme/repo-a"],
    });

    await reconcilePrState(deps);

    expect(listCalls.map((c) => c.repo)).toEqual(["acme/repo-a"]);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-repoA");
  });

  test("re-evaluates getScopedRepos() on every call — a repo added to scope between two calls appears on the second call", async () => {
    const recordB = makeRecord({
      id: "pr-repoB",
      repo: "acme/repo-b",
      prNumber: 1,
    });
    let scope: string[] = [];
    const { deps, patchCalls, listCalls } = makeDeps({
      repos: ["acme/repo-a", "acme/repo-b"],
      openRecords: {
        "acme/repo-b": [recordB],
      },
      ghResults: {
        "acme/repo-b#1": {
          state: "MERGED",
          mergedAt: "2026-07-14T00:00:00.000Z",
        },
      },
      getScopedRepos: () => scope,
    });

    await reconcilePrState(deps);
    expect(listCalls).toHaveLength(0);
    expect(patchCalls).toHaveLength(0);

    scope = ["acme/repo-b"];
    await reconcilePrState(deps);
    expect(listCalls.map((c) => c.repo)).toEqual(["acme/repo-b"]);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-repoB");
  });

  test("getScopedRepos() returning an empty array filters out all repos — no-op, no crash", async () => {
    const record = makeRecord({ id: "pr-1", prNumber: 1 });
    const { deps, patchCalls, listCalls } = makeDeps({
      repos: ["acme/example-repo"],
      openRecords: { "acme/example-repo": [record] },
      getScopedRepos: () => [],
    });

    await reconcilePrState(deps);

    expect(listCalls).toHaveLength(0);
    expect(patchCalls).toHaveLength(0);
  });

  // ─── RPS-1.2: auto-close orphaned PR records ──────────────────────────────

  test("ghViewPr rejects with the not-found signature — record is PATCHed closed/blocked, no error logged", async () => {
    const record = makeRecord({ id: "pr-orphan", prNumber: 9999 });
    const { deps, patchCalls } = makeDeps({
      openRecords: { "acme/example-repo": [record] },
      ghResults: {
        "acme/example-repo#9999": new Error(
          "gh pr view 9999 --repo acme/example-repo --json state,mergedAt,headRefName failed (exit 1): GraphQL: Could not resolve to a PullRequest with the number of 9999. (repository.pullRequest)",
        ),
      },
    });

    const errorCalls: unknown[][] = [];
    const errOriginal = console.error;
    console.error = (...args: unknown[]) => {
      errorCalls.push(args);
    };
    try {
      await reconcilePrState(deps);
    } finally {
      console.error = errOriginal;
    }

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-orphan");
    expect(patchCalls[0].fields).toMatchObject({
      state: "closed",
      blocked: true,
      blockedReason:
        "orphaned -- PR does not exist on GitHub (auto-closed by pr-state-reconciler)",
    });
    expect(errorCalls).toHaveLength(0);
  });

  test("ghViewPr rejects with the not-found signature — pass summary reflects closedOrphaned distinct from patched", async () => {
    const record = makeRecord({ id: "pr-orphan", prNumber: 99999 });
    const { deps } = makeDeps({
      openRecords: { "acme/example-repo": [record] },
      ghResults: {
        "acme/example-repo#99999": new Error(
          "gh pr view 99999 --repo acme/example-repo --json state,mergedAt,headRefName failed (exit 1): GraphQL: Could not resolve to a PullRequest with the number of 99999. (repository.pullRequest)",
        ),
      },
    });

    const logs: string[][] = [];
    const logOriginal = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map((a) => (typeof a === "string" ? a : String(a))));
    };
    try {
      await reconcilePrState(deps);
    } finally {
      console.log = logOriginal;
    }

    const summaryLine = logs.find((args) =>
      args.some(
        (a) =>
          a.includes("[pr-state-reconciler]") && a.includes("pass summary"),
      ),
    );
    expect(summaryLine).toBeDefined();
    const text = summaryLine?.join(" ") ?? "";
    expect(text).toContain("patched=0");
    expect(text).toContain("closedOrphaned=1");
  });

  test("ghViewPr rejects with a different error (rate limit shape) — unchanged: logged, no PATCH, record left alone", async () => {
    const record = makeRecord({ id: "pr-rate-limited", prNumber: 5 });
    const { deps, patchCalls } = makeDeps({
      openRecords: { "acme/example-repo": [record] },
      ghResults: {
        "acme/example-repo#5": new Error(
          "gh pr view 5 --repo acme/example-repo --json state,mergedAt,headRefName failed (exit 1): API rate limit exceeded",
        ),
      },
    });

    const errorCalls: unknown[][] = [];
    const errOriginal = console.error;
    console.error = (...args: unknown[]) => {
      errorCalls.push(args);
    };
    try {
      await reconcilePrState(deps);
    } finally {
      console.error = errOriginal;
    }

    expect(patchCalls).toHaveLength(0);
    expect(errorCalls.length).toBeGreaterThan(0);
  });

  test("ghViewPr rejects with a different error (502 shape) — summary tallies errored, not closedOrphaned", async () => {
    const record = makeRecord({ id: "pr-502", prNumber: 6 });
    const { deps } = makeDeps({
      openRecords: { "acme/example-repo": [record] },
      ghResults: {
        "acme/example-repo#6": new Error(
          "gh pr view 6 --repo acme/example-repo --json state,mergedAt,headRefName failed (exit 1): HTTP 502 (Bad Gateway)",
        ),
      },
    });

    const errOriginal = console.error;
    console.error = () => {};
    const logs: string[][] = [];
    const logOriginal = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map((a) => (typeof a === "string" ? a : String(a))));
    };
    try {
      await reconcilePrState(deps);
    } finally {
      console.error = errOriginal;
      console.log = logOriginal;
    }

    const summaryLine = logs.find((args) =>
      args.some(
        (a) =>
          a.includes("[pr-state-reconciler]") && a.includes("pass summary"),
      ),
    );
    expect(summaryLine).toBeDefined();
    const text = summaryLine?.join(" ") ?? "";
    expect(text).toContain("errored=1");
    expect(text).toContain("closedOrphaned=0");
  });
});

// ─── reconcileReviewState ──────────────────────────────────────────────────────

interface ListReviewCall {
  repo: string;
  limit: number;
  cursor: string | null;
  updatedSince?: string;
}

interface ReviewPatchCall {
  id: string;
  fields: Record<string, unknown>;
}

interface MakeReviewStateDepsOptions {
  repos?: string[];
  /** repo -> full page of reviewState:"pending" records (pagination simulated by slicing). */
  pendingRecords?: Record<string, PrReviewStateRecord[]>;
  /** repo -> full page of reviewState:"posted" records (pagination simulated by slicing). */
  postedRecords?: Record<string, PrReviewStateRecord[]>;
  /** "repo#prNumber" -> review data, or an Error to throw for that fetch. */
  reviewResults?: Record<string, PrReviewData | Error>;
  pageLimit?: number;
  clock?: Clock;
  claimTtlMs?: number;
  /** Defaults to `() => repos` so every existing test keeps passing unchanged. */
  getScopedRepos?: () => string[];
}

function makeReviewStateDeps({
  repos = ["acme/example-repo"],
  pendingRecords = {},
  postedRecords = {},
  reviewResults = {},
  pageLimit = 50,
  clock = FixedClock(new Date("2026-07-15T12:00:00.000Z")),
  claimTtlMs,
  getScopedRepos = () => repos,
}: MakeReviewStateDepsOptions = {}): {
  deps: PrReviewStateReconcilerDeps;
  listCalls: ListReviewCall[];
  listPostedCalls: ListReviewCall[];
  patchCalls: ReviewPatchCall[];
  fetchCalls: string[];
  delayCalls: number[];
} {
  const listCalls: ListReviewCall[] = [];
  const listPostedCalls: ListReviewCall[] = [];
  const patchCalls: ReviewPatchCall[] = [];
  const fetchCalls: string[] = [];
  const delayCalls: number[] = [];

  const deps: PrReviewStateReconcilerDeps = {
    getRepos: () => repos,
    getScopedRepos,
    pageLimit,
    clock,
    ...(claimTtlMs !== undefined ? { claimTtlMs } : {}),
    listPendingReviewRecords: async (
      repo: string,
      limit: number,
      cursor: string | null,
      updatedSince: string,
    ) => {
      listCalls.push({ repo, limit, cursor, updatedSince });
      const all = pendingRecords[repo] ?? [];
      return fakeCursorPage(all, limit, cursor);
    },
    listPostedReviewRecords: async (
      repo: string,
      limit: number,
      cursor: string | null,
    ) => {
      listPostedCalls.push({ repo, limit, cursor });
      const all = postedRecords[repo] ?? [];
      return fakeCursorPage(all, limit, cursor);
    },
    patchPrRecord: async (id: string, fields: Record<string, unknown>) => {
      patchCalls.push({ id, fields });
    },
    fetchPrReviews: async (org: string, repo: string, prNumber: number) => {
      const key = `${org}/${repo}#${prNumber}`;
      fetchCalls.push(key);
      const result = reviewResults[key];
      if (result instanceof Error) throw result;
      if (!result)
        throw new Error(`no fake review result configured for ${key}`);
      return result;
    },
    delay: async (ms: number) => {
      delayCalls.push(ms);
    },
  };

  return {
    deps,
    listCalls,
    listPostedCalls,
    patchCalls,
    fetchCalls,
    delayCalls,
  };
}

function makeReviewStateRecord(
  overrides: Partial<PrReviewStateRecord> = {},
): PrReviewStateRecord {
  return {
    id: "pr-rs-1",
    repo: "acme/example-repo",
    prNumber: 1,
    claimedBy: null,
    claimedAt: null,
    heartbeatAt: null,
    ...overrides,
  };
}

function makeReviewNode(overrides: Partial<ReviewNode> = {}): ReviewNode {
  return {
    author: { login: "some-reviewer" },
    state: "COMMENTED",
    submittedAt: "2026-07-15T10:00:00.000Z",
    commit: { oid: "head-sha" },
    body: "",
    ...overrides,
  };
}

function makeReviewThread(overrides: Partial<ReviewThread> = {}): ReviewThread {
  return {
    isResolved: true,
    comments: { nodes: [{ author: { login: "some-reviewer" }, body: "" }] },
    ...overrides,
  };
}

function makeReviewData(overrides: Partial<PrReviewData> = {}): PrReviewData {
  return {
    headRefOid: "head-sha",
    reviews: { nodes: [] },
    reviewThreads: { nodes: [] },
    comments: { nodes: [] },
    ...overrides,
  };
}

describe("reconcileReviewState", () => {
  test("listPendingReviewRecords is called with updatedSince computed as now-6h via the injected clock, but listPostedReviewRecords is not (PSR-1.1, widened per review)", async () => {
    const clock = FixedClock(new Date("2026-07-19T23:15:00.000Z"));
    const { deps, listCalls, listPostedCalls } = makeReviewStateDeps({
      pendingRecords: {},
      postedRecords: {},
      clock,
    });

    await reconcileReviewState(deps);

    expect(listCalls).toHaveLength(1);
    expect(listCalls[0]).toEqual({
      repo: "acme/example-repo",
      limit: 50,
      cursor: null,
      updatedSince: "2026-07-19T17:15:00.000Z",
    });

    expect(listPostedCalls).toHaveLength(1);
    expect(listPostedCalls[0]).toEqual({
      repo: "acme/example-repo",
      limit: 50,
      cursor: null,
    });
  });

  test("clean APPROVE at head commit gets reconciled to reviewState:approved", async () => {
    const record = makeReviewStateRecord({ id: "pr-approve", prNumber: 1 });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "LGTM",
          }),
        ],
      },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#1": reviewData },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-approve");
    expect(patchCalls[0].fields.reviewState).toBe("approved");
  });

  test("clean-approve-shaped COMMENTED review at head (any author) gets reconciled to approved", async () => {
    const record = makeReviewStateRecord({
      id: "pr-clean-comment",
      prNumber: 2,
    });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "COMMENTED",
            commit: { oid: "head-sha" },
            body: "**APPROVE**\n\nLooks good, nothing else to add.",
            author: { login: "out-of-band-reviewer" },
          }),
        ],
      },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#2": reviewData },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-clean-comment");
    expect(patchCalls[0].fields.reviewState).toBe("approved");
  });

  test("terminal non-approve review at head (no unresolved threads, empty body) gets reconciled to posted", async () => {
    const record = makeReviewStateRecord({ id: "pr-terminal", prNumber: 3 });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "COMMENTED",
            commit: { oid: "head-sha" },
            body: "",
          }),
        ],
      },
      reviewThreads: { nodes: [makeReviewThread({ isResolved: true })] },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#3": reviewData },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-terminal");
    expect(patchCalls[0].fields.reviewState).toBe("posted");
  });

  test("genuine unresolved finding at head — left completely untouched, no PATCH", async () => {
    const record = makeReviewStateRecord({ id: "pr-finding", prNumber: 4 });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "CHANGES_REQUESTED",
            commit: { oid: "head-sha" },
            body: "This breaks the auth flow, please fix.",
          }),
        ],
      },
      reviewThreads: { nodes: [makeReviewThread({ isResolved: false })] },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#4": reviewData },
    });

    await reconcileReviewState(deps);

    // This is the acceptance-critical assertion: a reconciler bug that flips
    // reviewState on a real, unaddressed finding would silently suppress
    // check-review.ts's eligibility gate for a PR that genuinely needs work.
    expect(patchCalls).toHaveLength(0);
  });

  test("genuine finding via non-empty body only (threads resolved) — left untouched, no PATCH", async () => {
    const record = makeReviewStateRecord({
      id: "pr-finding-body",
      prNumber: 5,
    });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "COMMENTED",
            commit: { oid: "head-sha" },
            body: "Please rename this variable before merging.",
          }),
        ],
      },
      reviewThreads: { nodes: [makeReviewThread({ isResolved: true })] },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#5": reviewData },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(0);
  });

  test("approve from one reviewer + independent unresolved finding from another reviewer at head — left untouched, no PATCH", async () => {
    const record = makeReviewStateRecord({
      id: "pr-approve-plus-finding",
      prNumber: 30,
    });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            author: { login: "reviewer-a" },
            state: "CHANGES_REQUESTED",
            commit: { oid: "head-sha" },
            body: "This breaks the auth flow, please fix.",
          }),
          makeReviewNode({
            author: { login: "reviewer-b" },
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "LGTM",
          }),
        ],
      },
      reviewThreads: { nodes: [makeReviewThread({ isResolved: false })] },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#30": reviewData },
    });

    await reconcileReviewState(deps);

    // GitHub's own aggregate reviewDecision would still be CHANGES_REQUESTED
    // here — an unrelated APPROVED from a second reviewer must never mask
    // reviewer-a's genuine unresolved finding.
    expect(patchCalls).toHaveLength(0);
  });

  test("review only at a stale/prior commit — left untouched, no PATCH", async () => {
    const record = makeReviewStateRecord({
      id: "pr-stale-commit",
      prNumber: 6,
    });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "APPROVED",
            commit: { oid: "some-old-sha" },
            body: "",
          }),
        ],
      },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#6": reviewData },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(0);
  });

  test("no review at all at current head — left untouched, no PATCH", async () => {
    const record = makeReviewStateRecord({ id: "pr-no-review", prNumber: 7 });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: { nodes: [] },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#7": reviewData },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(0);
  });

  test("actively-claimed record with fresh heartbeat is skipped — claim check short-circuits before any GitHub call", async () => {
    const clock = FixedClock(new Date("2026-07-15T12:00:00.000Z"));
    const record = makeReviewStateRecord({
      id: "pr-claimed",
      prNumber: 8,
      claimedBy: "some-agent",
      // 5 minutes ago — well within the default 65-minute TTL.
      heartbeatAt: "2026-07-15T11:55:00.000Z",
    });
    const { deps, patchCalls, fetchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      clock,
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });

  test("claimed record with stale heartbeat beyond TTL is still reconciled", async () => {
    const clock = FixedClock(new Date("2026-07-15T12:00:00.000Z"));
    const record = makeReviewStateRecord({
      id: "pr-stale-claim",
      prNumber: 9,
      claimedBy: "some-agent",
      // 70 minutes ago — beyond the default 65-minute TTL.
      heartbeatAt: "2026-07-15T10:50:00.000Z",
    });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "",
          }),
        ],
      },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#9": reviewData },
      clock,
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-stale-claim");
  });

  test("claimedBy null with stale claimedAt but no heartbeat — treated as not actively claimed, reconciled", async () => {
    const clock = FixedClock(new Date("2026-07-15T12:00:00.000Z"));
    const record = makeReviewStateRecord({
      id: "pr-null-claimedby",
      prNumber: 10,
      claimedBy: null,
      claimedAt: "2026-07-15T11:55:00.000Z",
      heartbeatAt: null,
    });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "",
          }),
        ],
      },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#10": reviewData },
      clock,
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(1);
  });

  test("claimedBy set but heartbeatAt null falls back to claimedAt for freshness", async () => {
    const clock = FixedClock(new Date("2026-07-15T12:00:00.000Z"));
    const record = makeReviewStateRecord({
      id: "pr-fallback-claimedat",
      prNumber: 11,
      claimedBy: "some-agent",
      claimedAt: "2026-07-15T11:55:00.000Z",
      heartbeatAt: null,
    });
    const { deps, patchCalls, fetchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [record] },
      clock,
    });

    await reconcileReviewState(deps);

    // claimedAt is only 5 minutes old — within TTL — so this must be skipped
    // just like the fresh-heartbeat case, and without ever calling GitHub.
    expect(patchCalls).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });

  test("per-record review-fetch failure does not abort reconciliation of the rest of the batch", async () => {
    const recordA = makeReviewStateRecord({ id: "pr-ok-a", prNumber: 20 });
    const recordB = makeReviewStateRecord({ id: "pr-fail-b", prNumber: 21 });
    const recordC = makeReviewStateRecord({ id: "pr-ok-c", prNumber: 22 });
    const okReview = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "",
          }),
        ],
      },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [recordA, recordB, recordC] },
      reviewResults: {
        "acme/example-repo#20": okReview,
        "acme/example-repo#21": new Error("GraphQL rate limited"),
        "acme/example-repo#22": okReview,
      },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(2);
    const ids = patchCalls.map((c) => c.id).sort();
    expect(ids).toEqual(["pr-ok-a", "pr-ok-c"]);
  });

  test("paginates beyond the default page limit across pending review records", async () => {
    const page1 = Array.from({ length: 2 }, (_, i) =>
      makeReviewStateRecord({ id: `pr-p1-${i}`, prNumber: 100 + i }),
    );
    const page2 = Array.from({ length: 1 }, (_, i) =>
      makeReviewStateRecord({ id: `pr-p2-${i}`, prNumber: 200 + i }),
    );
    const reviewResults: Record<string, PrReviewData> = {};
    for (const r of [...page1, ...page2]) {
      reviewResults[`acme/example-repo#${r.prNumber}`] = makeReviewData({
        headRefOid: "head-sha",
      });
    }

    const { deps, listCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": [...page1, ...page2] },
      reviewResults,
      pageLimit: 2,
    });

    await reconcileReviewState(deps);

    expect(listCalls).toHaveLength(2);
    expect(listCalls[0]).toMatchObject({
      repo: "acme/example-repo",
      limit: 2,
      cursor: null,
    });
    expect(listCalls[1]).toMatchObject({
      repo: "acme/example-repo",
      limit: 2,
      cursor: "2",
    });
  });

  test("scans multiple repos independently for review state", async () => {
    const recordA = makeReviewStateRecord({
      id: "pr-repoA",
      repo: "acme/repo-a",
      prNumber: 1,
    });
    const recordB = makeReviewStateRecord({
      id: "pr-repoB",
      repo: "acme/repo-b",
      prNumber: 1,
    });
    const approveReview = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "",
          }),
        ],
      },
    });
    const untouchedReview = makeReviewData({
      headRefOid: "head-sha",
      reviews: { nodes: [] },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      repos: ["acme/repo-a", "acme/repo-b"],
      pendingRecords: {
        "acme/repo-a": [recordA],
        "acme/repo-b": [recordB],
      },
      reviewResults: {
        "acme/repo-a#1": approveReview,
        "acme/repo-b#1": untouchedReview,
      },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-repoA");
  });

  test("no repos configured — no-op, no list/patch calls", async () => {
    const { deps, patchCalls, listCalls } = makeReviewStateDeps({ repos: [] });

    await reconcileReviewState(deps);

    expect(listCalls).toHaveLength(0);
    expect(patchCalls).toHaveLength(0);
  });

  // ─── scope filtering (PSR-1.3) ────────────────────────────────────────────

  test("a repo present locally but absent from getScopedRepos() is excluded from both the pending and posted scans", async () => {
    const recordInScope = makeReviewStateRecord({
      id: "pr-repoA",
      repo: "acme/repo-a",
      prNumber: 1,
    });
    const recordOutOfScope = makeReviewStateRecord({
      id: "pr-repoB",
      repo: "acme/repo-b",
      prNumber: 1,
    });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [makeReviewNode({ state: "APPROVED" })],
      },
    });
    const { deps, patchCalls, listCalls, listPostedCalls, fetchCalls } =
      makeReviewStateDeps({
        repos: ["acme/repo-a", "acme/repo-b"],
        pendingRecords: {
          "acme/repo-a": [recordInScope],
          "acme/repo-b": [recordOutOfScope],
        },
        postedRecords: {
          "acme/repo-a": [],
          "acme/repo-b": [],
        },
        reviewResults: {
          "acme/repo-a#1": reviewData,
          "acme/repo-b#1": reviewData,
        },
        getScopedRepos: () => ["acme/repo-a"],
      });

    await reconcileReviewState(deps);

    expect(listCalls.map((c) => c.repo)).toEqual(["acme/repo-a"]);
    expect(listPostedCalls.map((c) => c.repo)).toEqual(["acme/repo-a"]);
    expect(fetchCalls).toEqual(["acme/repo-a#1"]);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-repoA");
  });

  test("getScopedRepos() returning an empty array filters out all repos — no-op, no crash", async () => {
    const record = makeReviewStateRecord({ id: "pr-1", prNumber: 1 });
    const { deps, patchCalls, listCalls, listPostedCalls } =
      makeReviewStateDeps({
        repos: ["acme/example-repo"],
        pendingRecords: { "acme/example-repo": [record] },
        getScopedRepos: () => [],
      });

    await reconcileReviewState(deps);

    expect(listCalls).toHaveLength(0);
    expect(listPostedCalls).toHaveLength(0);
    expect(patchCalls).toHaveLength(0);
  });
});

// ─── reconcileReviewState — posted-scan pass (CHU-2.4) ──────────────────────────

describe("reconcileReviewState — posted-scan pass (CHU-2.4)", () => {
  test("#1814 case: posted record, all reviews at a stale commit, no review at current head at all — PATCH back to pending", async () => {
    const record = makeReviewStateRecord({
      id: "pr-1814",
      prNumber: 1814,
    });
    // A new commit landed since the posted verdict; the only review on file
    // targets the prior (now-stale) commit, so nothing at all qualifies at
    // the current head.
    const reviewData = makeReviewData({
      headRefOid: "new-head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "CHANGES_REQUESTED",
            commit: { oid: "stale-sha" },
            body: "Please fix the auth flow.",
          }),
        ],
      },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      postedRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#1814": reviewData },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-1814");
    expect(patchCalls[0].fields).toEqual({ reviewState: "pending" });
  });

  test("posted record with a genuine unresolved finding at the new head — left untouched, no PATCH", async () => {
    const record = makeReviewStateRecord({
      id: "pr-posted-real-finding",
      prNumber: 1815,
    });
    const reviewData = makeReviewData({
      headRefOid: "new-head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "CHANGES_REQUESTED",
            commit: { oid: "new-head-sha" },
            body: "This still breaks the auth flow, please fix.",
          }),
        ],
      },
      reviewThreads: { nodes: [makeReviewThread({ isResolved: false })] },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      postedRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#1815": reviewData },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(0);
  });

  test("posted record with a genuine finding via non-empty body only (threads resolved) at new head — left untouched, no PATCH", async () => {
    const record = makeReviewStateRecord({
      id: "pr-posted-real-finding-body",
      prNumber: 1816,
    });
    const reviewData = makeReviewData({
      headRefOid: "new-head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "COMMENTED",
            commit: { oid: "new-head-sha" },
            body: "Please rename this variable before merging.",
          }),
        ],
      },
      reviewThreads: { nodes: [makeReviewThread({ isResolved: true })] },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      postedRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#1816": reviewData },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(0);
  });

  test("posted record still terminal/clean at head (e.g. still approved) — no PATCH, nothing changed", async () => {
    const record = makeReviewStateRecord({
      id: "pr-posted-still-approved",
      prNumber: 1817,
    });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "LGTM",
          }),
        ],
      },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      postedRecords: { "acme/example-repo": [record] },
      reviewResults: { "acme/example-repo#1817": reviewData },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(0);
  });

  test("actively-claimed posted record is skipped without any GitHub call", async () => {
    const clock = FixedClock(new Date("2026-07-15T12:00:00.000Z"));
    const record = makeReviewStateRecord({
      id: "pr-posted-claimed",
      prNumber: 1818,
      claimedBy: "some-agent",
      // 5 minutes ago — well within the default 65-minute TTL.
      heartbeatAt: "2026-07-15T11:55:00.000Z",
    });
    const { deps, patchCalls, fetchCalls } = makeReviewStateDeps({
      postedRecords: { "acme/example-repo": [record] },
      clock,
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });

  test("posted scan paginates beyond the default page limit", async () => {
    const page1 = Array.from({ length: 2 }, (_, i) =>
      makeReviewStateRecord({ id: `pr-posted-p1-${i}`, prNumber: 300 + i }),
    );
    const page2 = Array.from({ length: 1 }, (_, i) =>
      makeReviewStateRecord({ id: `pr-posted-p2-${i}`, prNumber: 400 + i }),
    );
    const reviewResults: Record<string, PrReviewData> = {};
    for (const r of [...page1, ...page2]) {
      // All still terminal/clean at head — nothing should PATCH, this test
      // only cares about the pagination call shape.
      reviewResults[`acme/example-repo#${r.prNumber}`] = makeReviewData({
        headRefOid: "head-sha",
        reviews: {
          nodes: [
            makeReviewNode({
              state: "APPROVED",
              commit: { oid: "head-sha" },
              body: "",
            }),
          ],
        },
      });
    }

    const { deps, listPostedCalls } = makeReviewStateDeps({
      postedRecords: { "acme/example-repo": [...page1, ...page2] },
      reviewResults,
      pageLimit: 2,
    });

    await reconcileReviewState(deps);

    expect(listPostedCalls).toHaveLength(2);
    expect(listPostedCalls[0]).toMatchObject({
      repo: "acme/example-repo",
      limit: 2,
      cursor: null,
    });
    expect(listPostedCalls[1]).toMatchObject({
      repo: "acme/example-repo",
      limit: 2,
      cursor: "2",
    });
  });

  test("posted-list fetch failure for one repo does not abort the pending scan or other repos' posted scans", async () => {
    const pendingRecord = makeReviewStateRecord({
      id: "pr-pending-ok",
      repo: "acme/repo-a",
      prNumber: 1,
    });
    const postedRecordB = makeReviewStateRecord({
      id: "pr-posted-ok-b",
      repo: "acme/repo-b",
      prNumber: 1,
    });
    const approveReview = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "",
          }),
        ],
      },
    });
    const noReviewAtHead = makeReviewData({
      headRefOid: "new-head-sha",
      reviews: { nodes: [] },
    });

    const deps: PrReviewStateReconcilerDeps = {
      getRepos: () => ["acme/repo-a", "acme/repo-b"],
      getScopedRepos: () => ["acme/repo-a", "acme/repo-b"],
      pageLimit: 50,
      clock: FixedClock(new Date("2026-07-15T12:00:00.000Z")),
      listPendingReviewRecords: async (repo: string) => {
        if (repo === "acme/repo-a") {
          return { items: [pendingRecord], nextCursor: null };
        }
        return { items: [], nextCursor: null };
      },
      listPostedReviewRecords: async (repo: string) => {
        if (repo === "acme/repo-a") {
          throw new Error("task-store GET /prs → 503");
        }
        return { items: [postedRecordB], nextCursor: null };
      },
      patchPrRecord: async () => {},
      fetchPrReviews: async (org: string, repo: string, prNumber: number) => {
        const key = `${org}/${repo}#${prNumber}`;
        if (key === "acme/repo-a#1") return approveReview;
        if (key === "acme/repo-b#1") return noReviewAtHead;
        throw new Error(`no fake review result configured for ${key}`);
      },
      delay: async () => {},
    };
    const patchCalls: ReviewPatchCall[] = [];
    deps.patchPrRecord = async (
      id: string,
      fields: Record<string, unknown>,
    ) => {
      patchCalls.push({ id, fields });
    };

    await reconcileReviewState(deps);

    // repo-a's pending scan still succeeds (approved), and repo-b's posted
    // scan still runs and PATCHes back to pending — the repo-a posted-list
    // failure is isolated to that repo/pass only.
    expect(patchCalls).toHaveLength(2);
    const byId = Object.fromEntries(patchCalls.map((c) => [c.id, c.fields]));
    expect(byId["pr-pending-ok"]).toEqual({ reviewState: "approved" });
    expect(byId["pr-posted-ok-b"]).toEqual({ reviewState: "pending" });
  });

  test("scans multiple repos independently for the posted pass", async () => {
    const recordA = makeReviewStateRecord({
      id: "pr-posted-repoA",
      repo: "acme/repo-a",
      prNumber: 1,
    });
    const recordB = makeReviewStateRecord({
      id: "pr-posted-repoB",
      repo: "acme/repo-b",
      prNumber: 1,
    });
    const noReviewAtHead = makeReviewData({
      headRefOid: "new-head-sha",
      reviews: { nodes: [] },
    });
    const stillApproved = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "",
          }),
        ],
      },
    });
    const { deps, patchCalls } = makeReviewStateDeps({
      repos: ["acme/repo-a", "acme/repo-b"],
      postedRecords: {
        "acme/repo-a": [recordA],
        "acme/repo-b": [recordB],
      },
      reviewResults: {
        "acme/repo-a#1": noReviewAtHead,
        "acme/repo-b#1": stillApproved,
      },
    });

    await reconcileReviewState(deps);

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe("pr-posted-repoA");
    expect(patchCalls[0].fields).toEqual({ reviewState: "pending" });
  });
});

// ─── buildReviewStateProductionDeps ─────────────────────────────────────────────

describe("buildReviewStateProductionDeps", () => {
  const savedEnv = {
    SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS:
      process.env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS,
  };

  beforeEach(() => {
    delete process.env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS;
  });

  afterEach(() => {
    if (savedEnv.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS === undefined) {
      delete process.env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS;
    } else {
      process.env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS =
        savedEnv.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS;
    }
  });

  test("claimTtlMs falls back to the default when the env var is unset", () => {
    const deps = buildReviewStateProductionDeps({
      ghGraphql: <T>() => Promise.resolve({}) as Promise<T>,
      getScopedRepos: () => [],
      // A nonexistent workspace path is fine — resolveAllRepos() just
      // returns [] when workspace/repos/ doesn't exist, and this suite only
      // cares about the claimTtlMs field.
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });

    expect(deps.claimTtlMs).toBe(DEFAULT_CLAIM_TTL_MS);
  });

  test("claimTtlMs reads SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS when set, matching stale-claim-reaper.ts", () => {
    process.env.SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS = "60000";

    const deps = buildReviewStateProductionDeps({
      ghGraphql: <T>() => Promise.resolve({}) as Promise<T>,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });

    expect(deps.claimTtlMs).toBe(60_000);
  });
});

describe("buildProductionDeps — task-store GET /tasks pagination (TCR-1.2)", () => {
  /**
   * Fake fetchFn that simulates the task-store's GET /tasks?status=<status>
   * pagination contract: returns up to `limit` records after the request's
   * `cursor` from a fixed per-status backing array. Records every request's
   * status, limit, and cursor so tests can assert the full paging sequence.
   * `updatedSince` is recorded when present but is never sent by the pr_open
   * list call path (RCB-1.1) — present here only so a caller could assert its
   * absence (`hasUpdatedSince: false`).
   */
  function makeFakeTaskStoreFetch(opts: {
    tasksByStatus: Record<string, PrOpenTaskRecord[]>;
  }): {
    fetchFn: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    calls: Array<{
      status: string;
      limit: number;
      cursor: string | null;
      hasUpdatedSince: boolean;
    }>;
  } {
    const calls: Array<{
      status: string;
      limit: number;
      cursor: string | null;
      hasUpdatedSince: boolean;
    }> = [];
    const fetchFn = async (url: RequestInfo | URL) => {
      const parsed = new URL(String(url));
      const status = parsed.searchParams.get("status") ?? "";
      const limit = Number(parsed.searchParams.get("limit"));
      const cursor = parsed.searchParams.get("cursor");
      expect(parsed.searchParams.has("offset")).toBe(false);
      const hasUpdatedSince = parsed.searchParams.has("updatedSince");
      calls.push({ status, limit, cursor, hasUpdatedSince });
      const all = opts.tasksByStatus[status] ?? [];
      const { items: page, nextCursor } = fakeCursorPage(all, limit, cursor);
      return new Response(JSON.stringify({ tasks: page, nextCursor }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    return { fetchFn, calls };
  }

  const savedTaskStoreEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_URL =
      process.env.SHIPWRIGHT_TASK_STORE_URL;
    savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_TOKEN =
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.test";
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "fake-token";
  });

  afterEach(() => {
    if (savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_URL === undefined) {
      delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    } else {
      process.env.SHIPWRIGHT_TASK_STORE_URL =
        savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_URL;
    }
    if (savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_TOKEN === undefined) {
      delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    } else {
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN =
        savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_TOKEN;
    }
  });

  test("production ghViewPr requests createdAt so the prCreatedAt backfill has a value", async () => {
    const seen: Array<{ args: string[]; owner: string }> = [];
    const deps = buildProductionDeps({
      ghJson: (async (args: string[], owner: string) => {
        seen.push({ args, owner });
        return {
          state: "OPEN",
          mergedAt: null,
          createdAt: "2026-07-01T10:00:00Z",
        };
      }) as never,
      fetchFn: makeFakeTaskStoreFetch({ tasksByStatus: {} }).fetchFn,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });

    const view = await deps.ghViewPr("acme/example-repo", 5);

    expect(view.createdAt).toBe("2026-07-01T10:00:00Z");
    expect(seen).toHaveLength(1);
    expect(seen[0].owner).toBe("acme");
    const jsonIdx = seen[0].args.indexOf("--json");
    expect(seen[0].args[jsonIdx + 1]).toBe("state,mergedAt,createdAt");
  });

  test("listPrOpenTasks issues a single GET when under the page limit — no updatedSince param (RCB-1.1)", async () => {
    const tasks = [{ id: "t1", repo: "acme/example-repo", pr: 1 }];
    const { fetchFn, calls } = makeFakeTaskStoreFetch({
      tasksByStatus: { pr_open: tasks },
    });
    const deps = buildProductionDeps({
      ghJson: () => Promise.reject(new Error("not used in this test")),
      fetchFn,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });

    const result = await deps.listPrOpenTasks(50, null);

    expect(result).toEqual({ items: tasks, nextCursor: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      status: "pr_open",
      limit: 50,
      cursor: null,
      hasUpdatedSince: false,
    });
  });

  /**
   * Fake fetchFn for `listAllTasksForBranch` (BBR-1.1) — simulates the
   * task-store's GET /tasks?repo=<repo>&branch=<branch> pagination contract,
   * mirroring `makeFakeTaskStoreFetch` above but keyed on repo+branch
   * instead of status.
   */
  function makeFakeBranchTaskStoreFetch(opts: {
    tasksByRepoBranch: Record<string, PrOpenTaskRecord[]>;
  }): {
    fetchFn: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    calls: Array<{
      repo: string;
      branch: string;
      limit: number;
      cursor: string | null;
    }>;
  } {
    const calls: Array<{
      repo: string;
      branch: string;
      limit: number;
      cursor: string | null;
    }> = [];
    const fetchFn = async (url: RequestInfo | URL) => {
      const parsed = new URL(String(url));
      const repo = parsed.searchParams.get("repo") ?? "";
      const branch = parsed.searchParams.get("branch") ?? "";
      const limit = Number(parsed.searchParams.get("limit"));
      const cursor = parsed.searchParams.get("cursor");
      expect(parsed.searchParams.has("offset")).toBe(false);
      calls.push({ repo, branch, limit, cursor });
      const all = opts.tasksByRepoBranch[`${repo}#${branch}`] ?? [];
      const { items: page, nextCursor } = fakeCursorPage(all, limit, cursor);
      return new Response(JSON.stringify({ tasks: page, nextCursor }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    return { fetchFn, calls };
  }

  test("listAllTasksForBranch issues a single GET scoped by repo+branch when under the page limit", async () => {
    const tasks = [
      { id: "t1", repo: "acme/example-repo", branch: "feat/bundle" },
      { id: "t2", repo: "acme/example-repo", branch: "feat/bundle" },
    ];
    const { fetchFn, calls } = makeFakeBranchTaskStoreFetch({
      tasksByRepoBranch: { "acme/example-repo#feat/bundle": tasks },
    });
    const deps = buildProductionDeps({
      ghJson: () => Promise.reject(new Error("not used in this test")),
      fetchFn,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });

    const result = await deps.listAllTasksForBranch(
      "acme/example-repo",
      "feat/bundle",
    );

    expect(result).toEqual(tasks);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      repo: "acme/example-repo",
      branch: "feat/bundle",
      limit: 50,
      cursor: null,
    });
  });

  test("listAllTasksForBranch pages past the default 50-row task-store page", async () => {
    const tasks = Array.from({ length: 62 }, (_, i) => ({
      id: `bundle-task-${i}`,
      repo: "acme/example-repo",
      branch: "feat/big-bundle",
    }));
    const { fetchFn, calls } = makeFakeBranchTaskStoreFetch({
      tasksByRepoBranch: { "acme/example-repo#feat/big-bundle": tasks },
    });
    const deps = buildProductionDeps({
      ghJson: () => Promise.reject(new Error("not used in this test")),
      fetchFn,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });

    const result = await deps.listAllTasksForBranch(
      "acme/example-repo",
      "feat/big-bundle",
    );

    expect(result).toHaveLength(62);
    expect(calls).toEqual([
      {
        repo: "acme/example-repo",
        branch: "feat/big-bundle",
        limit: 50,
        cursor: null,
      },
      {
        repo: "acme/example-repo",
        branch: "feat/big-bundle",
        limit: 50,
        cursor: "50",
      },
    ]);
  });

  // ─── RSG-1.2: degraded scope resolution retry ────────────────────────────

  /**
   * Fake fetchFn for `listAllTasksForBranch` (RSG-1.2) — same request shape
   * as `makeFakeBranchTaskStoreFetch` above, but every response also carries
   * a `scopeDegraded` flag (mirroring RSG-1.1's real GET /tasks response
   * shape — `{ tasks, total, scopeDegraded }`, task-store/src/routes/tasks.ts).
   * `degradedForCalls` responses are degraded (scopeDegraded:true, tasks:[]
   * — mirrors the real under-count symptom: the resolver failure forces
   * `repos` to `[]` server-side, which starves the agent-scope OR-union and
   * silently drops pool/bundle-mate tasks from the result) before the
   * response settles into whatever `tasksByRepoBranch` actually holds.
   */
  function makeFakeDegradableBranchTaskStoreFetch(opts: {
    tasksByRepoBranch: Record<string, PrOpenTaskRecord[]>;
    /** How many leading calls return scopeDegraded:true (with an empty tasks page). */
    degradedForCalls: number;
  }): {
    fetchFn: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    calls: Array<{
      repo: string;
      branch: string;
      limit: number;
      cursor: string | null;
    }>;
  } {
    const calls: Array<{
      repo: string;
      branch: string;
      limit: number;
      cursor: string | null;
    }> = [];
    let callCount = 0;
    const fetchFn = async (url: RequestInfo | URL) => {
      const parsed = new URL(String(url));
      const repo = parsed.searchParams.get("repo") ?? "";
      const branch = parsed.searchParams.get("branch") ?? "";
      const limit = Number(parsed.searchParams.get("limit"));
      const cursor = parsed.searchParams.get("cursor");
      expect(parsed.searchParams.has("offset")).toBe(false);
      calls.push({ repo, branch, limit, cursor });
      callCount += 1;
      if (callCount <= opts.degradedForCalls) {
        return new Response(
          JSON.stringify({ tasks: [], total: 0, scopeDegraded: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const all = opts.tasksByRepoBranch[`${repo}#${branch}`] ?? [];
      const { items: page, nextCursor } = fakeCursorPage(all, limit, cursor);
      return new Response(
        JSON.stringify({
          tasks: page,
          nextCursor,
          total: all.length,
          scopeDegraded: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    return { fetchFn, calls };
  }

  test("RSG-1.2: listAllTasksForBranch retries once (bounded delay) then still-degraded — returns SCOPE_DEGRADED without paging further", async () => {
    const tasks = [
      { id: "t1", repo: "acme/example-repo", branch: "feat/bundle" },
      { id: "t2", repo: "acme/example-repo", branch: "feat/bundle" },
    ];
    const { fetchFn, calls } = makeFakeDegradableBranchTaskStoreFetch({
      tasksByRepoBranch: { "acme/example-repo#feat/bundle": tasks },
      // Both the initial call and the single retry come back degraded.
      degradedForCalls: 2,
    });
    const delayCalls: number[] = [];
    const deps = buildProductionDeps({
      ghJson: () => Promise.reject(new Error("not used in this test")),
      fetchFn,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });
    const originalDelay = deps.delay;
    deps.delay = async (ms: number) => {
      delayCalls.push(ms);
      await originalDelay(0); // don't actually wait in the test
    };

    const result = await deps.listAllTasksForBranch(
      "acme/example-repo",
      "feat/bundle",
    );

    expect(result).toBe(SCOPE_DEGRADED);
    // Exactly one retry — the initial call plus one bounded-delay retry, no more.
    expect(calls).toHaveLength(2);
    expect(delayCalls).toHaveLength(1);
    expect(delayCalls[0]).toBeGreaterThan(0);
  });

  test("RSG-1.2: listAllTasksForBranch retries once then recovers — returns the true sibling count, behaving identically to a non-degraded response", async () => {
    const tasks = [
      { id: "t1", repo: "acme/example-repo", branch: "feat/bundle" },
      { id: "t2", repo: "acme/example-repo", branch: "feat/bundle" },
    ];
    const { fetchFn, calls: _calls } = makeFakeDegradableBranchTaskStoreFetch({
      tasksByRepoBranch: { "acme/example-repo#feat/bundle": tasks },
      // Only the initial call is degraded; the retry succeeds.
      degradedForCalls: 1,
    });
    const delayCalls: number[] = [];
    const deps = buildProductionDeps({
      ghJson: () => Promise.reject(new Error("not used in this test")),
      fetchFn,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });
    const originalDelay = deps.delay;
    deps.delay = async (ms: number) => {
      delayCalls.push(ms);
      await originalDelay(0);
    };

    const result = await deps.listAllTasksForBranch(
      "acme/example-repo",
      "feat/bundle",
    );

    expect(result).toEqual(tasks);
    expect(delayCalls).toHaveLength(1);
  });

  test("RSG-1.2: a non-degraded response with 0 or 1 tasks is unaffected — no retry, no delay call", async () => {
    const { fetchFn, calls } = makeFakeDegradableBranchTaskStoreFetch({
      tasksByRepoBranch: { "acme/example-repo#feat/solo": [] },
      degradedForCalls: 0,
    });
    const delayCalls: number[] = [];
    const deps = buildProductionDeps({
      ghJson: () => Promise.reject(new Error("not used in this test")),
      fetchFn,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });
    const originalDelay = deps.delay;
    deps.delay = async (ms: number) => {
      delayCalls.push(ms);
      await originalDelay(0);
    };

    const result = await deps.listAllTasksForBranch(
      "acme/example-repo",
      "feat/solo",
    );

    expect(result).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(delayCalls).toHaveLength(0);
  });
});

describe("reconcilePrState — pr_open task reconciliation pass", () => {
  beforeEach(() => {
    __resetPrOpenTasksCursorForTests();
  });

  test("listPrOpenTasks is called with a plain limit/cursor — no updatedSince anywhere in the call (RCB-1.1)", async () => {
    const { deps, listPrOpenTasksCalls } = makeDeps({
      prOpenTasks: [],
      now: () => "2026-07-19T23:15:00.000Z",
    });

    await reconcilePrState(deps);

    expect(listPrOpenTasksCalls).toHaveLength(1);
    expect(listPrOpenTasksCalls[0]).toEqual({
      limit: 50,
      cursor: null,
    });
  });

  test("pr_open task with merged PR (direct path) is reconciled to merged, using GitHub's mergedAt", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-1",
      repo: "acme/example-repo",
      pr: 42,
    };
    const { deps, taskPatchCalls } = makeDeps({
      prOpenTasks: [task],
      ghResults: {
        "acme/example-repo#42": {
          state: "MERGED",
          mergedAt: "2026-07-10T00:00:00.000Z",
        },
      },
    });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(1);
    expect(taskPatchCalls[0].id).toBe("task-1");
    expect(taskPatchCalls[0].fields.status).toBe("merged");
    expect(taskPatchCalls[0].fields.mergedAt).toBe("2026-07-10T00:00:00.000Z");
    expect(taskPatchCalls[0].fields.pr).toBeUndefined();
  });

  test("pr_open task whose PR has no mergedAt from GitHub falls back to the injected clock", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-2",
      repo: "acme/example-repo",
      pr: 43,
    };
    const { deps, taskPatchCalls } = makeDeps({
      prOpenTasks: [task],
      ghResults: {
        "acme/example-repo#43": { state: "MERGED", mergedAt: null },
      },
      now: () => "2026-07-15T12:00:00.000Z",
    });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(1);
    expect(taskPatchCalls[0].fields.mergedAt).toBe("2026-07-15T12:00:00.000Z");
  });

  test("pr_open task whose PR is still open on GitHub is left untouched — no PATCH", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-3",
      repo: "acme/example-repo",
      pr: 44,
    };
    const { deps, taskPatchCalls, patchCalls } = makeDeps({
      prOpenTasks: [task],
      ghResults: {
        "acme/example-repo#44": { state: "OPEN", mergedAt: null },
      },
    });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(0);
    expect(patchCalls).toHaveLength(0);
  });

  test("task with no pr number is resolved via the branch fallback", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-4",
      repo: "acme/example-repo",
      branch: "feat/sw-x-y",
      startedAt: "2026-07-01T00:00:00.000Z",
    };
    const { deps, taskPatchCalls } = makeDeps({
      prOpenTasks: [task],
      branchResults: {
        "acme/example-repo#feat/sw-x-y": [{ number: 55 }],
      },
    });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(1);
    expect(taskPatchCalls[0].id).toBe("task-4");
    expect(taskPatchCalls[0].fields.status).toBe("merged");
    expect(taskPatchCalls[0].fields.pr).toBe(55);
    expect(taskPatchCalls[0].fields.mergedAt).toBe(FAKE_NOW);
  });

  // ─── bundle-mate guard (BBR-1.1) ─────────────────────────────────────────

  test("BBR-1.1: a pending sibling on a 2-task bundle branch is skipped in the branch-fallback merged path despite a real merged PR on the branch — no status PATCH, no PR-record PATCH, skip logged", async () => {
    const sibling: PrOpenTaskRecord = {
      id: "task-bundle-sibling-merged",
      repo: "acme/example-repo",
      branch: "feat/asa-slack-oauth-ui",
      // startedAt set so this test still exercises the BBR-1.1 headcount
      // guard specifically (RCP-1.1's own startedAt-null skip fires earlier
      // and is covered by its own dedicated test above).
      startedAt: "2026-07-01T00:00:00.000Z",
    };
    const { deps, taskPatchCalls, patchCalls, listAllTasksForBranchCalls } =
      makeDeps({
        prOpenTasks: [sibling],
        branchResults: {
          "acme/example-repo#feat/asa-slack-oauth-ui": [{ number: 501 }],
        },
        tasksForBranch: {
          "acme/example-repo#feat/asa-slack-oauth-ui": [
            { id: "task-bundle-real-work-merged", repo: "acme/example-repo" },
            sibling,
          ],
        },
      });

    const errorSpy: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errorSpy.push(args);
    };

    try {
      await reconcilePrState(deps);
    } finally {
      console.error = originalConsoleError;
    }

    expect(listAllTasksForBranchCalls).toContain(
      "acme/example-repo#feat/asa-slack-oauth-ui",
    );
    // No status:"merged" PATCH on the sibling task.
    expect(taskPatchCalls).toHaveLength(0);
    // No PR-record PATCH either — guarded before both effects.
    expect(patchCalls).toHaveLength(0);
    expect(
      errorSpy.some((args) =>
        args.some(
          (a) =>
            typeof a === "string" && a.includes("task-bundle-sibling-merged"),
        ),
      ),
    ).toBe(true);
  });

  test("RCP-1.1: a single-task branch (BBR-1.1 headcount guard passes) with task.startedAt null is skipped in the branch-fallback merged path — no PATCH, no ghListMergedPrsForBranch call, distinct skip logged", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-never-started-merged",
      repo: "acme/example-repo",
      branch: "feat/never-started",
      startedAt: null,
    };
    const { deps, taskPatchCalls, patchCalls } = makeDeps({
      prOpenTasks: [task],
      branchResults: {
        "acme/example-repo#feat/never-started": [{ number: 700 }],
      },
      // Deliberately NOT overriding tasksForBranch — makeDeps's default
      // single-element stand-in means the BBR-1.1 headcount guard alone
      // would pass (only one task shares this branch).
    });

    const ghListMergedPrsForBranchCalls: string[] = [];
    const originalGhListMergedPrsForBranch = deps.ghListMergedPrsForBranch;
    deps.ghListMergedPrsForBranch = async (repo: string, branch: string) => {
      ghListMergedPrsForBranchCalls.push(`${repo}#${branch}`);
      return await originalGhListMergedPrsForBranch(repo, branch);
    };

    const errorSpy: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errorSpy.push(args);
    };

    try {
      await reconcilePrState(deps);
    } finally {
      console.error = originalConsoleError;
    }

    // No GitHub call at all — the startedAt-null check must happen before
    // ghListMergedPrsForBranch is ever invoked.
    expect(ghListMergedPrsForBranchCalls).toHaveLength(0);
    expect(taskPatchCalls).toHaveLength(0);
    expect(patchCalls).toHaveLength(0);
    // Distinct from the BBR-1.1 "N tasks share this branch" message — must
    // mention this specific task and that it was never started.
    expect(
      errorSpy.some((args) =>
        args.some(
          (a) =>
            typeof a === "string" &&
            a.includes("task-never-started-merged") &&
            a.includes("startedAt"),
        ),
      ),
    ).toBe(true);
    // Must NOT be the BBR-1.1 bundle-mate message (which mentions "share branch").
    expect(
      errorSpy.some((args) =>
        args.some((a) => typeof a === "string" && a.includes("share branch")),
      ),
    ).toBe(false);
  });

  // ─── RSG-1.2: degraded scope resolution guard ────────────────────────────

  test("RSG-1.2: listAllTasksForBranch signals SCOPE_DEGRADED (still degraded after retry) — branch-fallback merge heal is skipped with a distinct log message, not the 'N tasks share this branch' message", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-degraded-branch-fallback",
      repo: "acme/example-repo",
      branch: "feat/asa-slack-oauth-ui",
      // startedAt set so this test exercises the RSG-1.2 degraded-scope
      // guard specifically (RCP-1.1's own startedAt-null skip fires earlier
      // and is covered by its own dedicated test above).
      startedAt: "2026-07-01T00:00:00.000Z",
    };
    const { deps, taskPatchCalls, patchCalls, listAllTasksForBranchCalls } =
      makeDeps({
        prOpenTasks: [task],
        branchResults: {
          "acme/example-repo#feat/asa-slack-oauth-ui": [{ number: 501 }],
        },
        tasksForBranch: {
          "acme/example-repo#feat/asa-slack-oauth-ui": SCOPE_DEGRADED,
        },
      });

    const errorSpy: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errorSpy.push(args);
    };

    try {
      await reconcilePrState(deps);
    } finally {
      console.error = originalConsoleError;
    }

    expect(listAllTasksForBranchCalls).toContain(
      "acme/example-repo#feat/asa-slack-oauth-ui",
    );
    // No status:"merged" PATCH and no PR-record PATCH — same effective
    // outcome as the >1-sibling case above.
    expect(taskPatchCalls).toHaveLength(0);
    expect(patchCalls).toHaveLength(0);
    // The skip must be logged, but with a message distinguishable from the
    // existing "N tasks share this branch" wording — this asserts the
    // degraded-scope message mentions the task and does NOT claim a
    // confirmed sibling count via the "share branch" phrasing.
    const degradedLog = errorSpy.find((args) =>
      args.some(
        (a) =>
          typeof a === "string" && a.includes("task-degraded-branch-fallback"),
      ),
    );
    expect(degradedLog).toBeDefined();
    expect(
      degradedLog?.some((a) => typeof a === "string" && /degraded/i.test(a)),
    ).toBe(true);
    expect(
      degradedLog?.some(
        (a) => typeof a === "string" && a.includes("share branch"),
      ),
    ).toBe(false);
  });

  test("RSG-1.2: listAllTasksForBranch recovers on retry (non-degraded, true single-task count) — branch-fallback merge heal proceeds normally", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-recovered-branch-fallback",
      repo: "acme/example-repo",
      branch: "feat/asa-slack-oauth-ui-recovered",
      // startedAt set so this test exercises the RSG-1.2 recovery path
      // specifically, not RCP-1.1's own startedAt-null skip.
      startedAt: "2026-07-01T00:00:00.000Z",
    };
    const { deps, taskPatchCalls, patchCalls } = makeDeps({
      prOpenTasks: [task],
      branchResults: {
        "acme/example-repo#feat/asa-slack-oauth-ui-recovered": [
          { number: 502 },
        ],
      },
      // Only the sibling itself is returned — a real, non-degraded single-task
      // branch (as if the first call had been degraded and a retry recovered
      // to reveal the true count) — the heal must proceed exactly as the
      // pre-existing single-task-stand-in default behaves.
      tasksForBranch: {
        "acme/example-repo#feat/asa-slack-oauth-ui-recovered": [task],
      },
    });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(1);
    expect(taskPatchCalls[0].id).toBe("task-recovered-branch-fallback");
    expect(taskPatchCalls[0].fields.status).toBe("merged");
    expect(taskPatchCalls[0].fields.pr).toBe(502);
    // PTL-3.1: the pr_open merge pass no longer PATCHes the PullRequest
    // record at all (the taskId backfill is gone with the column).
    expect(patchCalls).toHaveLength(0);
  });

  // ─── RDG-1.1: bundle-mate + startedAt guard on the DIRECT path ───────────

  test("RDG-1.1: a task.pr-set task on a 2-task bundle branch with startedAt null is skipped in the direct path despite GitHub confirming MERGED — no status PATCH, no PR-record PATCH, skip logged", async () => {
    const sibling: PrOpenTaskRecord = {
      id: "task-direct-bundle-sibling",
      repo: "acme/example-repo",
      pr: 601,
      branch: "feat/rdg-bundle-branch",
      startedAt: null,
    };
    const { deps, taskPatchCalls, patchCalls, listAllTasksForBranchCalls } =
      makeDeps({
        prOpenTasks: [sibling],
        ghResults: {
          "acme/example-repo#601": {
            state: "MERGED",
            mergedAt: "2026-07-10T00:00:00.000Z",
          },
        },
        tasksForBranch: {
          "acme/example-repo#feat/rdg-bundle-branch": [
            { id: "task-direct-bundle-real-work", repo: "acme/example-repo" },
            sibling,
          ],
        },
      });

    const errorSpy: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errorSpy.push(args);
    };

    try {
      await reconcilePrState(deps);
    } finally {
      console.error = originalConsoleError;
    }

    expect(listAllTasksForBranchCalls).toContain(
      "acme/example-repo#feat/rdg-bundle-branch",
    );
    // No status:"merged" PATCH on the sibling task.
    expect(taskPatchCalls).toHaveLength(0);
    // No PR-record PATCH either — guarded before both effects.
    expect(patchCalls).toHaveLength(0);
    expect(
      errorSpy.some((args) =>
        args.some(
          (a) =>
            typeof a === "string" && a.includes("task-direct-bundle-sibling"),
        ),
      ),
    ).toBe(true);
  });

  test("RDG-1.1: a task.pr-set task on a 2-task bundle branch with startedAt SET advances to merged as before (direct path)", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-direct-bundle-started",
      repo: "acme/example-repo",
      pr: 602,
      branch: "feat/rdg-bundle-branch-started",
      startedAt: "2026-07-01T00:00:00.000Z",
    };
    const { deps, taskPatchCalls, patchCalls } = makeDeps({
      prOpenTasks: [task],
      ghResults: {
        "acme/example-repo#602": {
          state: "MERGED",
          mergedAt: "2026-07-10T00:00:00.000Z",
        },
      },
      tasksForBranch: {
        "acme/example-repo#feat/rdg-bundle-branch-started": [
          { id: "task-direct-bundle-real-work-2", repo: "acme/example-repo" },
          task,
        ],
      },
    });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(1);
    expect(taskPatchCalls[0].id).toBe("task-direct-bundle-started");
    expect(taskPatchCalls[0].fields.status).toBe("merged");
    expect(taskPatchCalls[0].fields.mergedAt).toBe("2026-07-10T00:00:00.000Z");
    // PTL-3.1: the pr_open merge pass no longer PATCHes the PullRequest
    // record at all (the taskId backfill is gone with the column).
    expect(patchCalls).toHaveLength(0);
  });

  test("RDG-1.1 regression guard: a solo-branch task.pr-set task with startedAt null still advances to merged (direct path unchanged for the common case)", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-direct-solo-not-started",
      repo: "acme/example-repo",
      pr: 603,
      branch: "feat/rdg-solo-branch",
      startedAt: null,
    };
    // Deliberately NOT overriding tasksForBranch — makeDeps's default
    // single-element stand-in means this branch has exactly one task-store
    // record sharing it, so the new guard must not fire.
    const { deps, taskPatchCalls, patchCalls } = makeDeps({
      prOpenTasks: [task],
      ghResults: {
        "acme/example-repo#603": {
          state: "MERGED",
          mergedAt: "2026-07-10T00:00:00.000Z",
        },
      },
    });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(1);
    expect(taskPatchCalls[0].id).toBe("task-direct-solo-not-started");
    expect(taskPatchCalls[0].fields.status).toBe("merged");
    // PTL-3.1: the pr_open merge pass no longer PATCHes the PullRequest
    // record at all (the taskId backfill is gone with the column).
    expect(patchCalls).toHaveLength(0);
  });

  test("RDG-1.1 regression guard: a task.pr-set task with no branch set still advances to merged regardless of startedAt (direct path unchanged)", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-direct-no-branch",
      repo: "acme/example-repo",
      pr: 604,
      startedAt: null,
    };
    const { deps, taskPatchCalls, patchCalls, listAllTasksForBranchCalls } =
      makeDeps({
        prOpenTasks: [task],
        ghResults: {
          "acme/example-repo#604": {
            state: "MERGED",
            mergedAt: "2026-07-10T00:00:00.000Z",
          },
        },
      });

    await reconcilePrState(deps);

    // No branch set — listAllTasksForBranch must never be called.
    expect(listAllTasksForBranchCalls).toHaveLength(0);
    expect(taskPatchCalls).toHaveLength(1);
    expect(taskPatchCalls[0].id).toBe("task-direct-no-branch");
    expect(taskPatchCalls[0].fields.status).toBe("merged");
    // PTL-3.1: the pr_open merge pass no longer PATCHes the PullRequest
    // record at all (the taskId backfill is gone with the column).
    expect(patchCalls).toHaveLength(0);
  });

  test("task with no pr AND no branch is skipped — no PATCH, no throw", async () => {
    const task: PrOpenTaskRecord = { id: "task-5", repo: "acme/example-repo" };
    const { deps, taskPatchCalls } = makeDeps({ prOpenTasks: [task] });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(0);
  });

  test("PTL-3.1: a confirmed merge advances the task but never PATCHes the PullRequest record (backfill removed)", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-6",
      repo: "acme/example-repo",
      pr: 60,
    };
    const { deps, taskPatchCalls, patchCalls } = makeDeps({
      prOpenTasks: [task],
      ghResults: {
        "acme/example-repo#60": {
          state: "MERGED",
          mergedAt: "2026-07-10T00:00:00.000Z",
        },
      },
    });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(1);
    expect(taskPatchCalls[0].id).toBe("task-6");
    expect(taskPatchCalls[0].fields.status).toBe("merged");
    expect(patchCalls).toHaveLength(0);
  });

  test("a lookup failure for one pr_open task does not abort reconciliation of the others in the batch", async () => {
    const taskA: PrOpenTaskRecord = {
      id: "task-8",
      repo: "acme/example-repo",
      pr: 70,
    };
    const taskB: PrOpenTaskRecord = {
      id: "task-9",
      repo: "acme/example-repo",
      pr: 71,
    };
    const { deps, taskPatchCalls } = makeDeps({
      prOpenTasks: [taskA, taskB],
      ghResults: {
        "acme/example-repo#70": new Error("gh pr view failed: rate limited"),
        "acme/example-repo#71": {
          state: "MERGED",
          mergedAt: "2026-07-10T00:00:00.000Z",
        },
      },
    });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(1);
    expect(taskPatchCalls[0].id).toBe("task-9");
  });

  test("task.repo without a slash and no configured repos is skipped defensively — no throw", async () => {
    const task: PrOpenTaskRecord = {
      id: "task-10",
      repo: "example-repo",
      pr: 80,
    };
    const { deps, taskPatchCalls } = makeDeps({
      repos: [],
      prOpenTasks: [task],
    });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(0);
  });

  test("listPrOpenTasks paginates within a single batch — scans a second page starting at the cursor", async () => {
    const page1 = Array.from({ length: 2 }, (_, i) => ({
      id: `task-p1-${i}`,
      repo: "acme/example-repo",
      pr: 100 + i,
    }));
    const page2: PrOpenTaskRecord[] = [
      { id: "task-p2-0", repo: "acme/example-repo", pr: 200 },
    ];
    const ghResults: Record<string, GhPrView> = {};
    for (const t of [...page1, ...page2]) {
      ghResults[`acme/example-repo#${t.pr}`] = {
        state: "OPEN",
        mergedAt: null,
      };
    }

    const { deps, listPrOpenTasksCalls } = makeDeps({
      prOpenTasks: [...page1, ...page2],
      ghResults,
      pageLimit: 2,
    });

    await reconcilePrState(deps);

    // Two pages fetched: the first (nextCursor "2"), then the cursor-"2" page
    // (nextCursor null) — no updatedSince anywhere (RCB-1.1).
    expect(listPrOpenTasksCalls).toHaveLength(2);
    expect(listPrOpenTasksCalls[0]).toEqual({ limit: 2, cursor: null });
    expect(listPrOpenTasksCalls[1]).toEqual({ limit: 2, cursor: "2" });
  });

  // ─── batch + rotating cursor (RCB-1.1) ─────────────────────────────────────

  test("a pr_open list smaller than BATCH_SIZE is fully covered in a single reconcilePrOpenTasks() call — no wraparound", async () => {
    const tasks = Array.from({ length: 3 }, (_, i) => ({
      id: `task-small-${i}`,
      repo: "acme/example-repo",
      pr: 300 + i,
    }));
    const ghResults: Record<string, GhPrView> = {};
    for (const t of tasks) {
      ghResults[`acme/example-repo#${t.pr}`] = {
        state: "OPEN",
        mergedAt: null,
      };
    }
    const { deps, listPrOpenTasksCalls } = makeDeps({
      prOpenTasks: tasks,
      ghResults,
    });

    await reconcilePrOpenTasks(deps);

    // One page (well under both DEFAULT_PAGE_LIMIT=50 and BATCH_SIZE=200) —
    // a null nextCursor ends pagination, and the stored cursor resets to the
    // start of the list.
    expect(listPrOpenTasksCalls).toEqual([{ limit: 50, cursor: null }]);

    // A second call starts again from the beginning — confirms the stored
    // cursor reset to null rather than continuing past the end of the list.
    await reconcilePrOpenTasks(deps);
    expect(listPrOpenTasksCalls).toEqual([
      { limit: 50, cursor: null },
      { limit: 50, cursor: null },
    ]);
  });

  test("a pr_open list larger than BATCH_SIZE is split across two reconcilePrOpenTasks() calls — the stored cursor resumes where the batch stopped", async () => {
    const totalTasks = 225; // > RECONCILER_PR_OPEN_TASK_BATCH_SIZE default of 200
    const tasks = Array.from({ length: totalTasks }, (_, i) => ({
      id: `task-big-${i}`,
      repo: "acme/example-repo",
      pr: 1000 + i,
    }));
    const ghResults: Record<string, GhPrView> = {};
    for (const t of tasks) {
      ghResults[`acme/example-repo#${t.pr}`] = {
        state: "OPEN",
        mergedAt: null,
      };
    }
    const { deps, listPrOpenTasksCalls } = makeDeps({
      prOpenTasks: tasks,
      ghResults,
    });

    await reconcilePrOpenTasks(deps);

    // First call fetches exactly BATCH_SIZE=200 tasks, paginated in
    // DEFAULT_PAGE_LIMIT=50 chunks following nextCursor from the start.
    expect(listPrOpenTasksCalls).toEqual([
      { limit: 50, cursor: null },
      { limit: 50, cursor: "50" },
      { limit: 50, cursor: "100" },
      { limit: 50, cursor: "150" },
    ]);

    listPrOpenTasksCalls.length = 0;

    await reconcilePrOpenTasks(deps);

    // Second call picks up where the first left off (stored cursor "200"),
    // fetching the remaining 25 tasks in a single page whose nextCursor is null.
    expect(listPrOpenTasksCalls).toEqual([{ limit: 50, cursor: "200" }]);
  });

  test("cursor resets to the start once nextCursor is null, so the next call restarts from the beginning", async () => {
    const totalTasks = 220; // > BATCH_SIZE (200), so the whole list needs 2 calls
    const tasks = Array.from({ length: totalTasks }, (_, i) => ({
      id: `task-wrap-${i}`,
      repo: "acme/example-repo",
      pr: 2000 + i,
    }));
    const ghResults: Record<string, GhPrView> = {};
    for (const t of tasks) {
      ghResults[`acme/example-repo#${t.pr}`] = {
        state: "OPEN",
        mergedAt: null,
      };
    }
    const { deps, listPrOpenTasksCalls } = makeDeps({
      prOpenTasks: tasks,
      ghResults,
    });

    // 1st call: from the start -> fetches 200 (BATCH_SIZE), stores cursor "200".
    await reconcilePrOpenTasks(deps);
    listPrOpenTasksCalls.length = 0;

    // 2nd call: cursor "200" -> only 20 tasks remain and nextCursor is null
    // (end of list reached before the batch filled), so the stored cursor
    // resets for the call after this one.
    await reconcilePrOpenTasks(deps);
    expect(listPrOpenTasksCalls).toEqual([{ limit: 50, cursor: "200" }]);
    listPrOpenTasksCalls.length = 0;

    // 3rd call: stored cursor was reset — starts over from the beginning.
    await reconcilePrOpenTasks(deps);
    expect(listPrOpenTasksCalls[0]).toEqual({ limit: 50, cursor: null });
  });

  test("rotation stores the last opaque nextCursor string and resumes from it; a failed fetch leaves it unchanged", async () => {
    const received: Array<string | null> = [];
    // Opaque, non-numeric cursors: the code must never parse or do arithmetic on them.
    const script: Record<string, { n: number; next: string | null }> = {
      start: { n: 50, next: "tok-a" },
      "tok-a": { n: 50, next: "tok-b" },
      "tok-b": { n: 50, next: "tok-c" },
      "tok-c": { n: 50, next: "tok-d" },
      "tok-d": { n: 10, next: null },
    };
    let failNext = false;
    const { deps } = makeDeps({ prOpenTasks: [] });
    deps.listPrOpenTasks = async (_limit, cursor) => {
      received.push(cursor);
      if (failNext) throw new Error("boom");
      const step = script[cursor ?? "start"];
      return {
        items: Array.from({ length: step.n }, (_, i) => ({
          id: `t-${cursor}-${i}`,
          repo: "acme/example-repo",
          pr: undefined,
        })) as unknown as PrOpenTaskRecord[],
        nextCursor: step.next,
      };
    };

    await reconcilePrOpenTasks(deps); // 4 pages = BATCH_SIZE, stops with "tok-d" stored
    expect(received).toEqual([null, "tok-a", "tok-b", "tok-c"]);

    received.length = 0;
    failNext = true;
    await reconcilePrOpenTasks(deps).catch(() => {});
    expect(received).toEqual(["tok-d"]); // resumed from the stored cursor
    failNext = false;

    received.length = 0;
    await reconcilePrOpenTasks(deps); // failure did not advance: still "tok-d"; ends at null
    expect(received).toEqual(["tok-d"]);

    received.length = 0;
    await reconcilePrOpenTasks(deps); // wrapped: starts over
    expect(received[0]).toBeNull();
  });

  // ─── scope filtering (PSR-1.3) ─────────────────────────────────────────────

  test("a pr_open task whose resolveTaskRepo() is out of scope is skipped with zero gh calls, while an in-scope task in the same batch still reconciles", async () => {
    const taskInScope: PrOpenTaskRecord = {
      id: "task-in-scope",
      repo: "acme/repo-a",
      pr: 1,
    };
    const taskOutOfScope: PrOpenTaskRecord = {
      id: "task-out-of-scope",
      repo: "acme/repo-b",
      pr: 2,
    };
    const ghCalls: string[] = [];
    const { deps, taskPatchCalls, patchCalls } = makeDeps({
      repos: ["acme/repo-a", "acme/repo-b"],
      prOpenTasks: [taskInScope, taskOutOfScope],
      ghResults: {
        "acme/repo-a#1": {
          state: "MERGED",
          mergedAt: "2026-07-14T00:00:00.000Z",
        },
        "acme/repo-b#2": {
          state: "MERGED",
          mergedAt: "2026-07-14T00:00:00.000Z",
        },
      },
      getScopedRepos: () => ["acme/repo-a"],
    });
    const originalGhViewPr = deps.ghViewPr;
    deps.ghViewPr = async (repo: string, prNumber: number) => {
      ghCalls.push(`${repo}#${prNumber}`);
      return await originalGhViewPr(repo, prNumber);
    };

    await reconcilePrState(deps);

    expect(ghCalls).toEqual(["acme/repo-a#1"]);
    expect(taskPatchCalls).toHaveLength(1);
    expect(taskPatchCalls[0].id).toBe("task-in-scope");
    expect(patchCalls).toHaveLength(0);
  });
});

// ─── gh-call throttling (PSR-1.2) ──────────────────────────────────────────────

describe("reconcile delay throttling (PSR-1.2)", () => {
  test("reconcilePrState invokes deps.delay once per record, scaling with batch size", async () => {
    const records = Array.from({ length: 25 }, (_, i) =>
      makeRecord({ id: `pr-throttle-${i}`, prNumber: i + 1 }),
    );
    const ghResults: Record<string, GhPrView> = {};
    for (const record of records) {
      ghResults[`acme/example-repo#${record.prNumber}`] = {
        state: "OPEN",
        mergedAt: null,
      };
    }
    const { deps, delayCalls } = makeDeps({
      openRecords: { "acme/example-repo": records },
      ghResults,
    });

    await reconcilePrState(deps);

    // one delay call per record iteration, none skipped or doubled
    expect(delayCalls).toHaveLength(25);
    expect(delayCalls.every((ms) => ms > 0)).toBe(true);
  });

  test("reconcileReviewState invokes deps.delay once per record across both the pending and posted passes", async () => {
    const pending = Array.from({ length: 20 }, (_, i) =>
      makeReviewStateRecord({ id: `pr-pending-${i}`, prNumber: i + 1 }),
    );
    const posted = Array.from({ length: 5 }, (_, i) =>
      makeReviewStateRecord({ id: `pr-posted-${i}`, prNumber: 100 + i }),
    );
    const reviewResults: Record<string, PrReviewData> = {};
    for (const record of [...pending, ...posted]) {
      reviewResults[`acme/example-repo#${record.prNumber}`] = makeReviewData({
        headRefOid: "head-sha",
        reviews: {
          nodes: [
            makeReviewNode({ state: "COMMENTED", commit: { oid: "head-sha" } }),
          ],
        },
        reviewThreads: { nodes: [makeReviewThread({ isResolved: true })] },
      });
    }
    const { deps, delayCalls } = makeReviewStateDeps({
      pendingRecords: { "acme/example-repo": pending },
      postedRecords: { "acme/example-repo": posted },
      reviewResults,
    });

    await reconcileReviewState(deps);

    // 20 from the pending-scan pass + 5 from the posted-scan pass
    expect(delayCalls).toHaveLength(25);
  });
});

// ─── updatedSince filtering (PSR-1.1) ───────────────────────────────────────────

describe("buildProductionDeps — updatedSince filtering (PSR-1.1 / RPS-1.1)", () => {
  /**
   * Fake fetchFn for GET /prs?... that records every request's full query
   * params, mirroring `makeFakeTaskStoreFetch`'s pattern above but for the
   * PR-record list endpoint instead of /tasks.
   */
  function makeFakePrsFetch(): {
    fetchFn: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    calls: Array<Record<string, string>>;
  } {
    const calls: Array<Record<string, string>> = [];
    const fetchFn = async (url: RequestInfo | URL) => {
      const parsed = new URL(String(url));
      calls.push(Object.fromEntries(parsed.searchParams.entries()));
      return new Response(
        JSON.stringify({ prs: [], total: 0, limit: 50, cursor: null }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    return { fetchFn, calls };
  }

  /** Same GET /tasks fake as the TCR-1.2 suite above, but records full params (including updatedSince). */
  function makeFakeTasksFetch(): {
    fetchFn: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    calls: Array<Record<string, string>>;
  } {
    const calls: Array<Record<string, string>> = [];
    const fetchFn = async (url: RequestInfo | URL) => {
      const parsed = new URL(String(url));
      calls.push(Object.fromEntries(parsed.searchParams.entries()));
      return new Response(JSON.stringify({ tasks: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    return { fetchFn, calls };
  }

  const savedTaskStoreEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_URL =
      process.env.SHIPWRIGHT_TASK_STORE_URL;
    savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_TOKEN =
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.test";
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "fake-token";
  });

  afterEach(() => {
    if (savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_URL === undefined) {
      delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    } else {
      process.env.SHIPWRIGHT_TASK_STORE_URL =
        savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_URL;
    }
    if (savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_TOKEN === undefined) {
      delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    } else {
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN =
        savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_TOKEN;
    }
  });

  test("listOpenPrRecords omits updatedSince from the querystring entirely when not passed (RPS-1.1)", async () => {
    const { fetchFn, calls } = makeFakePrsFetch();
    const deps = buildProductionDeps({
      ghJson: () => Promise.reject(new Error("not used in this test")),
      fetchFn,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });

    await deps.listOpenPrRecords("acme/example-repo", 50, null);

    expect(calls).toHaveLength(1);
    expect(calls[0].updatedSince).toBeUndefined();
    expect("updatedSince" in calls[0]).toBe(false);
  });

  test("listOpenPrRecords still includes updatedSince when explicitly passed — param kept optional, not removed (RPS-1.1)", async () => {
    const { fetchFn, calls } = makeFakePrsFetch();
    const deps = buildProductionDeps({
      ghJson: () => Promise.reject(new Error("not used in this test")),
      fetchFn,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });

    await deps.listOpenPrRecords(
      "acme/example-repo",
      50,
      null,
      "2026-07-19T17:00:00.000Z",
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].updatedSince).toBe("2026-07-19T17:00:00.000Z");
  });

  test("listTasksByStatus (backing listPrOpenTasks) never sends an updatedSince param (RCB-1.1)", async () => {
    const { fetchFn, calls } = makeFakeTasksFetch();
    const deps = buildProductionDeps({
      ghJson: () => Promise.reject(new Error("not used in this test")),
      fetchFn,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });

    await deps.listPrOpenTasks(50, null);

    expect(calls.length).toBeGreaterThanOrEqual(1); // pr_open
    for (const call of calls) {
      expect(call.updatedSince).toBeUndefined();
    }
  });
});

describe("buildReviewStateProductionDeps — fetchPrReviews owner hint", () => {
  test("passes the queried repo's owner to ghGraphql", async () => {
    let seenOwner: string | undefined;
    const deps = buildReviewStateProductionDeps({
      ghGraphql: async <T>(_query: string, owner: string) => {
        seenOwner = owner;
        return { data: { repository: { pullRequest: {} } } } as T;
      },
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });

    await deps.fetchPrReviews("acme", "widgets", 42);

    expect(seenOwner).toBe("acme");
  });
});

describe("buildReviewStateProductionDeps — updatedSince filtering (PSR-1.1)", () => {
  function makeFakePrsFetch(): {
    fetchFn: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    calls: Array<Record<string, string>>;
  } {
    const calls: Array<Record<string, string>> = [];
    const fetchFn = async (url: RequestInfo | URL) => {
      const parsed = new URL(String(url));
      calls.push(Object.fromEntries(parsed.searchParams.entries()));
      return new Response(
        JSON.stringify({ prs: [], total: 0, limit: 50, cursor: null }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    return { fetchFn, calls };
  }

  const savedTaskStoreEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_URL =
      process.env.SHIPWRIGHT_TASK_STORE_URL;
    savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_TOKEN =
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.test";
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "fake-token";
  });

  afterEach(() => {
    if (savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_URL === undefined) {
      delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    } else {
      process.env.SHIPWRIGHT_TASK_STORE_URL =
        savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_URL;
    }
    if (savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_TOKEN === undefined) {
      delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    } else {
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN =
        savedTaskStoreEnv.SHIPWRIGHT_TASK_STORE_TOKEN;
    }
  });

  test("listPendingReviewRecords passes updatedSince computed as now-6h via the injected clock", async () => {
    const { fetchFn, calls } = makeFakePrsFetch();
    const clock = FixedClock(new Date("2026-07-19T23:00:00.000Z"));
    const deps = buildReviewStateProductionDeps({
      ghGraphql: <T>() => Promise.resolve({}) as Promise<T>,
      fetchFn,
      clock,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });
    const updatedSince = new Date(
      clock.now().getTime() - 6 * 60 * 60 * 1000,
    ).toISOString();

    await deps.listPendingReviewRecords(
      "acme/example-repo",
      50,
      null,
      updatedSince,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].updatedSince).toBe("2026-07-19T17:00:00.000Z");
    expect(calls[0].reviewState).toBe("pending");
  });

  test("listPostedReviewRecords does NOT receive an updatedSince param — CHU-2.4's healing pass must scan records regardless of age", async () => {
    const { fetchFn, calls } = makeFakePrsFetch();
    const clock = FixedClock(new Date("2026-07-19T23:00:00.000Z"));
    const deps = buildReviewStateProductionDeps({
      ghGraphql: <T>() => Promise.resolve({}) as Promise<T>,
      fetchFn,
      clock,
      getScopedRepos: () => [],
      workspacePath: "/nonexistent/workspace-for-unit-test",
    });

    await deps.listPostedReviewRecords("acme/example-repo", 50, null);

    expect(calls).toHaveLength(1);
    expect(calls[0].updatedSince).toBeUndefined();
    expect(calls[0].reviewState).toBe("posted");
  });
});

// ─── RCO-1.5: per-pass summary logging ─────────────────────────────────────

/**
 * Captures console.log calls for the duration of `fn`, restoring the
 * original afterward (including on throw) — mirrors this file's existing
 * console.error-capture pattern used throughout (see e.g. the RCP-1.1/RSG-1.2
 * tests above), just for console.log instead, since the summary line is
 * logged via console.log (a normal-operation summary, not a failure).
 */
async function captureConsoleLog(fn: () => Promise<void>): Promise<string[][]> {
  const logSpy: string[][] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    logSpy.push(args.map((a) => (typeof a === "string" ? a : String(a))));
  };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return logSpy;
}

/** Finds the captured summary log line matching `prefix` + `label` (e.g. `"[pr-state-reconciler]"` + `"pass summary"`). */
function findSummaryLine(
  logs: string[][],
  prefix: string,
  label: string,
): string[] | undefined {
  return logs.find((args) =>
    args.some((a) => a.includes(prefix) && a.includes(label)),
  );
}

describe("reconcilePrState — per-pass summary logging (RCO-1.5)", () => {
  test("mixed outcomes (patched, no-op, per-record error) — one summary line with correct counts", async () => {
    const patchedRecord = makeRecord({ id: "pr-patched", prNumber: 1 });
    const noopRecord = makeRecord({ id: "pr-noop", prNumber: 2 });
    const erroredRecord = makeRecord({ id: "pr-erroring", prNumber: 3 });
    const { deps } = makeDeps({
      openRecords: {
        "acme/example-repo": [patchedRecord, noopRecord, erroredRecord],
      },
      ghResults: {
        "acme/example-repo#1": {
          state: "MERGED",
          mergedAt: "2026-07-14T00:00:00.000Z",
        },
        "acme/example-repo#2": { state: "OPEN", mergedAt: null },
        "acme/example-repo#3": new Error("gh lookup failed"),
      },
    });

    const errOriginal = console.error;
    console.error = () => {};
    let logs: string[][];
    try {
      logs = await captureConsoleLog(() => reconcilePrState(deps));
    } finally {
      console.error = errOriginal;
    }

    const summaryLine = findSummaryLine(
      logs,
      "[pr-state-reconciler]",
      "pass summary",
    );
    expect(summaryLine).toBeDefined();
    const text = summaryLine?.join(" ") ?? "";
    expect(text).toContain("evaluated=3");
    expect(text).toContain("patched=1");
    expect(text).toContain("skippedClaimed=0");
    expect(text).toContain("errored=1");
  });

  test("zero records found — summary line still emitted with all-zero counts", async () => {
    const { deps } = makeDeps({ openRecords: {} });

    const logs = await captureConsoleLog(() => reconcilePrState(deps));

    const summaryLine = findSummaryLine(
      logs,
      "[pr-state-reconciler]",
      "pass summary",
    );
    expect(summaryLine).toBeDefined();
    const text = summaryLine?.join(" ") ?? "";
    expect(text).toContain("evaluated=0");
    expect(text).toContain("patched=0");
    expect(text).toContain("skippedClaimed=0");
    expect(text).toContain("errored=0");
  });

  test("every repo's list call fails — summary line reflects zero-evaluated with the failure counted into errored", async () => {
    const { deps } = makeDeps({
      repos: ["acme/repo-a", "acme/repo-b"],
      getScopedRepos: () => ["acme/repo-a", "acme/repo-b"],
    });
    deps.listOpenPrRecords = async () => {
      throw new Error("task-store unreachable");
    };

    const errOriginal = console.error;
    console.error = () => {};
    let logs: string[][];
    try {
      logs = await captureConsoleLog(() => reconcilePrState(deps));
    } finally {
      console.error = errOriginal;
    }

    const summaryLine = findSummaryLine(
      logs,
      "[pr-state-reconciler]",
      "pass summary",
    );
    expect(summaryLine).toBeDefined();
    const text = summaryLine?.join(" ") ?? "";
    expect(text).toContain("evaluated=0");
    expect(text).toContain("patched=0");
    expect(text).toContain("errored=2");
  });
});

describe("reconcileReviewState — per-pass summary logging (RCO-1.5)", () => {
  test("pending scan: mixed outcomes (patched, skipped-claimed, errored) get their own summary line", async () => {
    const clock = FixedClock(new Date("2026-07-15T12:00:00.000Z"));
    const patchedRecord = makeReviewStateRecord({
      id: "pr-pending-patched",
      prNumber: 1,
    });
    const claimedRecord = makeReviewStateRecord({
      id: "pr-pending-claimed",
      prNumber: 2,
      claimedBy: "some-agent",
      heartbeatAt: "2026-07-15T11:55:00.000Z", // fresh — within TTL
    });
    const erroredRecord = makeReviewStateRecord({
      id: "pr-pending-erroring",
      prNumber: 3,
    });
    const reviewData = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "LGTM",
          }),
        ],
      },
    });
    const { deps } = makeReviewStateDeps({
      pendingRecords: {
        "acme/example-repo": [patchedRecord, claimedRecord, erroredRecord],
      },
      reviewResults: {
        "acme/example-repo#1": reviewData,
        "acme/example-repo#3": new Error("gh fetch failed"),
      },
      clock,
    });

    const errOriginal = console.error;
    console.error = () => {};
    let logs: string[][];
    try {
      logs = await captureConsoleLog(() => reconcileReviewState(deps));
    } finally {
      console.error = errOriginal;
    }

    const summaryLine = findSummaryLine(
      logs,
      "[pr-state-reconciler:review]",
      "pending scan summary",
    );
    expect(summaryLine).toBeDefined();
    const text = summaryLine?.join(" ") ?? "";
    expect(text).toContain("evaluated=3");
    expect(text).toContain("patched=1");
    expect(text).toContain("skippedClaimed=1");
    expect(text).toContain("errored=1");
  });

  test("posted scan: mixed outcomes (patched, skipped-claimed, errored) get their own summary line, distinct from the pending scan's", async () => {
    const clock = FixedClock(new Date("2026-07-15T12:00:00.000Z"));
    const patchedRecord = makeReviewStateRecord({
      id: "pr-posted-patched",
      prNumber: 1814,
    });
    const claimedRecord = makeReviewStateRecord({
      id: "pr-posted-claimed",
      prNumber: 1818,
      claimedBy: "some-agent",
      heartbeatAt: "2026-07-15T11:55:00.000Z", // fresh — within TTL
    });
    const erroredRecord = makeReviewStateRecord({
      id: "pr-posted-erroring",
      prNumber: 1819,
    });
    // Stale-commit-only review — nothing at current head — heals to pending.
    const staleReviewData = makeReviewData({
      headRefOid: "new-head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "CHANGES_REQUESTED",
            commit: { oid: "stale-sha" },
            body: "Please fix.",
          }),
        ],
      },
    });
    const { deps } = makeReviewStateDeps({
      postedRecords: {
        "acme/example-repo": [patchedRecord, claimedRecord, erroredRecord],
      },
      reviewResults: {
        "acme/example-repo#1814": staleReviewData,
        "acme/example-repo#1819": new Error("gh fetch failed"),
      },
      clock,
    });

    const errOriginal = console.error;
    console.error = () => {};
    let logs: string[][];
    try {
      logs = await captureConsoleLog(() => reconcileReviewState(deps));
    } finally {
      console.error = errOriginal;
    }

    const summaryLine = findSummaryLine(
      logs,
      "[pr-state-reconciler:review]",
      "posted scan summary",
    );
    expect(summaryLine).toBeDefined();
    const text = summaryLine?.join(" ") ?? "";
    expect(text).toContain("evaluated=3");
    expect(text).toContain("patched=1");
    expect(text).toContain("skippedClaimed=1");
    expect(text).toContain("errored=1");

    // The pending scan's own (separate) summary line must also be present,
    // scoped to zero records (no pendingRecords configured in this test).
    const pendingSummary = findSummaryLine(
      logs,
      "[pr-state-reconciler:review]",
      "pending scan summary",
    );
    expect(pendingSummary).toBeDefined();
    const pendingText = pendingSummary?.join(" ") ?? "";
    expect(pendingText).toContain("evaluated=0");
  });

  test("zero records in both scans — both summary lines still emitted with all-zero counts", async () => {
    const { deps } = makeReviewStateDeps({
      pendingRecords: {},
      postedRecords: {},
    });

    const logs = await captureConsoleLog(() => reconcileReviewState(deps));

    const pendingSummary = findSummaryLine(
      logs,
      "[pr-state-reconciler:review]",
      "pending scan summary",
    );
    const postedSummary = findSummaryLine(
      logs,
      "[pr-state-reconciler:review]",
      "posted scan summary",
    );
    expect(pendingSummary).toBeDefined();
    expect(postedSummary).toBeDefined();
    for (const summary of [pendingSummary, postedSummary]) {
      const text = summary?.join(" ") ?? "";
      expect(text).toContain("evaluated=0");
      expect(text).toContain("patched=0");
      expect(text).toContain("skippedClaimed=0");
      expect(text).toContain("errored=0");
    }
  });

  test("every repo's list call fails in both scans — summary lines reflect zero-evaluated with the failures counted into errored", async () => {
    const { deps } = makeReviewStateDeps({
      repos: ["acme/repo-a", "acme/repo-b"],
      getScopedRepos: () => ["acme/repo-a", "acme/repo-b"],
    });
    deps.listPendingReviewRecords = async () => {
      throw new Error("task-store unreachable");
    };
    deps.listPostedReviewRecords = async () => {
      throw new Error("task-store unreachable");
    };

    const errOriginal = console.error;
    console.error = () => {};
    let logs: string[][];
    try {
      logs = await captureConsoleLog(() => reconcileReviewState(deps));
    } finally {
      console.error = errOriginal;
    }

    const pendingSummary = findSummaryLine(
      logs,
      "[pr-state-reconciler:review]",
      "pending scan summary",
    );
    const postedSummary = findSummaryLine(
      logs,
      "[pr-state-reconciler:review]",
      "posted scan summary",
    );
    expect(pendingSummary).toBeDefined();
    expect(postedSummary).toBeDefined();
    for (const summary of [pendingSummary, postedSummary]) {
      const text = summary?.join(" ") ?? "";
      expect(text).toContain("evaluated=0");
      expect(text).toContain("patched=0");
      expect(text).toContain("errored=2");
    }
  });
});

// ─── getRepos() is re-read per call (LRR-1.3) ──────────────────────────────────

describe("buildProductionDeps / buildReviewStateProductionDeps — getRepos() sees post-build clones (LRR-1.3)", () => {
  let workspacePath: string;

  beforeEach(() => {
    workspacePath = mkdtempSync(join(tmpdir(), "lrr-1-3-"));
  });

  afterEach(() => {
    rmSync(workspacePath, { recursive: true, force: true });
  });

  /** Create workspace/repos/<name>/.git/config with an origin remote. */
  function cloneRepo(name: string, orgRepo: string): void {
    const gitDir = join(workspacePath, "repos", name, ".git");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(
      join(gitDir, "config"),
      `[remote "origin"]\n\turl = https://github.com/${orgRepo}.git\n`,
    );
  }

  test("buildProductionDeps: a clone created after build is visible and reconciled", async () => {
    const deps = buildProductionDeps({
      ghJson: <T>() => Promise.resolve({}) as Promise<T>,
      getScopedRepos: () => ["acme/late-clone"],
      workspacePath,
    });
    expect(deps.getRepos()).toEqual([]);

    cloneRepo("late-clone", "acme/late-clone");
    expect(deps.getRepos()).toEqual(["acme/late-clone"]);

    const listed: string[] = [];
    deps.listOpenPrRecords = async (repo: string) => {
      listed.push(repo);
      return { items: [], nextCursor: null };
    };
    await reconcilePrState(deps);
    expect(listed).toContain("acme/late-clone");
  });

  test("buildReviewStateProductionDeps: a clone created after build is visible and reconciled", async () => {
    const deps = buildReviewStateProductionDeps({
      ghGraphql: <T>() => Promise.resolve({}) as Promise<T>,
      getScopedRepos: () => ["acme/late-clone"],
      workspacePath,
    });
    expect(deps.getRepos()).toEqual([]);

    cloneRepo("late-clone", "acme/late-clone");
    expect(deps.getRepos()).toEqual(["acme/late-clone"]);

    const listed: string[] = [];
    deps.listPendingReviewRecords = async (repo: string) => {
      listed.push(repo);
      return { items: [], nextCursor: null };
    };
    deps.listPostedReviewRecords = async () => ({
      items: [],
      nextCursor: null,
    });
    await reconcileReviewState(deps);
    expect(listed).toContain("acme/late-clone");
  });
});

describe("reconcilePrState — commits at merge", () => {
  const repo = "acme/example-repo";
  const open = makeRecord({ id: "pr-1", prNumber: 1 });

  test("open record observed merged gains commitsAtMerge from the PR's reported total", async () => {
    const { deps, patchCalls } = makeDeps({
      openRecords: { [repo]: [open] },
      ghResults: {
        [`${repo}#1`]: {
          state: "MERGED",
          mergedAt: "2026-08-11T00:00:00.000Z",
        },
      },
      commitCounts: { [`${repo}#1`]: 312 },
    });
    await reconcilePrState(deps);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.fields.commitsAtMerge).toBe(312);
    expect(patchCalls[0]?.fields.state).toBe("merged");
  });

  test("open record observed closed also gains commitsAtMerge", async () => {
    const { deps, patchCalls } = makeDeps({
      openRecords: { [repo]: [open] },
      ghResults: { [`${repo}#1`]: { state: "CLOSED", mergedAt: null } },
      commitCounts: { [`${repo}#1`]: 2 },
    });
    await reconcilePrState(deps);
    expect(patchCalls[0]?.fields.commitsAtMerge).toBe(2);
    expect(patchCalls[0]?.fields.state).toBe("closed");
  });

  test("agent-merged record with null count is backfilled in the second pass", async () => {
    const merged = makeRecord({
      id: "pr-2",
      prNumber: 2,
      state: "merged",
      commitsAtMerge: null,
    });
    const { deps, patchCalls, mergedListCalls } = makeDeps({
      mergedRecords: { [repo]: [merged] },
      commitCounts: { [`${repo}#2`]: 4 },
    });
    await reconcilePrState(deps);
    expect(patchCalls).toEqual([{ id: "pr-2", fields: { commitsAtMerge: 4 } }]);
    // window is derived from the injected clock, 48h back
    expect(mergedListCalls[0]?.updatedSince).toBe(
      new Date(Date.parse(FAKE_NOW) - 48 * 60 * 60 * 1000).toISOString(),
    );
  });

  test("already-counted record is not fetched or patched again", async () => {
    const counted = makeRecord({
      id: "pr-3",
      prNumber: 3,
      state: "merged",
      commitsAtMerge: 7,
    });
    const { deps, patchCalls, commitCountCalls } = makeDeps({
      mergedRecords: { [repo]: [counted] },
    });
    await reconcilePrState(deps);
    expect(commitCountCalls).toEqual([]);
    expect(patchCalls).toEqual([]);
  });

  test("backfill pages through merged records", async () => {
    const recs = [1, 2, 3].map((n) =>
      makeRecord({ id: `m-${n}`, prNumber: n, state: "merged" }),
    );
    const { deps, patchCalls } = makeDeps({
      pageLimit: 2,
      mergedRecords: { [repo]: recs },
      commitCounts: {
        [`${repo}#1`]: 1,
        [`${repo}#2`]: 2,
        [`${repo}#3`]: 3,
      },
    });
    await reconcilePrState(deps);
    expect(patchCalls.map((c) => c.id)).toEqual(["m-1", "m-2", "m-3"]);
  });

  test("failed fetch on an open->merged heal leaves the field unwritten and still heals state", async () => {
    const { deps, patchCalls } = makeDeps({
      openRecords: { [repo]: [open] },
      ghResults: {
        [`${repo}#1`]: {
          state: "MERGED",
          mergedAt: "2026-08-11T00:00:00.000Z",
        },
      },
      commitCounts: { [`${repo}#1`]: new Error("boom") },
    });
    await reconcilePrState(deps);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.fields.state).toBe("merged");
    expect("commitsAtMerge" in (patchCalls[0]?.fields ?? {})).toBe(false);
  });

  test("failed fetch in the backfill pass writes nothing (never 0) and does not fail the pass", async () => {
    const merged = [
      makeRecord({ id: "a", prNumber: 5, state: "merged" }),
      makeRecord({ id: "b", prNumber: 6, state: "merged" }),
    ];
    const { deps, patchCalls } = makeDeps({
      mergedRecords: { [repo]: merged },
      commitCounts: {
        [`${repo}#5`]: new Error("rate limited"),
        [`${repo}#6`]: 9,
      },
    });
    await reconcilePrState(deps);
    expect(patchCalls).toEqual([{ id: "b", fields: { commitsAtMerge: 9 } }]);
  });

  test("recently merged record still gets its review-pass id derived, even when already counted", async () => {
    const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const merged = makeRecord({
      id: "pr-9",
      prNumber: 9,
      state: "merged",
      commitsAtMerge: 3,
    });
    const { deps, patchCalls } = makeDeps({
      mergedRecords: { [repo]: [merged] },
    });
    const puts: Array<[string, string, string]> = [];
    deps.reviewPassIds = {
      getCurrentUser: async () => "the-agent",
      listPasses: async () => [
        { passKey: `commit:${sha}`, githubReviewId: null },
      ],
      ghListReviews: async () => [
        {
          id: 77,
          state: "APPROVED",
          user: { login: "the-agent", type: "User" },
          commit_id: sha,
        },
      ],
      putGithubReviewId: async (prId, passKey, reviewId) => {
        puts.push([prId, passKey, reviewId]);
      },
    };
    await reconcilePrState(deps);
    expect(puts).toEqual([["pr-9", `commit:${sha}`, "77"]]);
    // counts already present: the count path stays a no-op
    expect(patchCalls).toEqual([]);
  });
});

describe("count at open (quality recording 9.1)", () => {
  const key = "acme/example-repo#1";
  const open = { state: "OPEN", mergedAt: null } as const;

  test("open shipwright record with null count: writes commitsAtOpen only", async () => {
    const { deps, patchCalls } = makeDeps({
      openRecords: {
        "acme/example-repo": [
          makeRecord({ origin: "shipwright", commitsAtOpen: null }),
        ],
      },
      ghResults: { [key]: open },
      openCounts: { [key]: 2 },
    });
    await reconcilePrState(deps);
    expect(patchCalls).toEqual([{ id: "pr-1", fields: { commitsAtOpen: 2 } }]);
  });

  test("already counted: no fetch, no patch (first write wins, including 0)", async () => {
    const { deps, patchCalls, openCountCalls } = makeDeps({
      openRecords: {
        "acme/example-repo": [
          makeRecord({ origin: "shipwright", commitsAtOpen: 0 }),
        ],
      },
      ghResults: { [key]: open },
      openCounts: { [key]: 5 },
    });
    await reconcilePrState(deps);
    expect(openCountCalls).toEqual([]);
    expect(patchCalls).toEqual([]);
  });

  test("non-shipwright origin: untouched", async () => {
    const { deps, patchCalls, openCountCalls } = makeDeps({
      openRecords: {
        "acme/example-repo": [
          makeRecord({ origin: "human" }),
          makeRecord({ id: "pr-2", prNumber: 2, origin: null }),
        ],
      },
      ghResults: { [key]: open, "acme/example-repo#2": open },
      openCounts: { [key]: 1, "acme/example-repo#2": 1 },
    });
    await reconcilePrState(deps);
    expect(openCountCalls).toEqual([]);
    expect(patchCalls).toEqual([]);
  });

  test("fetch failure: stays null (no patch), pass continues to next record", async () => {
    const { deps, patchCalls } = makeDeps({
      openRecords: {
        "acme/example-repo": [
          makeRecord({ origin: "shipwright" }),
          makeRecord({ id: "pr-2", prNumber: 2, origin: "shipwright" }),
        ],
      },
      ghResults: { [key]: open, "acme/example-repo#2": open },
      openCounts: { [key]: new Error("boom"), "acme/example-repo#2": 3 },
    });
    await reconcilePrState(deps);
    expect(patchCalls).toEqual([{ id: "pr-2", fields: { commitsAtOpen: 3 } }]);
  });

  test("found merged in the same visit: count rides the merged patch", async () => {
    const { deps, patchCalls } = makeDeps({
      openRecords: {
        "acme/example-repo": [makeRecord({ origin: "shipwright" })],
      },
      ghResults: {
        [key]: { state: "MERGED", mergedAt: "2026-08-11T00:00:00.000Z" },
      },
      commitCounts: { [key]: 4 },
      openCounts: { [key]: 2 },
    });
    await reconcilePrState(deps);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].fields.state).toBe("merged");
    expect(patchCalls[0].fields.commitsAtOpen).toBe(2);
    expect(patchCalls[0].fields.commitsAtMerge).toBe(4);
  });

  test("merged record with null count: backfill writes commitsAtOpen; merge count untouched when present", async () => {
    const { deps, patchCalls, commitCountCalls } = makeDeps({
      mergedRecords: {
        "acme/example-repo": [
          makeRecord({
            state: "merged",
            origin: "shipwright",
            commitsAtMerge: 4,
            commitsAtOpen: null,
          }),
          makeRecord({
            id: "pr-2",
            prNumber: 2,
            state: "merged",
            origin: "human",
            commitsAtMerge: 4,
          }),
          makeRecord({
            id: "pr-3",
            prNumber: 3,
            state: "merged",
            origin: "shipwright",
            commitsAtMerge: 4,
            commitsAtOpen: 1,
          }),
        ],
      },
      openCounts: { [key]: 2 },
    });
    await reconcilePrState(deps);
    expect(commitCountCalls).toEqual([]);
    expect(patchCalls).toEqual([{ id: "pr-1", fields: { commitsAtOpen: 2 } }]);
  });

  test("merged record: failed open fetch leaves null and the pass survives", async () => {
    const { deps, patchCalls } = makeDeps({
      mergedRecords: {
        "acme/example-repo": [
          makeRecord({
            state: "merged",
            origin: "shipwright",
            commitsAtMerge: 4,
          }),
        ],
      },
      openCounts: { [key]: new Error("rate limited") },
    });
    await reconcilePrState(deps);
    expect(patchCalls).toEqual([]);
  });
});

describe("derivePrTelemetry hook", () => {
  const key = "acme/example-repo#1";

  test("shipwright record with no count: returns commitsAtOpen", async () => {
    const { deps, openCountCalls } = makeDeps({ openCounts: { [key]: 2 } });
    const fields = await derivePrTelemetry(
      deps,
      makeRecord({ origin: "shipwright", commitsAtOpen: null }),
    );
    expect(fields).toEqual({ commitsAtOpen: 2 });
    expect(openCountCalls).toHaveLength(1);
  });

  test("first write wins: an existing count (including 0) makes no call", async () => {
    const { deps, openCountCalls } = makeDeps({ openCounts: { [key]: 5 } });
    const fields = await derivePrTelemetry(
      deps,
      makeRecord({ origin: "shipwright", commitsAtOpen: 0 }),
    );
    expect(fields).toEqual({});
    expect(openCountCalls).toEqual([]);
  });

  test("non-shipwright origin: no call, no fields", async () => {
    const { deps, openCountCalls } = makeDeps({ openCounts: { [key]: 1 } });
    expect(
      await derivePrTelemetry(deps, makeRecord({ origin: "human" })),
    ).toEqual({});
    expect(await derivePrTelemetry(deps, makeRecord({ origin: null }))).toEqual(
      {},
    );
    expect(openCountCalls).toEqual([]);
  });

  test("fetch failure leaves the field absent, never 0", async () => {
    const { deps } = makeDeps({ openCounts: { [key]: new Error("boom") } });
    const fields = await derivePrTelemetry(
      deps,
      makeRecord({ origin: "shipwright" }),
    );
    expect(fields).toEqual({});
    expect("commitsAtOpen" in fields).toBe(false);
  });

  test("merged PR's single PATCH carries both counts", async () => {
    const { deps, patchCalls } = makeDeps({
      openRecords: {
        "acme/example-repo": [makeRecord({ origin: "shipwright" })],
      },
      ghResults: {
        [key]: { state: "MERGED", mergedAt: "2026-08-11T00:00:00.000Z" },
      },
      commitCounts: { [key]: 4 },
      openCounts: { [key]: 2 },
    });
    await reconcilePrState(deps);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].fields).toMatchObject({
      state: "merged",
      commitsAtOpen: 2,
      commitsAtMerge: 4,
    });
  });
});

describe("prCreatedAt backfill for a task that already has pr", () => {
  const REPO = "acme/example-repo";
  const CREATED = "2026-07-01T10:00:00Z";
  const run = async (
    task: PrOpenTaskRecord,
    gh: GhPrView,
    opts: { patchError?: boolean; failBackfillOnly?: boolean } = {},
  ) => {
    const { deps, taskPatchCalls } = makeDeps({
      prOpenTasks: [task],
      ghResults: { [`${REPO}#${task.pr}`]: gh },
    });
    if (opts.patchError) {
      deps.updateTaskStatus = async () => {
        throw new Error("task-store down");
      };
    }
    if (opts.failBackfillOnly) {
      // Fails only the prCreatedAt-only PATCH; the merge PATCH goes through.
      const record = deps.updateTaskStatus;
      deps.updateTaskStatus = async (id, fields) => {
        if ("prCreatedAt" in fields && !("status" in fields)) {
          throw new Error("task-store down");
        }
        return record(id, fields);
      };
    }
    await reconcilePrOpenTasks(deps);
    return taskPatchCalls;
  };
  const base = (o: Partial<PrOpenTaskRecord> = {}): PrOpenTaskRecord => ({
    id: "t-bf",
    repo: REPO,
    pr: 900,
    ...o,
  });

  test("an open PR with a null task prCreatedAt gets GitHub's created_at, with no status change", async () => {
    const calls = await run(base(), {
      state: "OPEN",
      mergedAt: null,
      createdAt: CREATED,
    });
    expect(calls).toEqual([{ id: "t-bf", fields: { prCreatedAt: CREATED } }]);
  });

  test("an existing prCreatedAt is never overwritten", async () => {
    const calls = await run(base({ prCreatedAt: "2026-06-30T00:00:00Z" }), {
      state: "OPEN",
      mergedAt: null,
      createdAt: CREATED,
    });
    expect(calls).toEqual([]);
  });

  test("a bundled task (shared branch) is backfilled too, since nothing is linked", async () => {
    const calls = await run(base({ branch: "feat/bundle" }), {
      state: "OPEN",
      mergedAt: null,
      createdAt: CREATED,
    });
    expect(calls).toEqual([{ id: "t-bf", fields: { prCreatedAt: CREATED } }]);
  });

  test("no createdAt from GitHub -> no PATCH", async () => {
    const calls = await run(base(), { state: "OPEN", mergedAt: null });
    expect(calls).toEqual([]);
  });

  test("a failed backfill is logged and does not abort the merge heal", async () => {
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const calls = await run(
        base(),
        {
          state: "MERGED",
          mergedAt: "2026-07-02T00:00:00Z",
          createdAt: CREATED,
        },
        { failBackfillOnly: true },
      );
      // Only the merge PATCH landed: the backfill threw and was contained.
      expect(calls).toEqual([
        {
          id: "t-bf",
          fields: { status: "merged", mergedAt: "2026-07-02T00:00:00Z" },
        },
      ]);
      // The inner handler logged it (the outer per-task catch logs a
      // different message and would have skipped the merge PATCH).
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).toContain(
        "prCreatedAt backfill failed for task t-bf",
      );
    } finally {
      spy.mockRestore();
    }
  });

  test("a merged PR is backfilled and then still merged", async () => {
    const calls = await run(base(), {
      state: "MERGED",
      mergedAt: "2026-07-02T00:00:00Z",
      createdAt: CREATED,
    });
    expect(calls.map((c) => Object.keys(c.fields).sort())).toEqual([
      ["prCreatedAt"],
      ["mergedAt", "status"],
    ]);
  });
});

describe("deriveTaskPrLink (server-derived PR link)", () => {
  const REPO = "acme/example-repo";
  const BRANCH = "feat/x";
  const KEY = `${REPO}#${BRANCH}`;
  const OPEN = [{ number: 77, createdAt: "2026-07-01T10:00:00Z" }];
  const task = (o: Partial<PrOpenTaskRecord> = {}): PrOpenTaskRecord => ({
    id: "t1",
    repo: REPO,
    branch: BRANCH,
    pr: undefined,
    ...o,
  });

  test("links pr and prCreatedAt from the single open PR, without a status change", async () => {
    const { deps, taskPatchCalls } = makeDeps({
      openPrsForBranch: { [KEY]: OPEN },
    });
    await deriveTaskPrLink(deps, task());
    expect(taskPatchCalls).toEqual([
      { id: "t1", fields: { pr: 77, prCreatedAt: "2026-07-01T10:00:00Z" } },
    ]);
    expect("status" in taskPatchCalls[0].fields).toBe(false);
  });

  test("bundle branch is a no-op", async () => {
    const { deps, taskPatchCalls } = makeDeps({
      openPrsForBranch: { [KEY]: OPEN },
      tasksForBranch: {
        [KEY]: [
          { id: "t1", repo: REPO, branch: BRANCH },
          { id: "t2", repo: REPO, branch: BRANCH },
        ],
      },
    });
    await deriveTaskPrLink(deps, task());
    expect(taskPatchCalls).toHaveLength(0);
  });

  test("degraded scope is a no-op", async () => {
    const { deps, taskPatchCalls } = makeDeps({
      openPrsForBranch: { [KEY]: OPEN },
      tasksForBranch: { [KEY]: SCOPE_DEGRADED },
    });
    await deriveTaskPrLink(deps, task());
    expect(taskPatchCalls).toHaveLength(0);
  });

  test("no open PR and multiple open PRs are no-ops", async () => {
    const none = makeDeps();
    await deriveTaskPrLink(none.deps, task());
    expect(none.taskPatchCalls).toHaveLength(0);
    const many = makeDeps({
      openPrsForBranch: {
        [KEY]: [...OPEN, { number: 78, createdAt: "2026-07-02T00:00:00Z" }],
      },
    });
    await deriveTaskPrLink(many.deps, task());
    expect(many.taskPatchCalls).toHaveLength(0);
  });

  test("a task that already has pr is never overwritten (no lookups)", async () => {
    const { deps, taskPatchCalls, listAllTasksForBranchCalls } = makeDeps({
      openPrsForBranch: { [KEY]: OPEN },
    });
    await deriveTaskPrLink(deps, task({ pr: 5 }));
    expect(taskPatchCalls).toHaveLength(0);
    expect(listAllTasksForBranchCalls).toHaveLength(0);
  });

  test("a task with no branch is a no-op", async () => {
    const { deps, taskPatchCalls } = makeDeps({
      openPrsForBranch: { [KEY]: OPEN },
    });
    await deriveTaskPrLink(deps, task({ branch: undefined }));
    expect(taskPatchCalls).toHaveLength(0);
  });

  test("reconcilePrState tick links an in_progress task: pr and prCreatedAt become non-null", async () => {
    __resetPrOpenTasksCursorForTests();
    const { deps, taskPatchCalls } = makeDeps({
      inProgressTasks: [task()],
      openPrsForBranch: { [KEY]: OPEN },
    });
    await reconcilePrState(deps);
    expect(taskPatchCalls).toHaveLength(1);
    const f = taskPatchCalls[0].fields;
    expect(f.pr).toBe(77);
    expect(f.prCreatedAt).not.toBeNull();
    expect("status" in f).toBe(false);
  });

  test("reconcilePrState tick links a pr_open task with pr null", async () => {
    __resetPrOpenTasksCursorForTests();
    const { deps, taskPatchCalls } = makeDeps({
      prOpenTasks: [task({ startedAt: null })],
      openPrsForBranch: { [KEY]: OPEN },
    });
    await reconcilePrState(deps);
    expect(taskPatchCalls.map((c) => c.fields)).toContainEqual({
      pr: 77,
      prCreatedAt: "2026-07-01T10:00:00Z",
    });
  });

  test("a PR-link lookup that throws for one pr_open task does not stop merge healing for the next", async () => {
    __resetPrOpenTasksCursorForTests();
    const { deps, taskPatchCalls } = makeDeps({
      prOpenTasks: [
        task({ id: "t-throws", startedAt: null }),
        { id: "t-merged", repo: REPO, pr: 42 },
      ],
      openPrsForBranch: { [KEY]: new Error("gh pr list exploded") },
      ghResults: {
        [`${REPO}#42`]: {
          state: "MERGED",
          mergedAt: "2026-07-10T00:00:00.000Z",
        },
      },
    });

    await reconcilePrState(deps);

    expect(taskPatchCalls).toHaveLength(1);
    expect(taskPatchCalls[0].id).toBe("t-merged");
    expect(taskPatchCalls[0].fields.status).toBe("merged");
    expect(taskPatchCalls[0].fields.mergedAt).toBe("2026-07-10T00:00:00.000Z");
  });

  test("an in_progress task in an out-of-scope repo gets no gh call and no PATCH", async () => {
    __resetPrOpenTasksCursorForTests();
    const OUT_REPO = "acme/out-of-scope";
    const { deps, taskPatchCalls, listAllTasksForBranchCalls } = makeDeps({
      repos: [REPO, OUT_REPO],
      getScopedRepos: () => [REPO],
      inProgressTasks: [task({ id: "t-out", repo: OUT_REPO })],
      openPrsForBranch: { [`${OUT_REPO}#${BRANCH}`]: OPEN },
    });
    const ghCalls: string[] = [];
    const originalGhListOpenPrsForBranch = deps.ghListOpenPrsForBranch;
    deps.ghListOpenPrsForBranch = async (repo: string, branch: string) => {
      ghCalls.push(`${repo}#${branch}`);
      return await originalGhListOpenPrsForBranch(repo, branch);
    };

    await reconcilePrState(deps);

    expect(ghCalls).toHaveLength(0);
    expect(listAllTasksForBranchCalls).toHaveLength(0);
    expect(taskPatchCalls).toHaveLength(0);
  });
});
