import { describe, expect, it } from "bun:test";
import {
  type Deps,
  type Exec,
  type ExecResult,
  type Options,
  openDocsPr,
  parseArgs,
  parseDocRef,
  parseWorktreeList,
  repoSlug,
} from "./open-docs-pr";

interface Call {
  cmd: string;
  args: string[];
  cwd?: string;
}

interface Scenario {
  /** `gh pr list` JSON per head branch. */
  prs?: Record<string, { state: string; url: string }>;
  noGh?: boolean;
  notGit?: boolean;
  /** Content `git diff --cached` prints. */
  diff?: string;
  /** `git diff --cached --quiet` exit code (0 = nothing staged). */
  quietCode?: number;
  pushCode?: number;
  prCreateUrl?: string;
  files?: string[];
  /** `git worktree list --porcelain` output. */
  worktrees?: string;
  /** `git rev-parse --show-toplevel` for -C <path> calls, by path. */
  tops?: Record<string, string>;
  originUrl?: string;
  worktreeAddCode?: number;
  /** `git branch -r --list` output. */
  remoteBranches?: string;
}

function harness(s: Scenario = {}) {
  const calls: Call[] = [];
  const patches: { url: string; body: string; auth: string }[] = [];
  const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
  const fail = (): ExecResult => ({ code: 1, stdout: "", stderr: "boom" });
  const exec: Exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts?.cwd });
    const line = args.join(" ");
    if (cmd === "git" && args[0] === "rev-parse")
      return s.notGit ? fail() : ok("/repo\n");
    if (cmd === "git" && args[2] === "rev-parse") {
      const top = s.tops?.[args[1] as string];
      return top ? ok(`${top}\n`) : fail();
    }
    if (cmd === "git" && line.includes("worktree list"))
      return ok(
        s.worktrees ?? "worktree /repo\nHEAD abc\nbranch refs/heads/main\n",
      );
    if (cmd === "git" && line.includes("remote get-url"))
      return ok(s.originUrl ?? "git@github.com:App-Vitals/Shipwright.git\n");
    if (cmd === "git" && line.includes("branch -r --list"))
      return ok(s.remoteBranches ?? "");
    if (cmd === "git" && line.includes("worktree add"))
      return s.worktreeAddCode ? fail() : ok();
    if (cmd === "gh" && args[0] === "--version") return s.noGh ? fail() : ok();
    if (cmd === "git" && line.includes("symbolic-ref"))
      return ok("origin/main\n");
    if (cmd === "gh" && args[0] === "pr" && args[1] === "list") {
      const head = args[args.indexOf("--head") + 1] as string;
      const pr = s.prs?.[head];
      return ok(JSON.stringify(pr ? [pr] : []));
    }
    if (cmd === "git" && line.includes("diff --cached --quiet"))
      return { code: s.quietCode ?? 1, stdout: "", stderr: "" };
    if (cmd === "git" && args.includes("diff") && args.includes("--cached"))
      return ok(s.diff ?? "+ok\n");
    if (cmd === "git" && args.includes("push"))
      return s.pushCode ? fail() : ok();
    if (cmd === "gh" && args[0] === "pr" && args[1] === "create")
      return ok(`${s.prCreateUrl ?? "https://github.com/o/r/pull/99"}\n`);
    return ok();
  };
  const existing = new Set(s.files ?? ["PLAN.md", "SPEC-0002.md"]);
  const deps: Deps = {
    exec,
    fs: {
      exists: (p) => existing.has(p.split("/").pop() as string),
      mkdirp: () => {},
      copy: () => {},
      readDir: () => ["PLAN.md", "SPEC-0002.md", "notes.txt"],
    },
    fetch: async (url, init) => {
      patches.push({
        url,
        body: init.body,
        auth: init.headers.Authorization as string,
      });
      return { ok: true, status: 200 };
    },
    storeUrl: "http://store/",
    storeToken: "tok",
    env: { HOME: "/home/u" },
  };
  return { deps, calls, patches };
}

