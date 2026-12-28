import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Behaviour test for the plan-session Step 0.4a docs-worktree block. The block
 * is extracted verbatim from SKILL.md and run with bash against a real local
 * repo plus bare origin; `gh` is a shim reading PR states from $GH_STATE.
 */

const MD = readFileSync(join(import.meta.dir, "SKILL.md"), "utf-8");

function extractBlock(): string {
  const section = MD.indexOf("**0.4a Docs worktree.**");
  expect(section).toBeGreaterThan(-1);
  const start = MD.indexOf("```bash\n", section) + "```bash\n".length;
  return MD.slice(start, MD.indexOf("\n```", start));
}

// Answers only `gh pr list --head B --state all --json state --jq ...` with the
// state in $GH_STATE/<B with / -> _> (nothing when the branch has no PR).
const GH_SHIM = `#!/bin/bash
pwd >> "$GH_STATE/cwd"
[ -f "$GH_STATE/fail" ] && exit 1
[ "$1 $2" = "pr list" ] || exit 2
while [ $# -gt 0 ]; do [ "$1" = "--head" ] && B="$2"; shift; done
f="$GH_STATE/\${B//\\//_}"
[ -f "$f" ] && cat "$f"
exit 0
`;

let dir: string;
let home: string;
let origin: string;
let state: string;
let wts: string;
let env: Record<string, string>;

