import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findMoved,
  type PrepareDeps,
  parseSiblingFile,
  prepareSiblings,
  realGit,
  run,
} from "./prepare-review-siblings";
import type { RepoLookup } from "./review-visibility";

/**
 * Real git against local fixture remotes. Each sibling clone's origin is a
 * local bare repo; "org/repo" names are attached through the injected repo
 * directory list.
 */

let tmp: string;
const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  }).trim();

/** Update a bare fixture remote from a seed checkout (fetch, not push). */
const publish = (remote: string, seed: string, branch: string) =>
  sh(remote, "fetch", "-q", seed, `+${branch}:${branch}`);

interface Fixture {
  repo: string;
  remote: string; // bare
  seed: string; // working copy used to push new commits
  clone: string;
}

function makeFixture(name: string): Fixture {
  const remote = join(tmp, `${name}.git`);
  const seed = join(tmp, `${name}-seed`);
  const clone = join(tmp, "repos", name);
  mkdirSync(join(tmp, "repos"), { recursive: true });
  sh(tmp, "init", "--bare", "-b", "main", remote);
  sh(tmp, "clone", remote, seed);
  sh(seed, "checkout", "-b", "main");
  writeFileSync(join(seed, "f.txt"), "one\n");
  sh(seed, "add", ".");
  sh(seed, "commit", "-m", "one");
  publish(remote, seed, "main");
  sh(tmp, "clone", remote, clone);
  return { repo: `org/${name}`, remote, seed, clone };
}

function advance(f: Fixture, file = "f.txt", content = "two\n"): string {
  writeFileSync(join(f.seed, file), content);
  sh(f.seed, "add", ".");
  sh(f.seed, "commit", "-m", `advance ${content.trim()}`);
  publish(f.remote, f.seed, "main");
  return sh(f.seed, "rev-parse", "HEAD");
}

const publicLookup: RepoLookup = {
  repoVisibility: async () => "PUBLIC",
  isCrossRepository: async () => false,
};

function deps(
  fixtures: Fixture[],
  over: Partial<PrepareDeps> = {},
): PrepareDeps {
  return {
    scopedRepos: async () => ["org/pr", ...fixtures.map((f) => f.repo)],
    repoDirs: () => fixtures.map((f) => ({ repo: f.repo, dir: f.clone })),
    lookup: publicLookup,
    git: realGit,
    fileExists: existsSync,
    limits: { perRepoMs: 10_000, totalMs: 20_000 },
    ...over,
  };
}

const head = (f: Fixture) => sh(f.clone, "rev-parse", "HEAD");
const input = { pr: 7, repo: "org/pr" };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "siblings-int-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("refresh", () => {
  it("fast-forwards both clones and does not download a non-default branch", async () => {
    const a = makeFixture("a");
    const b = makeFixture("b");
    const newA = advance(a);
    const newB = advance(b);
    // Large commit on a non-default branch of A.
    sh(a.seed, "checkout", "-b", "big");
    writeFileSync(join(a.seed, "big.bin"), "x".repeat(2_000_000));
    sh(a.seed, "add", ".");
    sh(a.seed, "commit", "-m", "big");
    publish(a.remote, a.seed, "big");
    const bigSha = sh(a.seed, "rev-parse", "HEAD");

    const r = await prepareSiblings(input, deps([a, b]));
    expect(r.siblings.map((s) => s.status)).toEqual(["fresh", "fresh"]);
    expect(head(a)).toBe(newA);
    expect(head(b)).toBe(newB);
    expect(r.siblings[0].commit).toBe(newA);
    expect(() => sh(a.clone, "cat-file", "-e", bigSha)).toThrow();
    expect(sh(a.clone, "branch", "-r")).not.toContain("big");
  });
});

