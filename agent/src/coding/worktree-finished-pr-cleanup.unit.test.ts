import { describe, expect, test } from "bun:test";
import { FixedClock } from "@app-vitals/agent-runtime/clock";
import {
  cleanupFinishedPrWorktrees,
  WORKTREE_QUIET_PERIOD_MS,
  type WorktreeFinishedPrCleanupDeps,
  type WorktreePrInfo,
} from "./worktree-finished-pr-cleanup.ts";

const NOW = new Date("2026-12-08T12:00:00.000Z");
const OLD = NOW.getTime() - WORKTREE_QUIET_PERIOD_MS - 1000;
const FRESH = NOW.getTime() - 60_000;

function pr(
  number: number,
  state: WorktreePrInfo["state"],
  headRefName: string,
  isCrossRepository = false,
): WorktreePrInfo {
  return {
    number,
    state,
    headRefName,
    headRefOid: `sha${number}`,
    isCrossRepository,
  };
}

function setup(opts: {
  dirs: Record<string, number>;
  prs: WorktreePrInfo[];
  enabled?: boolean;
  repos?: string[];
  removeResult?: (
    dir: string,
  ) => Promise<{ removed: boolean; reason?: string }>;
  listPrs?: (repo: string) => Promise<WorktreePrInfo[]>;
}) {
  const removed: Array<{
    dirName: string;
    prHeadSha: string;
    repoDir: string;
  }> = [];
  const listPrsCalls: string[] = [];
  const deps: WorktreeFinishedPrCleanupDeps = {
    getScopedRepos: () => opts.repos ?? ["acme/app"],
    isEnabled: async () => opts.enabled ?? true,
    clock: FixedClock(NOW),
    listWorktreeDirs: () => Object.keys(opts.dirs),
    lastChangeMs: (d) => opts.dirs[d] ?? null,
    listPrs: async (repo) => {
      listPrsCalls.push(repo);
      return opts.listPrs ? opts.listPrs(repo) : opts.prs;
    },
    repoDir: (s) => `/ws/repos/${s}`,
    removeWorktree: async (a) => {
      removed.push(a);
      return opts.removeResult
        ? opts.removeResult(a.dirName)
        : { removed: true };
    },
  };
  return { deps, removed, listPrsCalls };
}

