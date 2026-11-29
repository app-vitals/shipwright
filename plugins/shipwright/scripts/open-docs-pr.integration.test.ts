import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildProductionDeps,
  type Deps,
  type Options,
  openDocsPr,
} from "./open-docs-pr";

/**
 * Behaviour test for open-docs-pr.ts against a real local git repo + bare
 * origin. `gh` is a shim (the only network seam, state files under $GH_STATE)
 * and the task-store PATCH is recorded through the injected fetch.
 */

const GH_SHIM = `#!/bin/bash
# $GH_STATE/<branch with / -> _> holds "STATE URL"
if [ "$1" = "--version" ]; then exit 0; fi
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  while [ $# -gt 0 ]; do [ "$1" = "--head" ] && B="$2"; shift; done
  f="$GH_STATE/\${B//\\//_}"
  if [ -f "$f" ]; then read -r S U < "$f"; echo "[{\\"state\\":\\"$S\\",\\"url\\":\\"$U\\"}]"; else echo "[]"; fi
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  while [ $# -gt 0 ]; do [ "$1" = "--head" ] && B="$2"; shift; done
  echo "$B" >> "$GH_STATE/created"
  echo "https://github.com/o/r/pull/99"
  exit 0
fi
exit 0
`;

let dir: string;
let work: string;
let origin: string;
let state: string;
let patches: { url: string; body: string }[];

const gitEnv = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function sh(cmd: string, cwd = work, env: Record<string, string> = {}) {
  const r = Bun.spawnSync(["bash", "-c", cmd], {
    cwd,
    env: { ...process.env, ...gitEnv, ...env },
  });
  return { code: r.exitCode, out: r.stdout.toString() };
}

let wtDir: string;

function deps(): Deps {
  const prod = buildProductionDeps();
  return {
    ...prod,
    env: { ...process.env, SHIPWRIGHT_WORKTREE_DIR: wtDir },
    exec: (cmd, args, opts) => {
      const real = cmd === "gh" ? join(dir, "bin", "gh") : cmd;
      return prod.exec(real, args, { cwd: opts?.cwd ?? work });
    },
    fetch: async (url, init) => {
      patches.push({ url, body: init.body });
      return { ok: true, status: 200 };
    },
    storeUrl: "http://store",
    storeToken: "t",
  };
}

function run(
  session: string,
  files: Record<string, string>,
  extra: Partial<Options> = {},
) {
  mkdirSync(join(work, "planning", session), { recursive: true });
  for (const [n, body] of Object.entries(files))
    writeFileSync(join(work, "planning", session, n), body);
  process.env.GH_STATE = state;
  Object.assign(process.env, gitEnv);
  return openDocsPr(
    {
      session,
      files: [],
      title: `docs(planning): add ${session} plan`,
      body: "b",
      docs: [{ kind: "plan", number: 1, id: "P1" }],
      ...extra,
    },
    deps(),
  );
}

const remoteTree = (b: string) =>
  sh(`git --git-dir=${origin} ls-tree -r --name-only ${b}`, dir).out;
const remoteFile = (b: string, p: string) =>
  sh(`git --git-dir=${origin} show ${b}:${p}`, dir).out;
const created = () => {
  try {
    return readFileSync(join(state, "created"), "utf-8").trim().split("\n");
  } catch {
    return [];
  }
};

beforeEach(() => {
  patches = [];
  dir = mkdtempSync(join(tmpdir(), "open-docs-pr-"));
  origin = join(dir, "origin.git");
  work = join(dir, "work");
  state = join(dir, "state");
  wtDir = join(dir, "wts");
  mkdirSync(state);
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "gh"), GH_SHIM);
  chmodSync(join(dir, "bin", "gh"), 0o755);
  sh(`git init -q --bare -b main ${origin}`, dir);
  sh(
    `git clone -q ${origin} work && cd work && git checkout -q -b main && echo x > README.md && git add README.md && git commit -q -m init && git push -q -u origin main && git remote set-head origin main`,
    dir,
  );
});

afterEach(() => {
  delete process.env.GH_STATE;
  for (const k of Object.keys(gitEnv)) delete process.env[k];
  rmSync(dir, { recursive: true, force: true });
});

