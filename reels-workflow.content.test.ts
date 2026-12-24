/**
 * Content guard for .github/workflows/reels.yml, which rebuilds stale reels on
 * a pull request and commits them to its branch.
 *
 * The workflow runs the pull request's own build script, so the guards keep
 * that code away from the tokens: the build job has read-only access, its only
 * secret is a token that can read the private plugin's repository and nothing
 * else, it leaves no credentials on disk, and it never uploads the plugin (run
 * artifacts on a public repository are downloadable by anyone signed in). The
 * job that pushes checks out no pull request code to run, only copies in files
 * it has checked.
 *
 * Lives at the repo root (not under .github/) because `bun test` never walks
 * dot-directories.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type Job = {
  if?: string;
  needs?: string;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  "timeout-minutes"?: number;
  steps: Step[];
};
type Workflow = {
  on: { pull_request: { paths: string[] } };
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
};

const text = readFileSync(
  join(resolve(import.meta.dir), ".github/workflows/reels.yml"),
  "utf8",
);
const wf = Bun.YAML.parse(text) as Workflow;
const build = wf.jobs.build as Job;
const commit = wf.jobs.commit as Job;
const step = (job: Job, name: RegExp): Step => {
  const found = job.steps.find((s) => name.test(s.name ?? ""));
  if (!found) throw new Error(`no step found: ${name}`);
  return found;
};
const usesSecret = (s: Step) => JSON.stringify(s).includes("secrets.");

describe("reels workflow", () => {
  it("runs only on pull requests that touch a reel source or the build", () => {
    expect(Object.keys(wf.on)).toEqual(["pull_request"]);
    const paths = wf.on.pull_request.paths;
    for (const path of [
      "site/reels/**",
      "site/scripts/build-reel.ts",
      "site/scripts/reel-voice.ts",
      "site/scripts/reel-narrate.py",
      "site/scripts/reel-requirements.txt",
      ".github/workflows/reels.yml",
    ]) {
      expect(paths).toContain(path);
    }
    // A built reel must not re-trigger the build that wrote it.
    expect(paths.some((p) => p.startsWith("site/public"))).toBe(false);
  });

  it("grants read-only access everywhere and bounds every job", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    for (const job of [build, commit]) {
      expect(Object.values(job.permissions ?? {})).not.toContain("write");
      expect(job["timeout-minutes"]).toBeGreaterThan(0);
    }
  });

  it("skips pull requests from forks", () => {
    expect(build.if).toBe(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
    expect(commit.needs).toBe("build");
    expect(commit.if).toBe("needs.build.outputs.rebuilt == 'true'");
  });

  it("pins every action to a commit", () => {
    const uses = [...build.steps, ...commit.steps].flatMap((s) =>
      s.uses ? [s.uses] : [],
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) expect(ref).toMatch(/@[0-9a-f]{40}$/);
  });

  it("has no job besides build and commit", () => {
    expect(Object.keys(wf.jobs)).toEqual(["build", "commit"]);
  });

  it("the build job leaves no credentials on disk for pull request code", () => {
    const checkouts = build.steps.filter((s) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    expect(checkouts.map((s) => s.name)).toEqual([
      "Checkout the pull request head",
      "Checkout the sizzle plugin",
    ]);
    for (const checkout of checkouts) {
      expect(checkout.with?.["persist-credentials"]).toBe(false);
    }
    expect(build.needs).toBeUndefined();
    expect(step(build, /Build stale reels/).run).toBe(
      "bun scripts/build-reel.ts --stale",
    );
  });

  it("the build job's only secret is the read-only plugin token, used before any pull request code runs", () => {
    const withSecrets = build.steps.filter(usesSecret);
    expect(withSecrets.map((s) => s.name)).toEqual([
      "Checkout the sizzle plugin",
    ]);
    const checkout = withSecrets[0] as Step;
    expect(checkout.with?.token).toBe("${{ secrets.SIZZLE_READ_TOKEN }}");
    expect(checkout.with?.repository).toBe("${{ secrets.SIZZLE_REPOSITORY }}");
    expect(String(checkout.with?.ref)).toMatch(/^[0-9a-f]{40}$/);
    // The write-capable token never reaches the job that runs pull request code.
    expect(JSON.stringify(build)).not.toContain("DISPATCH_TOKEN");
    // Nothing from the pull request runs before the plugin checkout.
    const at = build.steps.indexOf(checkout);
    for (const s of build.steps.slice(0, at)) expect(s.run).toBeUndefined();
  });

  it("never uploads the private plugin as an artifact", () => {
    const uploads = [...build.steps, ...commit.steps].filter((s) =>
      s.uses?.startsWith("actions/upload-artifact@"),
    );
    expect(uploads.map((s) => s.with?.name)).toEqual(["rebuilt-reels"]);
    for (const upload of uploads) {
      expect(String(upload.with?.path)).not.toContain("sizzle");
    }
    expect(text).not.toContain("actions/download-artifact@");
  });

  it("installs only the hashed narration packages", () => {
    const install = step(build, /Install the narration tools/).run ?? "";
    expect(install).toContain(
      'pip" install --quiet --require-hashes -r site/scripts/reel-requirements.txt',
    );
    const reqs = readFileSync(
      join(resolve(import.meta.dir), "site/scripts/reel-requirements.txt"),
      "utf8",
    );
    const pins = reqs.split("\n").filter((l) => /^[A-Za-z0-9]/.test(l));
    expect(pins.length).toBeGreaterThan(2);
    for (const pin of pins) expect(pin).toMatch(/^[A-Za-z0-9._-]+==[^\s;]+/);
    // Every pinned package is followed by at least one sha256 hash.
    const blocks = reqs.split(/\n(?=[A-Za-z0-9])/).slice(1);
    for (const block of blocks.filter((b) => /^[A-Za-z0-9]/.test(b))) {
      expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    }
  });

  it("the smoke build lists every changed file and fails when the listing fails", () => {
    const smoke = step(build, /Smoke-build one reel/).run ?? "";
    expect(smoke).toContain("set -o pipefail");
    expect(smoke).toContain(
      `changed=$(gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER/files" --jq '.[].filename')`,
    );
    // `gh pr diff` stops with HTTP 406 above 300 files.
    expect(smoke).not.toMatch(/^[^#]*gh pr diff/m);
  });

  it("the job that pushes runs no code from the pull request", () => {
    const runs = commit.steps.map((s) => s.run ?? "").join("\n");
    expect(runs).not.toMatch(/\b(bun|bunx|npm|node|python3?|pip|task)\b/);
    // Branch name and commit reach the shell through env, never interpolated.
    expect(runs).not.toContain("${{");
    for (const job of [build, commit]) {
      for (const s of job.steps)
        expect(s.run ?? "").not.toContain("${{ github.event");
    }
  });

  it("commits only a checked reel page and its numbered audio clips", () => {
    const replace = step(commit, /Replace the rebuilt reels/).run ?? "";
    expect(replace).toContain("^[a-z0-9]+(-[a-z0-9]+)*$");
    expect(replace).toContain('[ ! -f "site/reels/$name.sizzle.json" ]');
    expect(replace).toContain("! \\( -type f -name '[0-9][0-9].m4a' \\)");
    expect(replace).toContain('[ -L "$page" ]');
    const adds = replace.match(/git add .*/g) ?? [];
    expect(adds).toEqual([
      'git add -A -- "site/public/reels/$name" "site/public/reels/$name.sizzle.html"',
    ]);
  });

  it("does not push over a branch that moved after the build started", () => {
    const names = commit.steps.map((s) => s.name);
    expect(names.indexOf("Stop when the branch has moved on")).toBe(1);
    for (const s of commit.steps.slice(2)) {
      expect(s.if).toBe("steps.head.outputs.current == 'true'");
    }
    const stop = step(commit, /Stop when the branch has moved on/);
    expect(stop.run).toContain('[ "$(git rev-parse HEAD)" = "$BUILT_SHA" ]');
    expect(commit.env?.BUILT_SHA).toBe(
      "${{ github.event.pull_request.head.sha }}",
    );
    expect(step(commit, /Commit and push/).run).toContain(
      'git push origin "HEAD:refs/heads/$BRANCH"',
    );
  });
});
