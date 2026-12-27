import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT_ISOLATION_ENV } from "./test-env-preload.ts";

const TERM = "zorbleflux";
const SCRIPT = join(import.meta.dir, "check-private-terms.ts");

let repo: string;
let baseSha: string;
let headSha: string;

function git(args: string[], cwd = repo): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
  });
  if (r.exitCode !== 0) throw new Error("git failed");
  return r.stdout.toString().trim();
}

function check(cwd: string, env: Record<string, string>) {
  const r = Bun.spawnSync(["bun", SCRIPT], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ...GIT_ISOLATION_ENV,
      ...env,
    },
  });
  const all = `${r.stdout.toString()}\n${r.stderr.toString()}`;
  // The ::add-mask:: lines are the one permitted place a term appears.
  const visible = all
    .split("\n")
    .filter((l) => !l.startsWith("::add-mask::"))
    .join("\n");
  return { code: r.exitCode, all, visible };
}

function expectNoTerm(text: string) {
  const lower = text.toLowerCase();
  expect(lower).not.toContain(TERM);
  expect(lower).not.toContain(TERM.toUpperCase().toLowerCase());
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "private-terms-"));
  git(["init", "-q", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "clean\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  baseSha = git(["rev-parse", "HEAD"]);
  mkdirSync(join(repo, "planning"));
  writeFileSync(join(repo, "planning", "plan.md"), `line one\nmentions ${TERM.toUpperCase()} here\n`);
  git(["add", "."]);
  git(["commit", "-q", "-m", `note about ${TERM}`]);
  headSha = git(["rev-parse", "HEAD"]);
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe("check-private-terms (integration)", () => {
  test("skips and passes with no list", () => {
    const r = check(repo, {});
    expect(r.code).toBe(0);
    expect(r.all).toContain("skipped");
  });

  test("fails on planning file and commit with locations, no term in output", () => {
    const r = check(repo, { PRIVATE_TERMS: `${TERM}\n`, PR_BASE_SHA: baseSha, PR_HEAD_SHA: headSha });
    expect(r.code).toBe(1);
    expect(r.all.split("\n")[0]).toStartWith("::add-mask::");
    expect(r.visible).toContain("planning/plan.md:2");
    expect(r.visible).toContain(`commit ${headSha}`);
    expectNoTerm(r.visible);
  });

  test("fails on branch, PR title and body without leaking", () => {
    const clean = mkdtempSync(join(tmpdir(), "private-terms-clean-"));
    try {
      git(["init", "-q"], clean);
      writeFileSync(join(clean, "a.txt"), "ok\n");
      git(["add", "."], clean);
      const r = check(clean, {
        PRIVATE_TERMS: TERM,
        PR_HEAD_REF: `feature/${TERM}-x`,
        PR_TITLE: `Add ${TERM}`,
        PR_BODY: `ok\n${TERM}`,
      });
      expect(r.code).toBe(1);
      expect(r.visible).toContain("branch name");
      expect(r.visible).toContain("PR title");
      expect(r.visible).toContain("PR body line 2");
      expectNoTerm(r.visible);
    } finally {
      rmSync(clean, { recursive: true, force: true });
    }
  });

  test("redacts a tracked path containing a term", () => {
    const d = mkdtempSync(join(tmpdir(), "private-terms-path-"));
    try {
      git(["init", "-q"], d);
      writeFileSync(join(d, `${TERM}.txt`), `body ${TERM}\n`);
      git(["add", "."], d);
      const r = check(d, { PRIVATE_TERMS: TERM });
      expect(r.code).toBe(1);
      expect(r.visible).toContain("<redacted path>");
      expectNoTerm(r.visible);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("forced error (not a git repo) fails generically without leaking", () => {
    const d = mkdtempSync(join(tmpdir(), `private-terms-${TERM}-`));
    try {
      const r = check(d, { PRIVATE_TERMS: TERM, PR_BASE_SHA: "x", PR_HEAD_SHA: "y" });
      expect(r.code).toBe(1);
      expect(r.visible).toContain("internal error");
      expectNoTerm(r.visible);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("bad commit range fails generically", () => {
    const r = check(repo, { PRIVATE_TERMS: TERM, PR_BASE_SHA: `${TERM}-nope`, PR_HEAD_SHA: "HEAD" });
    expect(r.code).toBe(1);
    expect(r.visible).toContain("internal error");
    expectNoTerm(r.visible);
  });
});