describe("stale cases", () => {
  it("leaves modified, other-branch, diverged and locked clones untouched", async () => {
    const mod = makeFixture("mod");
    const br = makeFixture("br");
    const div = makeFixture("div");
    const lock = makeFixture("lock");
    for (const f of [mod, br, div, lock]) advance(f);

    writeFileSync(join(mod.clone, "f.txt"), "local edit\n");
    sh(br.clone, "checkout", "-b", "topic");
    writeFileSync(join(div.clone, "local.txt"), "x\n");
    sh(div.clone, "add", ".");
    sh(div.clone, "commit", "-m", "local");
    writeFileSync(join(lock.clone, ".git", "index.lock"), "");

    const before = Object.fromEntries(
      [mod, br, div, lock].map((f) => [f.repo, head(f)]),
    );
    const listing = () => readdirSync(tmp).sort().join(",");
    const dirsBefore = listing();
    const start = Date.now();
    const r = await prepareSiblings(input, deps([mod, br, div, lock]));
    expect(Date.now() - start).toBeLessThan(5000);

    for (const s of r.siblings) {
      expect(s.status).toBe("stale");
      expect(s.commit).toBe(before[s.repo]);
      expect(s.commitDate).toBeTruthy();
    }
    for (const f of [mod, br, div, lock]) expect(head(f)).toBe(before[f.repo]);
    expect(readFileSync(join(mod.clone, "f.txt"), "utf8")).toBe("local edit\n");
    expect(listing()).toBe(dirsBefore);
    expect(sh(lock.clone, "worktree", "list").split("\n").length).toBe(1);
  });
});

describe("hang", () => {
  it("stops a hanging remote at the per-repo limit", async () => {
    const hang = makeFixture("hang");
    const ok = makeFixture("ok");
    const newOk = advance(ok);
    const script = join(tmp, "hang.sh");
    writeFileSync(script, "#!/bin/sh\nsleep 300\n");
    execFileSync("chmod", ["+x", script]);
    sh(hang.clone, "config", "remote.origin.uploadpack", script);
    advance(hang);
    const stale = head(hang);

    const start = Date.now();
    const r = await prepareSiblings(
      input,
      deps([hang, ok], { limits: { perRepoMs: 500, totalMs: 5000 } }),
    );
    expect(Date.now() - start).toBeLessThan(4000);
    const byRepo = Object.fromEntries(r.siblings.map((s) => [s.repo, s]));
    expect(byRepo["org/hang"].status).toBe("stale");
    expect(byRepo["org/hang"].commit).toBe(stale);
    expect(byRepo["org/ok"].status).toBe("fresh");
    expect(head(ok)).toBe(newOk);
    // The killed fetch left no sleeping child behind.
    expect(Bun.spawnSync(["pgrep", "-f", script]).exitCode).toBe(1); // pgrep exit 1: no match
  }, 15_000);
});