describe("open-docs-pr (real git, shimmed gh)", () => {
  it("opens docs/plan-{session}, staging PLAN.md and records prUrl", async () => {
    const r = await run("p1", { "PLAN.md": "# Plan\n## Pass 1\n" });
    expect(r.warnings).toEqual([]);
    expect(r.branch).toBe("docs/plan-p1");
    expect(r.url).toBe("https://github.com/o/r/pull/99");
    expect(remoteTree("docs/plan-p1")).toContain("planning/p1/PLAN.md");
    expect(patches).toEqual([
      {
        url: "http://store/documents/P1",
        body: JSON.stringify({ prUrl: "https://github.com/o/r/pull/99" }),
      },
    ]);
  });

  it("a later pass fast-forwards the open PR branch, opens no second PR, still records prUrl", async () => {
    await run("p2", { "PLAN.md": "# Plan\n\n## Pass 1\nfirst\n" });
    writeFileSync(
      join(state, "docs_plan-p2"),
      "OPEN https://github.com/o/r/pull/7\n",
    );
    patches = [];
    const r = await run("p2", {
      "PLAN.md": "# Plan\n\n## Pass 1\nfirst\n\n## Pass 2\nsecond\n",
    });
    expect(r.url).toBe("https://github.com/o/r/pull/7");
    expect(remoteFile("docs/plan-p2", "planning/p2/PLAN.md")).toContain(
      "## Pass 2",
    );
    expect(created()).toEqual(["docs/plan-p2"]);
    expect(patches.map((p) => JSON.parse(p.body).prUrl)).toEqual([
      "https://github.com/o/r/pull/7",
    ]);
  });

  it("opens docs/plan-{session}-2 when the earlier PR has merged", async () => {
    writeFileSync(
      join(state, "docs_plan-p3"),
      "MERGED https://github.com/o/r/pull/5\n",
    );
    const r = await run("p3", { "PLAN.md": "# Plan\n" });
    expect(r.branch).toBe("docs/plan-p3-2");
    expect(remoteTree("docs/plan-p3-2")).toContain("planning/p3/PLAN.md");
  });

  it("carries the session's spec files when no --file is given, only the named one otherwise", async () => {
    await run("p4", {
      "PLAN.md": "# P\n",
      "PRODUCT-SPEC.md": "# S1\n",
      "SPEC-0002.md": "# S2\n",
    });
    const tree = remoteTree("docs/plan-p4");
    expect(tree).toContain("planning/p4/PRODUCT-SPEC.md");
    expect(tree).toContain("planning/p4/SPEC-0002.md");

    await run(
      "p6",
      { "PLAN.md": "# P\n", "SPEC-0002.md": "# S2\n" },
      { files: ["SPEC-0002.md"] },
    );
    const tree6 = remoteTree("docs/plan-p6");
    expect(tree6).toContain("planning/p6/SPEC-0002.md");
    expect(tree6).not.toContain("planning/p6/PLAN.md");
  });

  it("a secret-pattern match is never committed, pushed or recorded", async () => {
    const r = await run("p5", {
      "PLAN.md": `# P\nkey ${["AKIA", "ABCDEFGHIJKLMNOP"].join("")}\n`,
    });
    expect(r.url).toBeNull();
    expect(r.warnings.join(" ")).toContain("secret-pattern");
    expect(sh(`git ls-remote --heads ${origin}`, dir).out).not.toContain(
      "docs/plan-p5",
    );
    expect(created()).toEqual([]);
    expect(patches).toEqual([]);
  });

  // The 2026-11-29 failure: caller made a worktree on docs/plan-S with the
  // files; the old `worktree add -B` then failed (branch already checked out).
  function callerWorktree(session: string, rel = "../x") {
    const path = join(dir, rel.replace("../", ""));
    sh(`git worktree add -q -b docs/plan-${session} ${path} origin/main`);
    mkdirSync(join(path, "planning", session), { recursive: true });
    writeFileSync(join(path, "planning", session, "PLAN.md"), "# Plan\n");
    return path;
  }
  const noAdd = () => expect(existsSync(wtDir)).toBe(false);

  it("--worktree already on the docs branch: opens the PR, records prUrl, no worktree add", async () => {
    const wt = callerWorktree("w1");
    const r = await run("w1", {}, { worktree: wt });
    expect(r.warnings).toEqual([]);
    expect(r.notes).toEqual([]);
    expect(r.url).toBe("https://github.com/o/r/pull/99");
    expect(remoteTree("docs/plan-w1")).toContain("planning/w1/PLAN.md");
    expect(patches).toHaveLength(1);
    noAdd();
    expect(sh("git worktree list --porcelain").out).toContain(wt);
  });

  it("a wrong --worktree path finds the worktree holding the branch and notes it", async () => {
    const wt = callerWorktree("w2");
    const r = await run("w2", {}, { worktree: join(dir, "nope") });
    expect(r.url).toBe("https://github.com/o/r/pull/99");
    expect(r.notes.join(" ")).toContain(wt);
    expect(remoteTree("docs/plan-w2")).toContain("planning/w2/PLAN.md");
    noAdd();
  });

  it("with only --branch (or only --session) it finds the existing worktree", async () => {
    sh(`git worktree add -q -b docs/custom ${join(dir, "c")} origin/main`);
    mkdirSync(join(dir, "c", "planning", "w3"), { recursive: true });
    writeFileSync(join(dir, "c", "planning", "w3", "PLAN.md"), "# P\n");
    const r = await run("w3", {}, { branch: "docs/custom" });
    expect(r.branch).toBe("docs/custom");
    expect(r.notes.join(" ")).toContain(join(dir, "c"));
    expect(remoteTree("docs/custom")).toContain("planning/w3/PLAN.md");
    noAdd();
  });

  it("with no worktree anywhere it creates one at the convention path and copies the files", async () => {
    const r = await run("w4", { "PLAN.md": "# Plan\n" });
    expect(r.warnings).toEqual([]);
    expect(r.url).toBe("https://github.com/o/r/pull/99");
    const slug = "origin"; // origin remote is the bare dir origin.git
    const expected = join(wtDir, `${slug}-docs-plan-w4`);
    expect(existsSync(join(expected, "planning", "w4", "PLAN.md"))).toBe(true);
    expect(sh("git worktree list --porcelain").out).toContain(expected);
    expect(r.notes.join(" ")).toContain(expected);
    expect(remoteTree("docs/plan-w4")).toContain("planning/w4/PLAN.md");
  });

  it("a reused worktree's pre-staged unrelated file is not committed or pushed", async () => {
    const wt = callerWorktree("w7");
    writeFileSync(join(wt, "unrelated.txt"), "not docs\n");
    sh("git add unrelated.txt", wt);
    const r = await run("w7", {}, { worktree: wt });
    expect(r.warnings).toEqual([]);
    const tree = remoteTree("docs/plan-w7");
    expect(tree).toContain("planning/w7/PLAN.md");
    expect(tree).not.toContain("unrelated.txt");
    // Left staged for the caller, untouched.
    expect(sh("git diff --cached --name-only", wt).out).toContain(
      "unrelated.txt",
    );
  });

  it("a secret in an unpushed local commit blocks the push even when new docs are staged", async () => {
    const wt = callerWorktree("w8");
    writeFileSync(
      join(wt, "leak.txt"),
      `key ${["AKIA", "ABCDEFGHIJKLMNOP"].join("")}\n`,
    );
    sh("git add leak.txt && git commit -q -m leak", wt);
    const r = await run("w8", {}, { worktree: wt });
    expect(r.url).toBeNull();
    expect(r.warnings.join(" ")).toContain("secret-pattern");
    expect(sh(`git ls-remote --heads ${origin}`, dir).out).not.toContain(
      "docs/plan-w8",
    );
    expect(patches).toEqual([]);
  });

  it("unresolvable: warns specifically, pushes nothing, no PR", async () => {
    // wrong branch checked out in the given worktree, and the convention path is blocked
    const wt = join(dir, "other");
    sh(`git worktree add -q -b unrelated ${wt} origin/main`);
    rmSync(wtDir, { recursive: true, force: true });
    writeFileSync(wtDir, "i am a file");
    const r2 = await run("w6", { "PLAN.md": "# P\n" }, { worktree: wt });
    expect(r2.url).toBeNull();
    const w = r2.warnings.join(" ");
    expect(w).toContain("is on unrelated");
    expect(w).toContain("creating one failed");
    expect(sh(`git ls-remote --heads ${origin}`, dir).out).not.toContain(
      "docs/plan-w6",
    );
  });
});
