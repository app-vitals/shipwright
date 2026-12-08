import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeWorktreeIfSafe } from "./worktree-cleanup";

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

describe("removeWorktreeIfSafe (real git)", () => {
  let root: string;
  let repo: string;
  const wt = (n: string) => join(root, `wt-${n}`);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "wt-cleanup-"));
    const bare = join(root, "remote.git");
    repo = join(root, "repo");
    git(root, "init", "--bare", "-b", "main", bare);
    git(root, "clone", bare, repo);
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "a.txt"), "a");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    git(repo, "push", "origin", "HEAD:main");
    git(repo, "fetch", "origin");
    for (const n of ["clean", "dirty", "untracked", "unpushed"]) {
      git(repo, "worktree", "add", wt(n), "origin/main", "-b", `b-${n}`);
      git(wt(n), "config", "user.email", "t@example.com");
      git(wt(n), "config", "user.name", "t");
    }
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("removes a clean, pushed worktree", async () => {
    const r = await removeWorktreeIfSafe({
      repoDir: repo,
      worktreePath: wt("clean"),
    });
    expect(r.removed).toBe(true);
    expect(existsSync(wt("clean"))).toBe(false);
  });

  test("keeps a worktree with uncommitted changes", async () => {
    writeFileSync(join(wt("dirty"), "a.txt"), "changed");
    const r = await removeWorktreeIfSafe({
      repoDir: repo,
      worktreePath: wt("dirty"),
    });
    expect(r.removed).toBe(false);
    expect(r.reason).toContain("uncommitted");
    expect(existsSync(wt("dirty"))).toBe(true);
  });

  test("keeps a worktree with untracked files", async () => {
    writeFileSync(join(wt("untracked"), "new.txt"), "x");
    const r = await removeWorktreeIfSafe({
      repoDir: repo,
      worktreePath: wt("untracked"),
    });
    expect(r.removed).toBe(false);
    expect(existsSync(wt("untracked"))).toBe(true);
  });

  test("keeps a worktree with unpushed commits", async () => {
    writeFileSync(join(wt("unpushed"), "u.txt"), "u");
    git(wt("unpushed"), "add", ".");
    git(wt("unpushed"), "commit", "-m", "local only");
    const r = await removeWorktreeIfSafe({
      repoDir: repo,
      worktreePath: wt("unpushed"),
    });
    expect(r.removed).toBe(false);
    expect(r.reason).toContain("unpushed");
    expect(existsSync(wt("unpushed"))).toBe(true);
  });

  test("missing path is kept, never throws", async () => {
    const r = await removeWorktreeIfSafe({
      repoDir: repo,
      worktreePath: join(root, "nope"),
    });
    expect(r.removed).toBe(false);
  });
});