const base: Options = {
  session: "s1",
  files: [],
  title: "docs(planning): add s1 plan",
  body: "b",
  docs: [
    { kind: "plan", number: 1, id: "P1" },
    { kind: "spec", number: 2, id: "S2" },
  ],
};

const ran = (calls: Call[], cmd: string, ...frag: string[]) =>
  calls.some((c) => c.cmd === cmd && frag.every((f) => c.args.includes(f)));

describe("open-docs-pr", () => {
  it("opens a new PR on docs/plan-{session} and PATCHes prUrl on every document", async () => {
    const h = harness();
    const r = await openDocsPr(base, h.deps);
    expect(r.url).toBe("https://github.com/o/r/pull/99");
    expect(r.branch).toBe("docs/plan-s1");
    expect(ran(h.calls, "gh", "pr", "create", "--label", "shipwright")).toBe(
      true,
    );
    expect(ran(h.calls, "git", "push", "-f")).toBe(true);
    expect(h.patches.map((p) => p.url)).toEqual([
      "http://store/documents/P1",
      "http://store/documents/S2",
    ]);
    expect(JSON.parse(h.patches[0]?.body ?? "{}")).toEqual({
      prUrl: "https://github.com/o/r/pull/99",
    });
    expect(h.patches[0]?.auth).toBe("Bearer tok");
    expect(r.patched).toEqual(["P1", "S2"]);
    // plain add of only the listed files, never -A
    expect(
      h.calls.some(
        (c) => c.cmd === "git" && c.args[2] === "add" && c.args[3] !== "-f",
      ),
    ).toBe(true);
    expect(ran(h.calls, "git", "add", "-f")).toBe(false);
    expect(h.calls.some((c) => c.args.includes("-A"))).toBe(false);
    expect(ran(h.calls, "git", "worktree", "remove")).toBe(false);
    expect(
      ran(
        h.calls,
        "git",
        "worktree",
        "add",
        "-B",
        "/home/u/worktrees/shipwright-docs-plan-s1",
      ),
    ).toBe(true);
    expect(r.notes.join(" ")).toContain("Created worktree");
  });

  it("reuses an open PR (no second PR, no force push) and still records prUrl", async () => {
    const h = harness({
      prs: {
        "docs/plan-s1": { state: "OPEN", url: "https://github.com/o/r/pull/7" },
      },
    });
    const r = await openDocsPr(base, h.deps);
    expect(r.url).toBe("https://github.com/o/r/pull/7");
    expect(ran(h.calls, "gh", "pr", "create")).toBe(false);
    expect(ran(h.calls, "git", "push", "-f")).toBe(false);
    expect(ran(h.calls, "git", "push")).toBe(true);
    expect(ran(h.calls, "git", "worktree", "add", "origin/docs/plan-s1")).toBe(
      true,
    );
    expect(r.patched).toEqual(["P1", "S2"]);
    expect(JSON.parse(h.patches[1]?.body ?? "{}").prUrl).toBe(
      "https://github.com/o/r/pull/7",
    );
  });

  it("records prUrl on an open PR even when nothing new was staged", async () => {
    const h = harness({
      quietCode: 0,
      prs: {
        "docs/plan-s1": { state: "OPEN", url: "https://github.com/o/r/pull/7" },
      },
    });
    const r = await openDocsPr(base, h.deps);
    expect(ran(h.calls, "git", "commit")).toBe(false);
    expect(r.url).toBe("https://github.com/o/r/pull/7");
    expect(r.patched).toEqual(["P1", "S2"]);
  });

  it("moves to docs/plan-{session}-2 when the earlier PR merged", async () => {
    const h = harness({
      prs: {
        "docs/plan-s1": {
          state: "MERGED",
          url: "https://github.com/o/r/pull/5",
        },
      },
    });
    const r = await openDocsPr(base, h.deps);
    expect(r.branch).toBe("docs/plan-s1-2");
    expect(ran(h.calls, "gh", "pr", "create", "docs/plan-s1-2")).toBe(true);
    expect(ran(h.calls, "git", "worktree", "add", "origin/main")).toBe(true);
  });

  it("skips merged and closed branches until one is open or unused", async () => {
    const h = harness({
      prs: {
        "docs/plan-s1": { state: "MERGED", url: "u1" },
        "docs/plan-s1-2": { state: "CLOSED", url: "u2" },
        "docs/plan-s1-3": {
          state: "OPEN",
          url: "https://github.com/o/r/pull/9",
        },
      },
    });
    const r = await openDocsPr(base, h.deps);
    expect(r.branch).toBe("docs/plan-s1-3");
    expect(r.url).toBe("https://github.com/o/r/pull/9");
  });

  it("a secret-pattern match blocks the commit, the PR and every PATCH", async () => {
    const h = harness({ diff: `+key ${"AKIA"}${"ABCDEFGHIJKLMNOP"}\n` });
    const r = await openDocsPr(base, h.deps);
    expect(r.url).toBeNull();
    expect(r.warnings.join(" ")).toContain("secret-pattern");
    expect(ran(h.calls, "git", "commit")).toBe(false);
    expect(ran(h.calls, "git", "push")).toBe(false);
    expect(h.patches).toEqual([]);
    expect(ran(h.calls, "git", "worktree", "remove")).toBe(false);
  });

  it("without gh it warns, opens nothing and never throws", async () => {
    const h = harness({ noGh: true });
    const r = await openDocsPr(base, h.deps);
    expect(r.url).toBeNull();
    expect(r.warnings[0]).toContain("gh unavailable");
    expect(h.patches).toEqual([]);
  });

  it("--worktree from a non-git cwd runs discovery against the worktree", async () => {
    const h = harness({
      notGit: true,
      worktrees: wtList("/w/x", "docs/plan-s1"),
      tops: { "/w/x": "/w/x" },
    });
    const r = await openDocsPr({ ...base, worktree: "/w/x" }, h.deps);
    expect(r.url).toBe("https://github.com/o/r/pull/99");
    expect(r.warnings).toEqual([]);
    // no cwd-based discovery; fetch and worktree list target the worktree
    expect(h.calls.some((c) => c.args[0] === "rev-parse")).toBe(false);
    expect(ran(h.calls, "git", "-C", "/w/x", "fetch")).toBe(true);
    expect(ran(h.calls, "git", "-C", "/w/x", "worktree", "list")).toBe(true);
    // gh pr list resolves the repo from the worktree, not the process cwd
    const prLists = h.calls.filter(
      (c) => c.cmd === "gh" && c.args[0] === "pr" && c.args[1] === "list",
    );
    expect(prLists.length).toBeGreaterThan(0);
    expect(prLists.every((c) => c.cwd === "/w/x")).toBe(true);
  });

  it("an invalid --worktree from a git cwd falls back to the cwd repo root", async () => {
    const h = harness({ worktrees: wtList("/w/s", "docs/plan-s1") });
    const r = await openDocsPr({ ...base, worktree: "/nope" }, h.deps);
    expect(r.url).toBe("https://github.com/o/r/pull/99");
    // the --worktree probe failed, so cwd discovery ran and won
    expect(ran(h.calls, "git", "-C", "/nope", "rev-parse")).toBe(true);
    expect(h.calls.some((c) => c.args[0] === "rev-parse")).toBe(true);
    expect(ran(h.calls, "git", "-C", "/repo", "fetch")).toBe(true);
    const prLists = h.calls.filter(
      (c) => c.cmd === "gh" && c.args[0] === "pr" && c.args[1] === "list",
    );
    expect(prLists.every((c) => c.cwd === "/repo")).toBe(true);
  });

  it("an invalid --worktree from a non-git cwd still skips", async () => {
    const h = harness({ notGit: true });
    const r = await openDocsPr({ ...base, worktree: "/nope" }, h.deps);
    expect(r.url).toBeNull();
    expect(r.warnings[0]).toContain("not a git checkout");
  });

  it("outside a git checkout it skips", async () => {
    const h = harness({ notGit: true });
    const r = await openDocsPr(base, h.deps);
    expect(r.url).toBeNull();
    expect(r.warnings[0]).toContain("not a git checkout");
  });

  it("a failed push opens no PR and records nothing", async () => {
    const h = harness({ pushCode: 1 });
    const r = await openDocsPr(base, h.deps);
    expect(r.url).toBeNull();
    expect(ran(h.calls, "gh", "pr", "create")).toBe(false);
    expect(h.patches).toEqual([]);
  });

  it("a PATCH failure is a warning, not an error", async () => {
    const h = harness();
    h.deps.fetch = async () => {
      throw new Error("down");
    };
    const r = await openDocsPr(base, h.deps);
    expect(r.url).toBe("https://github.com/o/r/pull/99");
    expect(r.patched).toEqual([]);
    expect(r.warnings.length).toBe(2);
  });

  it("an unexpected exec error is swallowed into a warning", async () => {
    const h = harness();
    h.deps.exec = async () => {
      throw new Error("spawn exploded");
    };
    const r = await openDocsPr(base, h.deps);
    expect(r.url).toBeNull();
    expect(r.warnings[0]).toContain("spawn exploded");
  });

  it("warns when the store env is unset but still returns the URL", async () => {
    const h = harness();
    h.deps.storeUrl = undefined;
    const r = await openDocsPr(base, h.deps);
    expect(r.url).toBe("https://github.com/o/r/pull/99");
    expect(r.warnings.join(" ")).toContain("unset");
  });

  it("with no --file it stages PLAN.md plus every SPEC-NNNN.md that exists; explicit files win", async () => {
    const h = harness();
    await openDocsPr(base, h.deps);
    const added = h.calls
      .filter(
        (c) => c.cmd === "git" && c.args[2] === "add" && c.args[3] !== "-f",
      )
      .map((c) => c.args[c.args.length - 1]);
    expect(added).toEqual(["planning/s1/PLAN.md", "planning/s1/SPEC-0002.md"]);

    const h2 = harness();
    await openDocsPr({ ...base, files: ["SPEC-0002.md"] }, h2.deps);
    const added2 = h2.calls
      .filter(
        (c) => c.cmd === "git" && c.args[2] === "add" && c.args[3] !== "-f",
      )
      .map((c) => c.args[c.args.length - 1]);
    expect(added2).toEqual(["planning/s1/SPEC-0002.md"]);
  });

  it("with no --file it also stages an existing ROADMAP.md, and not a missing one", async () => {
    const added = (calls: Call[]) =>
      calls
        .filter((c) => c.cmd === "git" && c.args[2] === "add")
        .map((c) => c.args[c.args.length - 1]);

    const h = harness({ files: ["PLAN.md", "SPEC-0002.md", "ROADMAP.md"] });
    await openDocsPr(base, h.deps);
    expect(added(h.calls)).toEqual([
      "planning/s1/PLAN.md",
      "planning/s1/ROADMAP.md",
      "planning/s1/SPEC-0002.md",
    ]);

    const h2 = harness();
    await openDocsPr(base, h2.deps);
    expect(added(h2.calls)).not.toContain("planning/s1/ROADMAP.md");
  });

  it("stages a roadmap named with --file and PATCHes nothing when no --doc is given", async () => {
    const h = harness({ files: ["ROADMAP.md"] });
    const r = await openDocsPr(
      { ...base, files: ["ROADMAP.md"], docs: [] },
      h.deps,
    );
    const added = h.calls
      .filter((c) => c.cmd === "git" && c.args[2] === "add")
      .map((c) => c.args[c.args.length - 1]);
    expect(added).toEqual(["planning/s1/ROADMAP.md"]);
    expect(r.url).toBe("https://github.com/o/r/pull/99");
    expect(h.patches).toEqual([]);
    expect(r.warnings).toEqual([]);
  });
});