describe("cleanupFinishedPrWorktrees", () => {
  test("removes merged and closed PR worktrees (branch and detached-named) after 24h", async () => {
    const { deps, removed } = setup({
      dirs: { "app-feat-a": OLD, "app-fix-b": OLD, "app-detached-c": OLD },
      prs: [
        pr(1, "MERGED", "feat/a"),
        pr(2, "CLOSED", "fix/b"),
        pr(3, "MERGED", "detached-c"),
      ],
    });
    const s = await cleanupFinishedPrWorktrees(deps);
    expect(removed.map((r) => r.dirName).sort()).toEqual([
      "app-detached-c",
      "app-feat-a",
      "app-fix-b",
    ]);
    expect(removed.find((r) => r.dirName === "app-feat-a")?.prHeadSha).toBe(
      "sha1",
    );
    expect(removed[0].repoDir).toBe("/ws/repos/app");
    expect(s.removed).toBe(3);
  });

  test("keeps worktrees changed within 24h", async () => {
    const { deps, removed, listPrsCalls } = setup({
      dirs: { "app-feat-a": FRESH },
      prs: [pr(1, "MERGED", "feat/a")],
    });
    await cleanupFinishedPrWorktrees(deps);
    expect(removed).toEqual([]);
    expect(listPrsCalls).toEqual([]); // no GitHub lookup without candidates
  });

  test("keeps open-PR, no-PR, and open+merged same-branch worktrees", async () => {
    const { deps, removed } = setup({
      dirs: { "app-open": OLD, "app-nopr": OLD, "app-both": OLD },
      prs: [
        pr(1, "OPEN", "open"),
        pr(2, "MERGED", "both"),
        pr(3, "OPEN", "both"),
      ],
    });
    await cleanupFinishedPrWorktrees(deps);
    expect(removed).toEqual([]);
  });

  test("ignores cross-repository (fork) PRs when matching worktree dirs", async () => {
    const { deps, removed } = setup({
      dirs: { "app-main": OLD, "app-feat-a": OLD },
      prs: [
        pr(1, "MERGED", "main", true),
        pr(2, "CLOSED", "feat/a", true),
        pr(3, "MERGED", "feat/a"),
      ],
    });
    const s = await cleanupFinishedPrWorktrees(deps);
    expect(removed.map((r) => r.dirName)).toEqual(["app-feat-a"]);
    expect(removed[0].prHeadSha).toBe("sha3");
    expect(s.removed).toBe(1);
  });

  test("honors the cleanupMergedWorktrees policy", async () => {
    const { deps, removed, listPrsCalls } = setup({
      enabled: false,
      dirs: { "app-feat-a": OLD },
      prs: [pr(1, "MERGED", "feat/a")],
    });
    await cleanupFinishedPrWorktrees(deps);
    expect(removed).toEqual([]);
    expect(listPrsCalls).toEqual([]);
  });

  test("ignores dirs belonging to other repos and batches one lookup per repo", async () => {
    const { deps, removed, listPrsCalls } = setup({
      repos: ["acme/app", "acme/lib"],
      dirs: { "app-a": OLD, "app-b": OLD, "lib-a": OLD, "other-a": OLD },
      prs: [pr(1, "MERGED", "a"), pr(2, "MERGED", "b")],
    });
    await cleanupFinishedPrWorktrees(deps);
    expect(listPrsCalls).toEqual(["acme/app", "acme/lib"]);
    expect(removed.map((r) => r.dirName)).not.toContain("other-a");
  });

  test("a kept worktree is reported and not counted removed", async () => {
    const { deps } = setup({
      dirs: { "app-a": OLD },
      prs: [pr(1, "MERGED", "a")],
      removeResult: async () => ({ removed: false, reason: "uncommitted" }),
    });
    const s = await cleanupFinishedPrWorktrees(deps);
    expect(s).toEqual({ removed: 0, kept: 1, errored: 0 });
  });

  test("one failing directory does not stop the rest", async () => {
    const { deps, removed } = setup({
      dirs: { "app-a": OLD, "app-b": OLD },
      prs: [pr(1, "MERGED", "a"), pr(2, "MERGED", "b")],
      removeResult: async (d) => {
        if (d === "app-a") throw new Error("boom");
        return { removed: true };
      },
    });
    const s = await cleanupFinishedPrWorktrees(deps);
    expect(removed).toHaveLength(2);
    expect(s).toEqual({ removed: 1, kept: 0, errored: 1 });
  });

  test("a failing GitHub lookup for one repo does not stop other repos", async () => {
    const { deps, removed } = setup({
      repos: ["acme/app", "acme/lib"],
      dirs: { "app-a": OLD, "lib-a": OLD },
      prs: [],
      listPrs: async (repo) => {
        if (repo === "acme/app") throw new Error("rate limited");
        return [pr(9, "CLOSED", "a")];
      },
    });
    const s = await cleanupFinishedPrWorktrees(deps);
    expect(removed.map((r) => r.dirName)).toEqual(["lib-a"]);
    expect(s.errored).toBe(1);
  });

  test("retries on every tick: a kept worktree is attempted again", async () => {
    let attempts = 0;
    const { deps } = setup({
      dirs: { "app-a": OLD },
      prs: [pr(1, "MERGED", "a")],
      removeResult: async () => {
        attempts++;
        return attempts === 1
          ? { removed: false, reason: "dirty" }
          : { removed: true };
      },
    });
    await cleanupFinishedPrWorktrees(deps);
    const s = await cleanupFinishedPrWorktrees(deps);
    expect(attempts).toBe(2);
    expect(s.removed).toBe(1);
  });
});
