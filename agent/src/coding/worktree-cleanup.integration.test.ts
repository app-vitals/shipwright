import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeWorktreeIfSafe } from "./worktree-cleanup";

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env },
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

function gitOut(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
}

describe("removeWorktreeIfSafe with prHeadSha (squash-merged, branch deleted)", () => {
  let root: string;
  let repo: string;
  let prHead: string;
  const wt = (n: string) => join(root, `wt-${n}`);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "wt-squash-"));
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

    for (const n of ["squashed", "extra", "detached", "dirty"]) {
      git(repo, "worktree", "add", wt(n), "origin/main", "-b", `feat-${n}`);
      git(wt(n), "config", "user.email", "t@example.com");
      git(wt(n), "config", "user.name", "t");
    }
    // PR work: one commit on feat-squashed, pushed.
    writeFileSync(join(wt("squashed"), "f.txt"), "feature");
    git(wt("squashed"), "add", ".");
    git(wt("squashed"), "commit", "-m", "feature");
    prHead = gitOut(wt("squashed"), "rev-parse", "HEAD");
    git(wt("squashed"), "push", "origin", "feat-squashed");

    // Other worktrees reuse the PR head (detached / extra commit / dirty).
    git(wt("detached"), "checkout", "--detach", prHead);
    git(wt("extra"), "reset", "--hard", prHead);
    writeFileSync(join(wt("extra"), "more.txt"), "unpushed");
    git(wt("extra"), "add", ".");
    git(wt("extra"), "commit", "-m", "outside the PR");
    git(wt("dirty"), "reset", "--hard", prHead);
    writeFileSync(join(wt("dirty"), "f.txt"), "edited");

    // Squash merge on the remote, then delete the PR branch.
    git(repo, "checkout", "-q", "-B", "tmp-main", "origin/main");
    writeFileSync(join(repo, "f.txt"), "feature");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "squash of feature");
    git(repo, "push", "origin", "HEAD:main");
    git(repo, "push", "origin", "--delete", "feat-squashed");
    git(repo, "fetch", "--prune", "origin");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("without prHeadSha the squash-merged worktree is kept", async () => {
    const r = await removeWorktreeIfSafe({
      repoDir: repo,
      worktreePath: wt("squashed"),
    });
    expect(r.removed).toBe(false);
  });

  test("removes a clean worktree whose HEAD is the PR head", async () => {
    const r = await removeWorktreeIfSafe({
      repoDir: repo,
      worktreePath: wt("squashed"),
      prHeadSha: prHead,
    });
    expect(r.removed).toBe(true);
    expect(existsSync(wt("squashed"))).toBe(false);
  });

  test("removes a clean detached checkout at the PR head", async () => {
    const r = await removeWorktreeIfSafe({
      repoDir: repo,
      worktreePath: wt("detached"),
      prHeadSha: prHead,
    });
    expect(r.removed).toBe(true);
  });

  test("keeps a worktree with commits outside the PR", async () => {
    const r = await removeWorktreeIfSafe({
      repoDir: repo,
      worktreePath: wt("extra"),
      prHeadSha: prHead,
    });
    expect(r.removed).toBe(false);
    expect(r.reason).toContain("outside the PR");
    expect(existsSync(wt("extra"))).toBe(true);
  });

  test("keeps a dirty worktree even when HEAD is the PR head", async () => {
    const r = await removeWorktreeIfSafe({
      repoDir: repo,
      worktreePath: wt("dirty"),
      prHeadSha: prHead,
    });
    expect(r.removed).toBe(false);
    expect(r.reason).toContain("uncommitted");
  });

  test("keeps when the PR head commit is unavailable", async () => {
    git(repo, "worktree", "add", wt("lonely"), "origin/main", "-b", "lonely");
    git(wt("lonely"), "config", "user.email", "t@example.com");
    git(wt("lonely"), "config", "user.name", "t");
    writeFileSync(join(wt("lonely"), "l.txt"), "l");
    git(wt("lonely"), "add", ".");
    git(wt("lonely"), "commit", "-m", "lonely");
    const r = await removeWorktreeIfSafe({
      repoDir: repo,
      worktreePath: wt("lonely"),
      prHeadSha: "0123456789abcdef0123456789abcdef01234567",
    });
    expect(r.removed).toBe(false);
    expect(r.reason).toContain("unavailable");
  });
});
