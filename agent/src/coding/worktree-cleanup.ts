/**
 * Safe removal of a loop worktree once its dispatch is finished.
 *
 * "Safe" means: no uncommitted or untracked changes, and HEAD is reachable
 * from at least one remote-tracking ref (nothing unpushed) or, for a finished
 * PR, an ancestor of that PR's head commit. No `--force` — if
 * git itself refuses, the worktree is kept. Never throws.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

export type GitRunner = (
  args: string[],
  cwd: string,
) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface RemoveWorktreeResult {
  removed: boolean;
  /** Set when `removed` is false: why the worktree was kept. */
  reason?: string;
}

export const defaultGitRunner: GitRunner = async (args, cwd) => {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};

/** `{worktreeRoot}/{repo}-{branch with "/" → "-"}`; honors SHIPWRIGHT_WORKTREE_DIR. */
export function resolveWorktreePath(
  workspacePath: string,
  repoShort: string,
  branch: string,
): string {
  const root = (
    process.env.SHIPWRIGHT_WORKTREE_DIR ?? join(workspacePath, "worktrees")
  ).trim();
  return join(root, `${repoShort}-${branch.replaceAll("/", "-")}`);
}

export function resolveRepoDir(
  workspacePath: string,
  repoShort: string,
): string {
  return join(workspacePath, "repos", repoShort);
}

async function isAncestorOfPrHead(
  run: GitRunner,
  cwd: string,
  sha: string,
): Promise<"ancestor" | "not-ancestor" | "unknown"> {
  const check = () => run(["merge-base", "--is-ancestor", "HEAD", sha], cwd);
  let r = await check();
  if (r.code === 0) return "ancestor";
  if (r.code === 1) return "not-ancestor";
  // Any other exit: the commit object is probably missing. Fetch it once.
  const fetched = await run(["fetch", "origin", sha], cwd);
  if (fetched.code !== 0) return "unknown";
  r = await check();
  if (r.code === 0) return "ancestor";
  return r.code === 1 ? "not-ancestor" : "unknown";
}

export async function removeWorktreeIfSafe(opts: {
  repoDir: string;
  worktreePath: string;
  run?: GitRunner;
  /**
   * Head commit of a finished (merged/closed) PR. When HEAD is not reachable
   * from any remote ref (e.g. a squash-merged PR whose branch was deleted),
   * HEAD still counts as pushed if it is an ancestor of this commit. If the
   * commit is not present locally it is fetched once; if that fails the
   * worktree is kept.
   */
  prHeadSha?: string;
}): Promise<RemoveWorktreeResult> {
  const { repoDir, worktreePath, run = defaultGitRunner, prHeadSha } = opts;
  const keep = (reason: string): RemoveWorktreeResult => {
    console.log(`[worktree-cleanup] keeping ${worktreePath}: ${reason}`);
    return { removed: false, reason };
  };
  try {
    if (!existsSync(worktreePath)) return keep("worktree path does not exist");

    const status = await run(["status", "--porcelain"], worktreePath);
    if (status.code !== 0) {
      return keep(`git status failed: ${status.stderr.trim()}`);
    }
    if (status.stdout.trim() !== "") {
      return keep("uncommitted or untracked changes");
    }

    const contains = await run(
      ["branch", "-r", "--contains", "HEAD"],
      worktreePath,
    );
    if (contains.code !== 0) {
      return keep(`git branch -r failed: ${contains.stderr.trim()}`);
    }
    if (contains.stdout.trim() === "") {
      if (!prHeadSha) {
        return keep(
          "HEAD is not reachable from any remote ref (unpushed commits)",
        );
      }
      const verdict = await isAncestorOfPrHead(run, worktreePath, prHeadSha);
      if (verdict !== "ancestor") {
        return keep(
          verdict === "not-ancestor"
            ? `HEAD is not contained in finished PR head ${prHeadSha.slice(0, 12)} (commits outside the PR)`
            : `finished PR head ${prHeadSha.slice(0, 12)} unavailable locally; cannot confirm HEAD was pushed`,
        );
      }
    }

    const rm = await run(["worktree", "remove", worktreePath], repoDir);
    if (rm.code !== 0) {
      return keep(`remove-failed: ${rm.stderr.trim()}`);
    }
    console.log(`[worktree-cleanup] removed ${worktreePath}`);
    return { removed: true };
  } catch (err) {
    return keep(`remove-failed: ${String(err)}`);
  }
}
