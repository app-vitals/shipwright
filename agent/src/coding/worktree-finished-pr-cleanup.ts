/**
 * Periodic pass: remove worktrees whose PR is merged or closed.
 *
 * Replaces the one-time removal the pr-state-reconciler used to do on the
 * open→merged/closed transition. This pass runs every tick (so a skipped
 * worktree is retried), honors the `cleanupMergedWorktrees` policy, and only
 * touches a worktree directory that has been unchanged for 24 hours. Matching
 * is by directory name (`{repo}-{branch with "/" → "-"}`), so detached
 * checkouts are covered as well as branch checkouts. Safety (clean tree, work
 * pushed) is delegated to `removeWorktreeIfSafe`; a clean worktree whose HEAD
 * is an ancestor of the finished PR's head commit counts as pushed, which
 * covers squash-merged PRs whose branch was deleted.
 *
 * GitHub lookups are batched: one `gh pr list` per repo, and only for repos
 * that have at least one quiet candidate directory.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "@app-vitals/agent-runtime/clock";
import { SystemClock } from "@app-vitals/agent-runtime/clock";
import {
  ownerOfRepo,
  readCleanupMergedWorktrees,
  resolveWorkspacePath,
  splitOrgRepo,
} from "./check-helpers.ts";
import {
  type RemoveWorktreeResult,
  removeWorktreeIfSafe,
  resolveRepoDir,
} from "./worktree-cleanup.ts";

export const WORKTREE_QUIET_PERIOD_MS = 24 * 60 * 60 * 1000;
const PR_LIST_LIMIT = 500;

export interface WorktreePrInfo {
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  headRefName: string;
  headRefOid: string;
  /** True for fork PRs; their headRefName says nothing about our worktrees. */
  isCrossRepository: boolean;
}

export interface WorktreeFinishedPrCleanupDeps {
  getScopedRepos: () => string[];
  isEnabled: () => Promise<boolean>;
  clock: Clock;
  /** Directory names directly under the worktree root. */
  listWorktreeDirs: () => string[];
  /** Last-change time (ms epoch) of a worktree directory, or null if gone. */
  lastChangeMs: (dirName: string) => number | null;
  /** All PRs (any state) for the repo; one batched call. */
  listPrs: (repo: string) => Promise<WorktreePrInfo[]>;
  removeWorktree: (opts: {
    repoDir: string;
    dirName: string;
    prHeadSha: string;
  }) => Promise<RemoveWorktreeResult>;
  repoDir: (repoShort: string) => string;
}

export interface WorktreeFinishedPrCleanupSummary {
  removed: number;
  kept: number;
  errored: number;
}

export async function cleanupFinishedPrWorktrees(
  deps: WorktreeFinishedPrCleanupDeps,
): Promise<WorktreeFinishedPrCleanupSummary> {
  const summary = { removed: 0, kept: 0, errored: 0 };
  if (!(await deps.isEnabled())) return summary;

  const nowMs = deps.clock.now().getTime();
  const dirs = deps.listWorktreeDirs();

  for (const repo of deps.getScopedRepos()) {
    try {
      const [, repoShort] = splitOrgRepo(repo);
      const prefix = `${repoShort}-`;
      const quiet = dirs.filter((d) => {
        if (!d.startsWith(prefix)) return false;
        const m = deps.lastChangeMs(d);
        return m !== null && nowMs - m >= WORKTREE_QUIET_PERIOD_MS;
      });
      if (quiet.length === 0) continue;

      const prs = await deps.listPrs(repo);
      const byDir = new Map<string, WorktreePrInfo[]>();
      for (const pr of prs) {
        // A fork PR's branch (often `main`) would map onto one of our own
        // worktree dirs that has no PR of its own; never match on it.
        if (pr.isCrossRepository) continue;
        const dir = `${prefix}${pr.headRefName.replaceAll("/", "-")}`;
        byDir.set(dir, [...(byDir.get(dir) ?? []), pr]);
      }

      for (const dirName of quiet) {
        try {
          const matches = byDir.get(dirName);
          if (!matches || matches.some((p) => p.state === "OPEN")) continue;
          const newest = matches.reduce((a, b) =>
            b.number > a.number ? b : a,
          );
          const res = await deps.removeWorktree({
            repoDir: deps.repoDir(repoShort),
            dirName,
            prHeadSha: newest.headRefOid,
          });
          if (res.removed) summary.removed++;
          else {
            summary.kept++;
            console.log(
              `[worktree-finished-pr-cleanup] kept ${dirName} (${repo}#${newest.number}): ${res.reason ?? "unknown"}`,
            );
          }
        } catch (err) {
          summary.errored++;
          console.error(
            "[worktree-finished-pr-cleanup] %s failed:",
            dirName,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    } catch (err) {
      summary.errored++;
      console.error(
        "[worktree-finished-pr-cleanup] %s failed:",
        repo,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  if (summary.removed || summary.kept || summary.errored) {
    console.log(
      `[worktree-finished-pr-cleanup] pass summary: removed=${summary.removed} kept=${summary.kept} errored=${summary.errored}`,
    );
  }
  return summary;
}

export function buildWorktreeFinishedPrCleanupDeps(opts: {
  ghJson: <T>(args: string[], owner: string) => Promise<T>;
  getScopedRepos: () => string[];
  workspacePath?: string;
  clock?: Clock;
}): WorktreeFinishedPrCleanupDeps {
  const workspacePath = opts.workspacePath ?? resolveWorkspacePath();
  const root = () =>
    (
      process.env.SHIPWRIGHT_WORKTREE_DIR ?? join(workspacePath, "worktrees")
    ).trim();
  return {
    getScopedRepos: opts.getScopedRepos,
    isEnabled: () => readCleanupMergedWorktrees(workspacePath),
    clock: opts.clock ?? SystemClock(),
    listWorktreeDirs: () => {
      const r = root();
      return existsSync(r) ? readdirSync(r) : [];
    },
    lastChangeMs: (dirName) => {
      const dir = join(root(), dirName);
      try {
        // Directory mtime only reflects direct children; also consider the
        // worktree's git admin files (HEAD/index change on commit/checkout).
        let latest = statSync(dir).mtimeMs;
        const admin = gitAdminDir(dir);
        if (admin) {
          for (const f of ["HEAD", "index"]) {
            try {
              latest = Math.max(latest, statSync(join(admin, f)).mtimeMs);
            } catch {}
          }
        }
        return latest;
      } catch {
        return null;
      }
    },
    listPrs: (repo) =>
      opts.ghJson<WorktreePrInfo[]>(
        [
          "pr",
          "list",
          "--repo",
          repo,
          "--state",
          "all",
          "--limit",
          String(PR_LIST_LIMIT),
          "--json",
          "number,state,headRefName,headRefOid,isCrossRepository",
        ],
        ownerOfRepo(repo),
      ),
    repoDir: (repoShort) => resolveRepoDir(workspacePath, repoShort),
    removeWorktree: ({ repoDir, dirName, prHeadSha }) =>
      removeWorktreeIfSafe({
        repoDir,
        worktreePath: join(root(), dirName),
        prHeadSha,
      }),
  };
}

/** Resolve a linked worktree's `.git` file ("gitdir: <path>") to its admin dir. */
function gitAdminDir(worktreeDir: string): string | null {
  try {
    const text = readFileSync(join(worktreeDir, ".git"), "utf8");
    const m = /^gitdir:\s*(.+)$/m.exec(text);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}
