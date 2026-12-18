import { describe, expect, it } from "bun:test";
import {
  formatSiblingLine,
  type GitResult,
  type GitRunner,
  type PrepareDeps,
  parseSiblingLine,
  prepareSiblings,
  selectSiblings,
} from "./prepare-review-siblings";
import type { RepoLookup } from "./review-visibility";

const ok = (stdout = ""): GitResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr = "boom"): GitResult => ({
  code: 1,
  stdout: "",
  stderr,
});

const publicLookup: RepoLookup = {
  repoVisibility: async () => "PUBLIC",
  isCrossRepository: async () => false,
};

/** Fake git: a clean clone on main at sha1 whose fetch/merge succeed. */
function cleanGit(calls: string[][] = []): GitRunner {
  return async (_dir, args) => {
    calls.push(args);
    const k = args.join(" ");
    if (k.startsWith("symbolic-ref --short refs/remotes/origin/HEAD"))
      return ok("origin/main\n");
    if (k.startsWith("symbolic-ref --short -q HEAD")) return ok("main\n");
    if (k.startsWith("rev-parse --git-path")) return ok(`.git/${args[2]}\n`);
    if (k.startsWith("status")) return ok("");
    if (k.startsWith("log -1")) return ok("sha1\t2026-01-02T03:04:05+00:00\n");
    return ok();
  };
}

function deps(over: Partial<PrepareDeps> = {}): PrepareDeps {
  return {
    scopedRepos: async () => ["o/pr", "o/a", "o/b"],
    repoDirs: () => [
      { repo: "o/pr", dir: "/w/pr" },
      { repo: "o/a", dir: "/w/a" },
      { repo: "o/b", dir: "/w/b" },
    ],
    lookup: publicLookup,
    git: cleanGit(),
    fileExists: () => false,
    limits: { perRepoMs: 1000, totalMs: 2000 },
    ...over,
  };
}

describe("selectSiblings", () => {
  it("drops the PR's own repo (case-insensitive) and duplicates", () => {
    expect(selectSiblings(["O/PR", "o/a", "o/a", "o/b"], "o/pr")).toEqual([
      "o/a",
      "o/b",
    ]);
  });
});

describe("line format", () => {
  it("round-trips a fresh entry", () => {
    const e = {
      repo: "o/a",
      dir: "/w/a",
      visibility: "public" as const,
      commit: "abc",
      commitDate: "2026-01-01T00:00:00+00:00",
      status: "fresh" as const,
    };
    expect(formatSiblingLine(e)).toBe(
      "o/a\t/w/a\tpublic\tabc\t2026-01-01T00:00:00+00:00\tfresh",
    );
    expect(parseSiblingLine(formatSiblingLine(e))).toEqual(e);
  });
  it("uses - for missing path/commit on unavailable entries", () => {
    const e = {
      repo: "o/a",
      dir: null,
      visibility: "private" as const,
      commit: null,
      commitDate: null,
      status: "unavailable" as const,
    };
    expect(formatSiblingLine(e)).toBe("o/a\t-\tprivate\t-\t-\tunavailable");
    expect(parseSiblingLine(formatSiblingLine(e))).toEqual(e);
  });
  it("returns null for malformed lines", () => {
    expect(parseSiblingLine("nonsense")).toBeNull();
    expect(parseSiblingLine("")).toBeNull();
  });
});