describe("run + moved mode", () => {
  const io = {
    mkdirp: (d: string) => mkdirSync(d, { recursive: true }),
    writeFile: (p: string, c: string) => writeFileSync(p, c),
    readFile: (p: string) => {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return null;
      }
    },
  };

  it("writes the siblings file and reports commits that moved afterwards", async () => {
    const a = makeFixture("a");
    const b = makeFixture("b");
    const newA = advance(a);
    const root = join(tmp, "ws");
    const out = (await run(
      JSON.stringify({ pr: 7, repo: "org/pr", workspaceRoot: root }),
      { prepare: deps([a, b]), io, env: {} },
    )) as { siblings: unknown[]; file: string };
    expect(out.file).toBe(`${root}/state/reviews/pr_7_siblings.txt`);
    const content = readFileSync(out.file, "utf8");
    expect(content.split("\n")[0]).toBe("# mode: report");
    expect((out as { mode?: string }).mode).toBe("report");
    const entries = parseSiblingFile(content);
    expect(entries.map((e) => [e.repo, e.dir, e.commit, e.status])).toEqual([
      ["org/a", a.clone, newA, "fresh"],
      ["org/b", b.clone, head(b), "fresh"],
    ]);

    const none = (await run(
      JSON.stringify({ mode: "moved", pr: 7, workspaceRoot: root }),
      { prepare: deps([a, b]), io, env: {} },
    )) as { moved: unknown[] };
    expect(none.moved).toEqual([]);

    writeFileSync(join(b.clone, "n.txt"), "n\n");
    sh(b.clone, "add", ".");
    sh(b.clone, "commit", "-m", "moved");
    const moved = (await run(
      JSON.stringify({ mode: "moved", pr: 7, workspaceRoot: root }),
      { prepare: deps([a, b]), io, env: {} },
    )) as { moved: { repo: string; listed: string; now: string }[] };
    expect(moved.moved).toEqual([
      { repo: "org/b", listed: entries[1].commit as string, now: head(b) },
    ]);
  });

  it("SHIPWRIGHT_REVIEW_SIBLINGS=off writes a mode-only file and lists no siblings", async () => {
    const a = makeFixture("a");
    const before = head(a);
    advance(a);
    const root = join(tmp, "ws");
    const out = (await run(
      JSON.stringify({ pr: 7, repo: "org/pr", workspaceRoot: root }),
      { prepare: deps([a]), io, env: { SHIPWRIGHT_REVIEW_SIBLINGS: "off" } },
    )) as { mode: string; siblings: unknown[]; file: string };
    expect(out.mode).toBe("off");
    expect(out.siblings).toEqual([]);
    expect(readFileSync(out.file, "utf8")).toBe("# mode: off\n");
    // off does not touch the clone.
    expect(head(a)).toBe(before);
  });

  it("SHIPWRIGHT_REVIEW_SIBLINGS=report-private lists a private sibling on a public non-fork PR", async () => {
    const priv = makeFixture("priv");
    const root = join(tmp, "ws");
    const lookup: RepoLookup = {
      repoVisibility: async (repo) =>
        repo === "org/priv" ? "PRIVATE" : "PUBLIC",
      isCrossRepository: async () => false,
    };
    const raw = JSON.stringify({ pr: 7, repo: "org/pr", workspaceRoot: root });

    // Default (report) leaves the private sibling out.
    const report = (await run(raw, {
      prepare: deps([priv], { lookup }),
      io,
      env: {},
    })) as { mode: string; siblings: unknown[] };
    expect(report.mode).toBe("report");
    expect(report.siblings).toEqual([]);

    const out = (await run(raw, {
      prepare: deps([priv], { lookup }),
      io,
      env: { SHIPWRIGHT_REVIEW_SIBLINGS: "report-private" },
    })) as { mode: string; siblings: unknown[]; file: string };
    expect(out.mode).toBe("report-private");
    const content = readFileSync(out.file, "utf8");
    expect(content.split("\n")[0]).toBe("# mode: report-private");
    expect(
      parseSiblingFile(content).map((e) => [e.repo, e.visibility, e.status]),
    ).toEqual([["org/priv", "private", "fresh"]]);
  });

  it("findMoved reports an unreadable clone with now=null", async () => {
    const a = makeFixture("a");
    const entries = [
      {
        repo: a.repo,
        dir: join(tmp, "gone"),
        visibility: "public" as const,
        commit: head(a),
        commitDate: "d",
        status: "fresh" as const,
      },
    ];
    expect(await findMoved(entries, realGit)).toEqual([
      { repo: a.repo, listed: head(a), now: null },
    ]);
  });

  it("gives an empty list and a warning without a workspace root", async () => {
    const out = await run(JSON.stringify({ pr: 7, repo: "org/pr" }), {
      prepare: deps([]),
      io,
      env: {},
    });
    expect(out.siblings).toEqual([]);
    expect((out.warnings as string[]).length).toBe(1);
  });
});

describe("CLI", () => {
  it("exits 0 and prints one JSON object even on bad input", () => {
    const out = Bun.spawnSync(
      ["bun", join(import.meta.dir, "prepare-review-siblings.ts"), "not json"],
      { env: { ...process.env, AGENT_HOME: tmp }, stdout: "pipe" },
    );
    expect(out.exitCode).toBe(0);
    const parsed = JSON.parse(out.stdout.toString());
    expect(parsed.siblings).toEqual([]);
    expect(parsed.warnings.length).toBe(1);
  });
});
