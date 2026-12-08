/**
 * Safe removal of a loop worktree once its dispatch is finished.
 *
 * "Safe" means: no uncommitted or untracked changes, and HEAD is reachable
 * from at least one remote-tracking ref (nothing unpushed). No `--force` — if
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

export async function removeWorktreeIfSafe(opts: {
  repoDir: string;
  worktreePath: string;
  run?: GitRunner;
}): Promise<RemoveWorktreeResult> {
  const { repoDir, worktreePath, run = defaultGitRunner } = opts;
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
      return keep(
        "HEAD is not reachable from any remote ref (unpushed commits)",
      );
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