describe("prepareSiblings", () => {
  it("lists siblings excluding the PR repo, as fresh", async () => {
    const r = await prepareSiblings({ pr: 5, repo: "o/pr" }, deps());
    expect(r.siblings.map((s) => [s.repo, s.status, s.commit])).toEqual([
      ["o/a", "fresh", "sha1"],
      ["o/b", "fresh", "sha1"],
    ]);
  });

  it("never runs plain fetch or pull, and fetches only the default branch", async () => {
    const calls: string[][] = [];
    await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({ git: cleanGit(calls) }),
    );
    const fetches = calls.filter((c) => c.includes("fetch"));
    expect(fetches.length).toBe(2);
    for (const f of fetches) {
      expect(f).toContain("main");
      expect(f).toContain("--no-tags");
    }
    expect(calls.some((c) => c.includes("pull"))).toBe(false);
    expect(calls.some((c) => c.includes("worktree"))).toBe(false);
    expect(
      calls.some((c) => c.join(" ").includes("merge --ff-only origin/main")),
    ).toBe(true);
  });

  it("empty list when the agent config lookup fails", async () => {
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({ scopedRepos: async () => [] }),
    );
    expect(r.siblings).toEqual([]);
  });

  it("omits disallowed private siblings for a public fork PR", async () => {
    const lookup: RepoLookup = {
      repoVisibility: async (repo) => (repo === "o/a" ? "PRIVATE" : "PUBLIC"),
      isCrossRepository: async () => true,
    };
    const r = await prepareSiblings({ pr: 5, repo: "o/pr" }, deps({ lookup }));
    expect(r.siblings.map((s) => s.repo)).toEqual(["o/b"]);
    expect(JSON.stringify(r)).not.toContain("o/a");
  });

  it("offers no siblings in off mode", async () => {
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({ mode: "off" }),
    );
    expect(r.siblings).toEqual([]);
  });

  const privateA: RepoLookup = {
    repoVisibility: async (repo) =>
      repo === "o/a" ? "PRIVATE" : repo === "o/pr" ? "PUBLIC" : "PUBLIC",
    isCrossRepository: async () => false,
  };

  it("report: a public non-fork PR is not offered a private sibling (also the default)", async () => {
    for (const mode of ["report", undefined] as const) {
      const r = await prepareSiblings(
        { pr: 5, repo: "o/pr" },
        deps({ lookup: privateA, mode }),
      );
      expect(r.siblings.map((s) => s.repo)).toEqual(["o/b"]);
    }
  });

  it("report-private and enforce: a public non-fork PR is offered a private sibling", async () => {
    for (const mode of ["report-private", "enforce"] as const) {
      const r = await prepareSiblings(
        { pr: 5, repo: "o/pr" },
        deps({ lookup: privateA, mode }),
      );
      expect(r.siblings.map((s) => [s.repo, s.visibility])).toEqual([
        ["o/a", "private"],
        ["o/b", "public"],
      ]);
    }
  });

  it("does not touch a disallowed sibling's clone", async () => {
    const dirs: string[] = [];
    const lookup: RepoLookup = {
      repoVisibility: async (repo) => (repo === "o/a" ? "PRIVATE" : "PUBLIC"),
      isCrossRepository: async () => true,
    };
    const inner = cleanGit();
    await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        lookup,
        git: async (d, a, s) => {
          dirs.push(d);
          return inner(d, a, s);
        },
      }),
    );
    expect(dirs).not.toContain("/w/a");
  });

  it("marks a sibling with no clone dir as unavailable", async () => {
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({ repoDirs: () => [{ repo: "o/a", dir: "/w/a" }] }),
    );
    const b = r.siblings.find((s) => s.repo === "o/b");
    expect(b?.status).toBe("unavailable");
    expect(b?.dir).toBeNull();
  });

  it("marks unreadable clones unavailable", async () => {
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({ git: async () => fail("not a git repository") }),
    );
    expect(r.siblings.every((s) => s.status === "unavailable")).toBe(true);
  });

  it("leaves a clone on another branch stale without fetching", async () => {
    const calls: string[][] = [];
    const base = cleanGit(calls);
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        git: async (d, a, s) =>
          a.join(" ").startsWith("symbolic-ref --short -q HEAD")
            ? ok("feature\n")
            : base(d, a, s),
      }),
    );
    expect(r.siblings.every((s) => s.status === "stale")).toBe(true);
    expect(r.siblings[0].commit).toBe("sha1");
    expect(calls.some((c) => c.includes("fetch"))).toBe(false);
  });

  it("leaves a clone with modified tracked files stale", async () => {
    const base = cleanGit();
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        git: async (d, a, s) =>
          a[0] === "status" ? ok(" M file.txt\n") : base(d, a, s),
      }),
    );
    expect(r.siblings.every((s) => s.status === "stale")).toBe(true);
  });

  it("leaves a clone with a held git lock stale without running git fetch", async () => {
    const calls: string[][] = [];
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        git: cleanGit(calls),
        fileExists: (p) => p.endsWith("index.lock"),
      }),
    );
    expect(r.siblings.every((s) => s.status === "stale")).toBe(true);
    expect(calls.some((c) => c.includes("fetch"))).toBe(false);
  });

  it("marks diverged clones stale when ff-only merge fails", async () => {
    const base = cleanGit();
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        git: async (d, a, s) =>
          a[0] === "merge"
            ? fail("Not possible to fast-forward")
            : base(d, a, s),
      }),
    );
    expect(r.siblings.every((s) => s.status === "stale")).toBe(true);
  });

  it("marks a sibling stale when fetch fails", async () => {
    const base = cleanGit();
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        git: async (d, a, s) => (a[0] === "fetch" ? fail() : base(d, a, s)),
      }),
    );
    expect(r.siblings.every((s) => s.status === "stale")).toBe(true);
  });

  it("returns empty list plus a warning on unexpected error", async () => {
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        repoDirs: () => {
          throw new Error("kaput");
        },
      }),
    );
    expect(r.siblings).toEqual([]);
    expect(r.warnings.length).toBe(1);
    expect(r.warnings[0]).toContain("kaput");
  });

  it("aborts the signal for git calls at the per-repo limit", async () => {
    let aborted = false;
    const base = cleanGit();
    const start = Date.now();
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        limits: { perRepoMs: 50, totalMs: 1000 },
        git: (d, a, s) =>
          a[0] === "fetch"
            ? new Promise((res) =>
                s.addEventListener("abort", () => {
                  aborted = true;
                  res({ code: 137, stdout: "", stderr: "", timedOut: true });
                }),
              )
            : base(d, a, s),
      }),
    );
    expect(aborted).toBe(true);
    expect(Date.now() - start).toBeLessThan(900);
    expect(r.siblings.every((s) => s.status === "stale")).toBe(true);
  });

  it("aborts running git calls at the total limit", async () => {
    const signals: AbortSignal[] = [];
    const base = cleanGit();
    const start = Date.now();
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        // Per-repo timer is far away, so only the total deadline can abort.
        limits: { perRepoMs: 10_000, totalMs: 100 },
        git: (d, a, s) => {
          if (a[0] !== "fetch") return base(d, a, s);
          signals.push(s);
          return new Promise((res) =>
            s.addEventListener("abort", () =>
              res({ code: 137, stdout: "", stderr: "", timedOut: true }),
            ),
          );
        },
      }),
    );
    expect(Date.now() - start).toBeLessThan(900);
    expect(r.warnings.length).toBe(1);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it("does not start the merge when the budget ran out during fetch", async () => {
    const calls: string[][] = [];
    const base = cleanGit(calls);
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        limits: { perRepoMs: 50, totalMs: 1000 },
        // Fetch completes successfully, but only after the per-repo limit hit.
        git: (d, a, s) =>
          a[0] === "fetch"
            ? new Promise((res) =>
                s.addEventListener("abort", () => {
                  calls.push(a);
                  res(ok());
                }),
              )
            : base(d, a, s),
      }),
    );
    expect(r.siblings.every((s) => s.status === "stale")).toBe(true);
    expect(calls.some((c) => c[0] === "merge")).toBe(false);
  });

  it("does not kill a merge that is already running at the limit", async () => {
    let mergeSignalAborted = false;
    const base = cleanGit();
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        limits: { perRepoMs: 50, totalMs: 1000 },
        git: async (d, a, s) => {
          if (a[0] !== "merge") return base(d, a, s);
          // Outlive the per-repo limit, then report whether we were aborted.
          await new Promise((res) => setTimeout(res, 120));
          mergeSignalAborted = s.aborted;
          return ok();
        },
      }),
    );
    expect(mergeSignalAborted).toBe(false);
    expect(r.siblings.every((s) => s.status === "fresh")).toBe(true);
    expect(r.siblings[0].commit).toBe("sha1");
  });

  it("ends within the total limit even if a lookup hangs", async () => {
    const start = Date.now();
    const r = await prepareSiblings(
      { pr: 5, repo: "o/pr" },
      deps({
        limits: { perRepoMs: 50, totalMs: 100 },
        scopedRepos: () => new Promise(() => {}),
      }),
    );
    expect(Date.now() - start).toBeLessThan(900);
    expect(r.siblings).toEqual([]);
    expect(r.warnings.length).toBe(1);
  });
});