describe("argument parsing", () => {
  it("parses doc refs", () => {
    expect(parseDocRef("spec:2:abc")).toEqual({
      kind: "spec",
      number: 2,
      id: "abc",
    });
    expect(parseDocRef("nope")).toBeNull();
  });

  it("parses a full command line", () => {
    const { options, errors } = parseArgs([
      "--session",
      "s1",
      "--title",
      "t",
      "--file",
      "SPEC-0002.md",
      "--doc",
      "spec:2:S2",
      "--doc",
      "plan:1:P1",
    ]);
    expect(errors).toEqual([]);
    expect(options?.files).toEqual(["SPEC-0002.md"]);
    expect(options?.docs.map((d) => d.id)).toEqual(["S2", "P1"]);
  });

  it("reports missing and malformed input without throwing", () => {
    const r = parseArgs(["--doc", "bad", "--wat"]);
    expect(r.options).toBeNull();
    expect(r.errors.length).toBe(4);
  });
});

const wtList = (path: string, branch: string) =>
  `worktree /repo\nHEAD a\nbranch refs/heads/main\n\nworktree ${path}\nHEAD b\nbranch refs/heads/${branch}\n`;
const addCalls = (calls: Call[]) =>
  calls.filter(
    (c) =>
      c.cmd === "git" && c.args.includes("worktree") && c.args.includes("add"),
  );
