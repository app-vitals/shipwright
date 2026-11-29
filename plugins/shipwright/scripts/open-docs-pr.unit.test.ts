import { describe, expect, it } from "bun:test";
import {
  type Deps,
  type Exec,
  type ExecResult,
  type Options,
  openDocsPr,
  parseArgs,
  parseDocRef,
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
      mkdtemp: () => "/tmp/x",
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
    expect(ran(h.calls, "gh", "pr", "create", "--label", "shipwright")).toBe(true);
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
    expect(h.calls.some((c) => c.cmd === "git" && c.args[2] === "add" && c.args[3] !== "-f")).toBe(true);
    expect(ran(h.calls, "git", "add", "-f")).toBe(false);
    expect(h.calls.some((c) => c.args.includes("-A"))).toBe(false);
    expect(ran(h.calls, "git", "worktree", "remove")).toBe(true);
  });

  it("reuses an open PR (no second PR, no force push) and still records prUrl", async () => {
    const h = harness({
      prs: { "docs/plan-s1": { state: "OPEN", url: "https://github.com/o/r/pull/7" } },
    });
    const r = await openDocsPr(base, h.deps);
    expect(r.url).toBe("https://github.com/o/r/pull/7");
    expect(ran(h.calls, "gh", "pr", "create")).toBe(false);
    expect(ran(h.calls, "git", "push", "-f")).toBe(false);
    expect(ran(h.calls, "git", "push")).toBe(true);
    expect(ran(h.calls, "git", "worktree", "add", "origin/docs/plan-s1")).toBe(true);
    expect(r.patched).toEqual(["P1", "S2"]);
    expect(JSON.parse(h.patches[1]?.body ?? "{}").prUrl).toBe(
      "https://github.com/o/r/pull/7",
    );
  });

  it("records prUrl on an open PR even when nothing new was staged", async () => {
    const h = harness({
      quietCode: 0,
      prs: { "docs/plan-s1": { state: "OPEN", url: "https://github.com/o/r/pull/7" } },
    });
    const r = await openDocsPr(base, h.deps);
    expect(ran(h.calls, "git", "commit")).toBe(false);
    expect(r.url).toBe("https://github.com/o/r/pull/7");
    expect(r.patched).toEqual(["P1", "S2"]);
  });

  it("moves to docs/plan-{session}-2 when the earlier PR merged", async () => {
    const h = harness({
      prs: { "docs/plan-s1": { state: "MERGED", url: "https://github.com/o/r/pull/5" } },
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
        "docs/plan-s1-3": { state: "OPEN", url: "https://github.com/o/r/pull/9" },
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
    expect(ran(h.calls, "git", "worktree", "remove")).toBe(true);
  });

  it("without gh it warns, opens nothing and never throws", async () => {
    const h = harness({ noGh: true });
    const r = await openDocsPr(base, h.deps);
    expect(r.url).toBeNull();
    expect(r.warnings[0]).toContain("gh unavailable");
    expect(h.patches).toEqual([]);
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
      .filter((c) => c.cmd === "git" && c.args[2] === "add" && c.args[3] !== "-f")
      .map((c) => c.args[c.args.length - 1]);
    expect(added).toEqual(["planning/s1/PLAN.md", "planning/s1/SPEC-0002.md"]);

    const h2 = harness();
    await openDocsPr({ ...base, files: ["SPEC-0002.md"] }, h2.deps);
    const added2 = h2.calls
      .filter((c) => c.cmd === "git" && c.args[2] === "add" && c.args[3] !== "-f")
      .map((c) => c.args[c.args.length - 1]);
    expect(added2).toEqual(["planning/s1/SPEC-0002.md"]);
  });
});

describe("argument parsing", () => {
  it("parses doc refs", () => {
    expect(parseDocRef("spec:2:abc")).toEqual({ kind: "spec", number: 2, id: "abc" });
    expect(parseDocRef("nope")).toBeNull();
  });

  it("parses a full command line", () => {
    const { options, errors } = parseArgs([
      "--session", "s1", "--title", "t", "--file", "SPEC-0002.md",
      "--doc", "spec:2:S2", "--doc", "plan:1:P1",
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