function sh(cmd: string, cwd = home): string {
  const r = Bun.spawnSync(["bash", "-c", cmd], { cwd, env });
  if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function run() {
  const script = extractBlock()
    .replaceAll("{repo-slug}", "repo")
    .replaceAll("{session}", "s1")
    .replaceAll("{home-repo}", home);
  const r = Bun.spawnSync(["bash", "-c", script], { cwd: dir, env });
  const out = r.stdout.toString();
  return {
    code: r.exitCode,
    out,
    err: r.stderr.toString(),
    wt: /^DOCS_WT=(.*)$/m.exec(out)?.[1],
    branch: /^DOCS_BRANCH=(.*)$/m.exec(out)?.[1],
  };
}

const pr = (branch: string, value: string) =>
  writeFileSync(join(state, branch.replaceAll("/", "_")), `${value}\n`);
const rev = (ref: string, cwd = home) => sh(`git rev-parse ${ref}`, cwd);
const headBranch = (cwd: string) => sh("git rev-parse --abbrev-ref HEAD", cwd);
const commit = (cwd: string, file: string) =>
  sh(
    `echo ${file} > ${file} && git add ${file} && git commit -q -m ${file}`,
    cwd,
  );
const docsWt = () => join(wts, "repo-docs-plan-s1");

/** A local branch one commit ahead of origin/main, checked out nowhere. */
function localBranch(branch: string, file = "local.md") {
  sh(`git switch -q -c ${branch} origin/main`);
  commit(home, file);
  sh("git switch -q main");
  return rev(branch);
}

/** Push a new commit to `branch` from a second clone; returns its sha. */
function advanceRemote(branch: string, file = "remote.md") {
  const other = join(dir, "other");
  sh(`git clone -q ${origin} ${other}`, dir);
  sh(`git switch -q ${branch}`, other);
  commit(other, file);
  sh(`git push -q origin ${branch}`, other);
  return rev("HEAD", other);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "docs-wt-")));
  origin = join(dir, "origin.git");
  home = join(dir, "home-repo");
  state = join(dir, "state");
  wts = join(dir, "wts");
  mkdirSync(state);
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "user"));
  writeFileSync(join(dir, "bin", "gh"), GH_SHIM);
  chmodSync(join(dir, "bin", "gh"), 0o755);
  const inherited = Object.entries(process.env).filter(
    (e): e is [string, string] =>
      e[1] !== undefined &&
      !/^(GIT_(?!CONFIG_(GLOBAL|NOSYSTEM)$)|SHIPWRIGHT_)/.test(e[0]),
  );
  env = {
    ...Object.fromEntries(inherited),
    HOME: join(dir, "user"),
    PATH: `${join(dir, "bin")}:${process.env.PATH}`,
    GH_STATE: state,
    SHIPWRIGHT_WORKTREE_DIR: wts,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  sh(`git init -q --bare -b main ${origin}`, dir);
  sh(`git clone -q ${origin} ${home}`, dir);
  sh("git switch -q -c main 2>/dev/null || git switch -q main");
  commit(home, "README.md");
  sh("git push -q -u origin main && git remote set-head origin main");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("plan-session Step 0.4a docs worktree (behaviour)", () => {
  it("fresh start: creates docs/plan-{session} from origin/main and prints both values", () => {
    const r = run();
    expect(r.code).toBe(0);
    expect(r.wt).toBe(docsWt());
    expect(r.branch).toBe("docs/plan-s1");
    expect(headBranch(docsWt())).toBe("docs/plan-s1");
    expect(rev("HEAD", docsWt())).toBe(rev("origin/main"));
    // gh is asked from inside the home repo checkout.
    expect(readFileSync(join(state, "cwd"), "utf-8").trim()).toBe(home);
  });

  it("reuses a local branch that has no worktree and keeps its unpushed commits", () => {
    const sha = localBranch("docs/plan-s1");
    const r = run();
    expect(r.err).not.toContain("already exists");
    expect(r.code).toBe(0);
    expect(r.branch).toBe("docs/plan-s1");
    expect(headBranch(docsWt())).toBe("docs/plan-s1");
    expect(rev("HEAD", docsWt())).toBe(sha);
  });

  it("fast-forwards a reused local branch from origin", () => {
    localBranch("docs/plan-s1");
    sh("git push -q origin docs/plan-s1");
    const remoteSha = advanceRemote("docs/plan-s1");
    const r = run();
    expect(r.code).toBe(0);
    expect(rev("HEAD", docsWt())).toBe(remoteSha);
  });

  it("reuses the branch when the worktree directory was deleted but is still registered", () => {
    sh(`git worktree add -q -b docs/plan-s1 ${docsWt()} origin/main`);
    commit(docsWt(), "plan.md");
    const sha = rev("HEAD", docsWt());
    rmSync(docsWt(), { recursive: true, force: true });
    const r = run();
    expect(r.code).toBe(0);
    expect(rev("HEAD", docsWt())).toBe(sha);
  });

  it("checks out a remote-only branch tracking origin", () => {
    const sha = localBranch("docs/plan-s1");
    sh("git push -q origin docs/plan-s1 && git branch -q -D docs/plan-s1");
    const r = run();
    expect(r.code).toBe(0);
    expect(rev("HEAD", docsWt())).toBe(sha);
    expect(sh("git rev-parse --abbrev-ref @{upstream}", docsWt())).toBe(
      "origin/docs/plan-s1",
    );
  });

  it("merged PR: starts docs/plan-{session}-2 from origin/main and leaves the old branch", () => {
    const old = localBranch("docs/plan-s1");
    pr("docs/plan-s1", "MERGED");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.branch).toBe("docs/plan-s1-2");
    expect(r.wt).toBe(docsWt());
    expect(rev("HEAD", docsWt())).toBe(rev("origin/main"));
    expect(rev("docs/plan-s1")).toBe(old);
  });

  it("walks past several merged PRs", () => {
    pr("docs/plan-s1", "MERGED");
    pr("docs/plan-s1-2", "MERGED");
    const r = run();
    expect(r.branch).toBe("docs/plan-s1-3");
  });

  it("merged PR with the old worktree still there: uses a -2 path, old one untouched", () => {
    sh(`git worktree add -q -b docs/plan-s1 ${docsWt()} origin/main`);
    commit(docsWt(), "old.md");
    const old = rev("HEAD", docsWt());
    writeFileSync(join(docsWt(), "draft.md"), "uncommitted\n");
    pr("docs/plan-s1", "MERGED");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.branch).toBe("docs/plan-s1-2");
    expect(r.wt).toBe(`${docsWt()}-2`);
    expect(headBranch(`${docsWt()}-2`)).toBe("docs/plan-s1-2");
    expect(headBranch(docsWt())).toBe("docs/plan-s1");
    expect(rev("HEAD", docsWt())).toBe(old);
    expect(existsSync(join(docsWt(), "draft.md"))).toBe(true);
  });

  it("accepts an existing worktree on the -2 branch and keeps its files", () => {
    pr("docs/plan-s1", "MERGED");
    sh(`git worktree add -q -b docs/plan-s1-2 ${docsWt()} origin/main`);
    writeFileSync(join(docsWt(), "draft.md"), "uncommitted\n");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.wt).toBe(docsWt());
    expect(r.branch).toBe("docs/plan-s1-2");
    expect(existsSync(join(docsWt(), "draft.md"))).toBe(true);
  });

  it("resumes the linked worktree that already holds the -2 branch", () => {
    const held = join(wts, "repo-docs-plan-s1-2");
    sh(`git worktree add -q -b docs/plan-s1-2 ${held} origin/main`);
    pr("docs/plan-s1", "MERGED");
    pr("docs/plan-s1-2", "OPEN");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.wt).toBe(held);
    expect(r.branch).toBe("docs/plan-s1-2");
    expect(existsSync(docsWt())).toBe(false);
  });

  it("never adopts the home repo's main checkout", () => {
    sh("git switch -q -c docs/plan-s1");
    const r = run();
    expect(r.code).not.toBe(0);
    expect(r.wt).toBeUndefined();
    expect(headBranch(home)).toBe("docs/plan-s1");
  });

  it("closed (unmerged) PR keeps the branch and its content", () => {
    const sha = localBranch("docs/plan-s1");
    pr("docs/plan-s1", "CLOSED");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.branch).toBe("docs/plan-s1");
    expect(rev("HEAD", docsWt())).toBe(sha);
  });

  it("closed PR moves on once the next suffix has a PR", () => {
    localBranch("docs/plan-s1");
    pr("docs/plan-s1", "CLOSED");
    pr("docs/plan-s1-2", "OPEN");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.branch).toBe("docs/plan-s1-2");
  });

  it("treats a gh failure as no PR", () => {
    pr("docs/plan-s1", "MERGED");
    writeFileSync(join(state, "fail"), "");
    const r = run();
    expect(r.code).toBe(0);
    expect(r.branch).toBe("docs/plan-s1");
  });

  it.each(["unrelated", "docs/plan-s12", "docs/plan-s1-draft"])(
    "stops on an existing worktree on %s",
    (branch) => {
      sh(`git worktree add -q -b ${branch} ${docsWt()} origin/main`);
      const r = run();
      expect(r.code).toBe(1);
      expect(r.out).toContain(`is on '${branch}', not docs/plan-s1`);
      expect(headBranch(docsWt())).toBe(branch);
    },
  );

  it("stops when the -2 path it needs is on another branch", () => {
    sh(`git worktree add -q -b docs/plan-s1 ${docsWt()} origin/main`);
    sh(`git worktree add -q -b unrelated ${docsWt()}-2 origin/main`);
    pr("docs/plan-s1", "MERGED");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("is on 'unrelated', not docs/plan-s1-2");
  });

  it("stops when git worktree add fails", () => {
    mkdirSync(wts);
    writeFileSync(docsWt(), "a file in the way\n");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.wt).toBeUndefined();
  });
});