const added = (calls: Call[]) =>
  calls
    .filter((c) => c.cmd === "git" && c.args[2] === "add" && c.args[3] !== "-f")
    .map((c) => c.cwd ?? c.args[1]);

describe("worktree resolution order", () => {
  it("1: --worktree on the expected branch is used with no worktree add or note", async () => {
    const h = harness({
      worktrees: wtList("/w/x", "docs/plan-s1"),
      tops: { "/w/x": "/w/x" },
    });
    const r = await openDocsPr({ ...base, worktree: "/w/x" }, h.deps);
    expect(r.url).toBe("https://github.com/o/r/pull/99");
    expect(addCalls(h.calls)).toEqual([]);
    expect(r.notes).toEqual([]);
    expect(added(h.calls)).toEqual(["/w/x", "/w/x"]);
    expect(r.patched).toEqual(["P1", "S2"]);
  });

  it("2: a wrong --worktree falls back to the worktree holding the branch, with a note", async () => {
    const h = harness({
      worktrees:
        wtList("/w/y", "docs/plan-s1") +
        "\nworktree /w/z\nHEAD c\nbranch refs/heads/other\n",
      tops: { "/w/z": "/w/z" },
    });
    const r = await openDocsPr({ ...base, worktree: "/w/z" }, h.deps);
    expect(r.url).not.toBeNull();
    expect(addCalls(h.calls)).toEqual([]);
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toContain("/w/y");
    expect(r.notes[0]).toContain("/w/z is on other");
    expect(r.warnings).toEqual([]);
  });

  it("2: --branch only / session only find the existing worktree", async () => {
    const h = harness({ worktrees: wtList("/w/b", "docs/plan-custom") });
    const r = await openDocsPr({ ...base, branch: "docs/plan-custom" }, h.deps);
    expect(r.branch).toBe("docs/plan-custom");
    expect(addCalls(h.calls)).toEqual([]);
    expect(r.notes[0]).toContain("/w/b");

    const h2 = harness({ worktrees: wtList("/w/s", "docs/plan-s1") });
    const r2 = await openDocsPr(base, h2.deps);
    expect(addCalls(h2.calls)).toEqual([]);
    expect(r2.notes[0]).toContain("/w/s");
  });

  it("2: a worktree for the -2 branch is found when the first PR merged", async () => {
    const h = harness({
      worktrees: wtList("/w/2", "docs/plan-s1-2"),
      prs: { "docs/plan-s1": { state: "MERGED", url: "u" } },
    });
    const r = await openDocsPr(base, h.deps);
    expect(r.branch).toBe("docs/plan-s1-2");
    expect(addCalls(h.calls)).toEqual([]);
  });

  it("3: creates at $SHIPWRIGHT_WORKTREE_DIR/{slug}-docs-plan-{session}, lowercased slug", async () => {
    const h = harness();
    h.deps.env = { SHIPWRIGHT_WORKTREE_DIR: "/wd", HOME: "/home/u" };
    const r = await openDocsPr(base, h.deps);
    const add = addCalls(h.calls)[0];
    expect(add?.args.slice(-2)).toEqual([
      "/wd/shipwright-docs-plan-s1",
      "origin/main",
    ]);
    expect(add?.args).toContain("-B");
    expect(r.notes[0]).toContain("/wd/shipwright-docs-plan-s1");
  });

  it("3: resumes from origin/{branch} when it exists on the remote", async () => {
    const h = harness({ remoteBranches: "  origin/docs/plan-s1\n" });
    await openDocsPr(base, h.deps);
    expect(addCalls(h.calls)[0]?.args.slice(-1)).toEqual([
      "origin/docs/plan-s1",
    ]);
  });

  it("copies planning files from the invoking checkout only when it created the worktree", async () => {
    const copies: string[] = [];
    const h = harness();
    h.deps.fs.copy = (from, to) => void copies.push(`${from}->${to}`);
    await openDocsPr(base, h.deps);
    expect(copies[0]).toBe(
      "/repo/planning/s1/PLAN.md->/home/u/worktrees/shipwright-docs-plan-s1/planning/s1/PLAN.md",
    );

    const copies2: string[] = [];
    const h2 = harness({ worktrees: wtList("/w/s", "docs/plan-s1") });
    h2.deps.fs.copy = (from, to) => void copies2.push(`${from}->${to}`);
    await openDocsPr(base, h2.deps);
    expect(copies2).toEqual([]);
  });

  it("unresolvable: specific warning, nothing pushed, no PR, no PATCH", async () => {
    const h = harness({
      worktrees: wtList("/w/z", "other"),
      tops: { "/w/z": "/w/z" },
      worktreeAddCode: 1,
    });
    const r = await openDocsPr({ ...base, worktree: "/w/z" }, h.deps);
    expect(r.url).toBeNull();
    const w = r.warnings.join(" ");
    expect(w).toContain("--worktree /w/z is on other");
    expect(w).toContain("no existing worktree holds docs/plan-s1");
    expect(w).toContain("creating one failed");
    expect(ran(h.calls, "git", "push")).toBe(false);
    expect(h.patches).toEqual([]);
  });

  it("never removes a worktree", async () => {
    const h = harness();
    await openDocsPr(base, h.deps);
    expect(
      h.calls.some(
        (c) => c.args.includes("remove") || c.args.includes("prune"),
      ),
    ).toBe(false);
  });
});

describe("repo slug and worktree list parsing", () => {
  it("derives the slug from ssh and https remotes", () => {
    expect(repoSlug("git@github.com:App-Vitals/Shipwright.git\n")).toBe(
      "shipwright",
    );
    expect(repoSlug("https://github.com/o/My-Repo/")).toBe("my-repo");
  });
  it("parses porcelain output", () => {
    expect(parseWorktreeList(wtList("/w/x", "b"))).toEqual([
      { path: "/repo", branch: "main" },
      { path: "/w/x", branch: "b" },
    ]);
  });
  it("parses --worktree and --branch", () => {
    const { options } = parseArgs([
      "--session",
      "s",
      "--title",
      "t",
      "--worktree",
      "/w",
      "--branch",
      "docs/x",
    ]);
    expect(options?.worktree).toBe("/w");
    expect(options?.branch).toBe("docs/x");
    expect(
      parseArgs(["--session", "s", "--title", "t"]).options?.worktree,
    ).toBeUndefined();
  });
});
