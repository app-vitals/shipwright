/**
 * Content guard for .github/workflows/reels.yml, which rebuilds stale reels on
 * a pull request and commits them to its branch.
 *
 * The workflow runs the pull request's own build script, so the guards keep
 * that code away from the token that can push: the build job has read-only
 * access and leaves no credentials on disk, and the job that pushes checks out
 * no pull request code to run, only copies in files it has checked.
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

  it("the build job leaves no credentials on disk for pull request code", () => {
    const checkouts = build.steps.filter((s) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    expect(checkouts.length).toBe(2);
    for (const checkout of checkouts) {
      expect(checkout.with?.["persist-credentials"]).toBe(false);
    }
    // The only secret in the job is the token for the pinned plugin checkout.
    const withSecrets = build.steps.filter(usesSecret);
    expect(withSecrets.map((s) => s.name)).toEqual([
      "Checkout the sizzle plugin",
    ]);
    expect(String(withSecrets[0]?.with?.ref)).toMatch(/^[0-9a-f]{40}$/);
    expect(step(build, /Build stale reels/).run).toBe(
      "bun scripts/build-reel.ts --stale",
    );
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
    expect(step(commit, /Commit and push/).run).toContain(
      'git push origin "HEAD:refs/heads/$BRANCH"',
    );
  });
});
