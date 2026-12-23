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
type Step = { uses?: string; if?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
const mirror = Bun.YAML.parse(read("mirror-images.yml")) as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, { steps: Step[] }>;
};

describe("ci.yml mirror-sync job", () => {
  const job = ci.jobs["mirror-sync"];
  it("calls the mirror workflow", () => {
    expect(job.uses).toBe("./.github/workflows/mirror-images.yml");
  });
  it("is guarded by pull_request AND same-repo AND the dependency bot author", () => {
    expect(job.if).toBe(
      "github.event_name == 'pull_request' && " +
        "github.event.pull_request.head.repo.full_name == github.repository && " +
        "github.event.pull_request.user.login == 'renovate[bot]'",
    );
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
    expect(ci.jobs.changes.if).toBe("always() && needs.mirror-sync.result != 'cancelled'");
  });
  it("does not skip the e2e jobs when mirror-sync is skipped", () => {
    // A skipped ancestor fails the implicit success(), so these need always()
    // while still running only after ci passed.
    for (const id of ["e2e", "admin-e2e"]) {
      expect([ci.jobs[id].needs].flat()).toEqual(["ci"]);
      expect(ci.jobs[id].if).toBe("always() && needs.ci.result == 'success'");
    }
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
  it("runs sync.ts from the base sha and reads only the manifest from the PR head", () => {
    const jobs = Object.values(mirror.jobs);
    expect(jobs).toHaveLength(1);
    const steps = jobs[0].steps;
    const checkouts = steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkouts).toHaveLength(2);
    const [root, head] = checkouts;
    // Root checkout (where sync.ts runs from) is the trusted base sha on PRs.
    expect(root.if).toBeUndefined();
    expect(root.with?.path).toBeUndefined();
    expect(root.with?.ref).toBe(
      "${{ github.event_name == 'pull_request' && github.event.pull_request.base.sha || '' }}",
    );
    expect(root.with?.["persist-credentials"]).toBe(false);
    // PR head goes only to pr-head/, never the workspace root.
    expect(head.if).toBe("github.event_name == 'pull_request'");
    expect(head.with?.ref).toBe("${{ github.event.pull_request.head.sha }}");
    expect(head.with?.path).toBe("pr-head");
    expect(head.with?.["persist-credentials"]).toBe(false);
    expect(steps.indexOf(root)).toBeLessThan(steps.indexOf(head));
    const sync = steps.find((s) => s.run === "bun run mirror/sync.ts");
    expect(sync?.env?.MIRROR_PR_HEAD_MANIFEST).toBe(
      "${{ github.event_name == 'pull_request' && 'pr-head/mirror/images.json' || '' }}",
    );
  });
});
