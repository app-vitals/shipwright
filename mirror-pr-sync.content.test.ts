/**
 * Content guard for PR-mode mirror sync: ci.yml's `mirror-sync` job must only
 * run for same-repo PRs authored by the dependency bot, hold the only
 * packages: write grant, and finish before change detection (and so every
 * image-pulling job) starts. Lives at the repo root because `bun test` never
 * walks dot-directories.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir);
type Job = {
  if?: string;
  needs?: string | string[];
  uses?: string;
  permissions?: Record<string, string>;
};
const read = (f: string) => readFileSync(join(ROOT, ".github/workflows", f), "utf8");
const ci = Bun.YAML.parse(read("ci.yml")) as { permissions: Record<string, string>; jobs: Record<string, Job> };
const mirror = Bun.YAML.parse(read("mirror-images.yml")) as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
};

describe("ci.yml mirror-sync job", () => {
  const job = ci.jobs["mirror-sync"];
  it("calls the mirror workflow", () => {
    expect(job.uses).toBe("./.github/workflows/mirror-images.yml");
  });
  it("is guarded by pull_request, same-repo and the dependency bot author", () => {
    expect(job.if).toContain("github.event_name == 'pull_request'");
    expect(job.if).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(job.if).toContain("github.event.pull_request.user.login == 'renovate[bot]'");
  });
  it("is the only job granted packages: write, minimally", () => {
    expect(job.permissions).toEqual({ contents: "read", packages: "write" });
    expect(ci.permissions).toEqual({ contents: "read" });
    for (const [id, j] of Object.entries(ci.jobs)) {
      if (id !== "mirror-sync") expect(j.permissions?.packages).toBeUndefined();
    }
  });
  it("runs before change detection, the root of every other job", () => {
    expect([ci.jobs.changes.needs].flat()).toContain("mirror-sync");
  });
});

describe("mirror-images.yml PR mode", () => {
  it("is callable and keeps push, nightly and dispatch triggers", () => {
    for (const k of ["workflow_call", "workflow_dispatch", "push", "schedule"]) {
      expect(k in mirror.on).toBe(true);
    }
    expect("pull_request" in mirror.on).toBe(false);
  });
  it("keeps minimal permissions", () => {
    expect(mirror.permissions).toEqual({ contents: "read", packages: "write" });
  });
  it("runs sync.ts from the base sha and passes the PR manifest", () => {
    const text = read("mirror-images.yml");
    expect(text).toContain("github.event.pull_request.base.sha");
    expect(text).toContain("MIRROR_PR_HEAD_MANIFEST");
  });
});
