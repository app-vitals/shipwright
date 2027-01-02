/**
 * agent/src/coding/check-helpers.unit.test.ts
 *
 * Unit tests for resolveRepos() and createTaskStoreClient()
 * in check-helpers.ts. Ported from
 * plugins/shipwright/scripts/check-helpers.unit.test.ts — adapted so
 * createTaskStoreClient() tests inject a fake fetch function instead of
 * overriding globalThis.fetch (agent/src test isolation rule: no
 * global.fetch/global.* overrides).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCleanupMergedWorktreesRef } from "@app-vitals/agent-runtime/cleanup-merged-worktrees-ref";
import { createAllowSelfReviewRef } from "./allow-self-review-ref.ts";
import * as checkHelpers from "./check-helpers.ts";
import {
  classifyReviewState,
  createBundleCompleteQuery,
  createPrRecordQuery,
  createTaskStatusQuery,
  createTaskStoreClient,
  formatTaskBlockedReason,
  hasAnyReviewAtHead,
  isCleanApproveBody,
  isPrRecordBlockedForDispatch,
  isTaskBlockedForDispatch,
  isTaskStoreUnreachableError,
  isTerminalReviewLabel,
  parseCandidateId,
  readUnbundledBranches,
  redactBodySnippet,
  resolveAllRepos,
  resolveRepos,
  reviewsAtHeadCommit,
  VERDICT_TERMINAL_LABEL,
} from "./check-helpers.ts";
import type { PrReviewData, ReviewNode, ReviewThread } from "./check-patch.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create a fake git repo in dir/repoName with a remote origin URL. */
function makeGitClone(
  parentDir: string,
  repoName: string,
  remoteUrl: string,
): void {
  const repoDir = join(parentDir, repoName);
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  const gitConfig = `[core]
\trepositoryformatversion = 0
\tfilemode = true
[remote "origin"]
\turl = ${remoteUrl}
\tfetch = +refs/heads/*:refs/remotes/origin/*
[branch "main"]
\tremote = origin
\tmerge = refs/heads/main
`;
  writeFileSync(join(repoDir, ".git", "config"), gitConfig);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("resolveRepos", () => {
  let tmpDir: string;
  let savedEnv: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "resolve-repos-test-"));
    savedEnv = process.env.SHIPWRIGHT_REPOS_DIR;
    delete process.env.SHIPWRIGHT_REPOS_DIR;
  });

  afterEach(() => {
    if (savedEnv !== undefined) {
      process.env.SHIPWRIGHT_REPOS_DIR = savedEnv;
    } else {
      delete process.env.SHIPWRIGHT_REPOS_DIR;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("returns empty array when workspace has no repos/ dir and no env var", () => {
    const result = resolveRepos(tmpDir);
    expect(result).toEqual([]);
  });

  test("returns empty array when workspace repos/ dir exists but is empty", () => {
    mkdirSync(join(tmpDir, "repos"), { recursive: true });
    const result = resolveRepos(tmpDir);
    expect(result).toEqual([]);
  });

  test("parses HTTPS remote URL from git clone in repos/", () => {
    const reposDir = join(tmpDir, "repos");
    mkdirSync(reposDir, { recursive: true });
    makeGitClone(
      reposDir,
      "example-repo",
      "https://github.com/acme/example-repo.git",
    );
    const result = resolveRepos(tmpDir);
    expect(result).toContain("acme/example-repo");
  });

  test("parses SSH remote URL from git clone in repos/", () => {
    const reposDir = join(tmpDir, "repos");
    mkdirSync(reposDir, { recursive: true });
    makeGitClone(
      reposDir,
      "example-repo",
      "git@github.com:acme/example-repo.git",
    );
    const result = resolveRepos(tmpDir);
    expect(result).toContain("acme/example-repo");
  });

  test("parses HTTPS URL without .git suffix", () => {
    const reposDir = join(tmpDir, "repos");
    mkdirSync(reposDir, { recursive: true });
    makeGitClone(reposDir, "my-repo", "https://github.com/myorg/my-repo");
    const result = resolveRepos(tmpDir);
    expect(result).toContain("myorg/my-repo");
  });

  test("returns multiple repos when multiple git clones exist", () => {
    const reposDir = join(tmpDir, "repos");
    mkdirSync(reposDir, { recursive: true });
    makeGitClone(
      reposDir,
      "example-repo",
      "https://github.com/acme/example-repo.git",
    );
    makeGitClone(
      reposDir,
      "other-repo",
      "https://github.com/acme/other-repo.git",
    );
    const result = resolveRepos(tmpDir);
    expect(result).toContain("acme/example-repo");
    expect(result).toContain("acme/other-repo");
    expect(result).toHaveLength(2);
  });

  test("skips subdirs without .git directory", () => {
    const reposDir = join(tmpDir, "repos");
    mkdirSync(reposDir, { recursive: true });
    // Not a git clone — just a regular dir
    mkdirSync(join(reposDir, "not-a-repo"));
    makeGitClone(
      reposDir,
      "example-repo",
      "https://github.com/acme/example-repo.git",
    );
    const result = resolveRepos(tmpDir);
    expect(result).toHaveLength(1);
    expect(result).toContain("acme/example-repo");
  });

  test("falls back to SHIPWRIGHT_REPOS_DIR when repos/ is empty", () => {
    const reposDir = join(tmpDir, "repos");
    mkdirSync(reposDir, { recursive: true }); // empty repos/ dir

    const envReposDir = join(tmpDir, "env-repos");
    mkdirSync(envReposDir, { recursive: true });
    makeGitClone(
      envReposDir,
      "example-repo",
      "https://github.com/acme/example-repo.git",
    );

    process.env.SHIPWRIGHT_REPOS_DIR = envReposDir;
    const result = resolveRepos(tmpDir);
    expect(result).toContain("acme/example-repo");
  });

  test("falls back to SHIPWRIGHT_REPOS_DIR when repos/ does not exist", () => {
    // No repos/ dir at all
    const envReposDir = join(tmpDir, "env-repos");
    mkdirSync(envReposDir, { recursive: true });
    makeGitClone(
      envReposDir,
      "example-repo",
      "git@github.com:acme/example-repo.git",
    );

    process.env.SHIPWRIGHT_REPOS_DIR = envReposDir;
    const result = resolveRepos(tmpDir);
    expect(result).toContain("acme/example-repo");
  });

  test("repos/ takes priority over SHIPWRIGHT_REPOS_DIR when non-empty", () => {
    const reposDir = join(tmpDir, "repos");
    mkdirSync(reposDir, { recursive: true });
    makeGitClone(
      reposDir,
      "example-repo",
      "https://github.com/acme/example-repo.git",
    );

    const envReposDir = join(tmpDir, "env-repos");
    mkdirSync(envReposDir, { recursive: true });
    makeGitClone(
      envReposDir,
      "other-repo",
      "https://github.com/acme/other-repo.git",
    );

    process.env.SHIPWRIGHT_REPOS_DIR = envReposDir;
    const result = resolveRepos(tmpDir);
    // repos/ is non-empty, so env var is ignored
    expect(result).toContain("acme/example-repo");
    expect(result).not.toContain("acme/other-repo");
  });

  test("returns empty array when SHIPWRIGHT_REPOS_DIR points to nonexistent path", () => {
    process.env.SHIPWRIGHT_REPOS_DIR = "/no/such/path";
    const result = resolveRepos(tmpDir);
    expect(result).toEqual([]);
  });

  test("skips git clone with no remote origin configured", () => {
    const reposDir = join(tmpDir, "repos");
    mkdirSync(reposDir, { recursive: true });
    // Git dir without a remote
    const repoDir = join(reposDir, "no-remote");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    writeFileSync(
      join(repoDir, ".git", "config"),
      "[core]\n\trepositoryformatversion = 0\n",
    );

    const result = resolveRepos(tmpDir);
    expect(result).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// resolveAllRepos
// ---------------------------------------------------------------------------

describe("resolveAllRepos", () => {
  let tmpDir: string;
  let savedEnv: string | undefined;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "resolve-all-repos-test-"));
    savedEnv = process.env.SHIPWRIGHT_REPOS_DIR;
    delete process.env.SHIPWRIGHT_REPOS_DIR;
  });

  afterEach(() => {
    if (savedEnv !== undefined) {
      process.env.SHIPWRIGHT_REPOS_DIR = savedEnv;
    } else {
      delete process.env.SHIPWRIGHT_REPOS_DIR;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("returns scanned repos", () => {
    const reposDir = join(tmpDir, "repos");
    mkdirSync(reposDir, { recursive: true });
    makeGitClone(
      reposDir,
      "other-repo",
      "https://github.com/acme/other-repo.git",
    );
    expect(resolveAllRepos(tmpDir)).toEqual(["acme/other-repo"]);
  });
});

// ---------------------------------------------------------------------------
// resolveWorkspacePath
// ---------------------------------------------------------------------------

describe("resolveWorkspacePath", () => {
  let savedWorkspacePath: string | undefined;
  let savedAgentHome: string | undefined;

  beforeEach(() => {
    savedWorkspacePath = process.env.WORKSPACE_PATH;
    savedAgentHome = process.env.AGENT_HOME;
    delete process.env.WORKSPACE_PATH;
    delete process.env.AGENT_HOME;
  });

  afterEach(() => {
    if (savedWorkspacePath !== undefined) {
      process.env.WORKSPACE_PATH = savedWorkspacePath;
    } else {
      delete process.env.WORKSPACE_PATH;
    }
    if (savedAgentHome !== undefined) {
      process.env.AGENT_HOME = savedAgentHome;
    } else {
      delete process.env.AGENT_HOME;
    }
  });

  test("returns WORKSPACE_PATH when set, taking priority over AGENT_HOME", () => {
    process.env.WORKSPACE_PATH = "/explicit/workspace";
    process.env.AGENT_HOME = "/agent/home";
    expect(checkHelpers.resolveWorkspacePath()).toBe("/explicit/workspace");
  });

  test("derives from AGENT_HOME/workspace when WORKSPACE_PATH is unset", () => {
    process.env.AGENT_HOME = "/agent/home";
    expect(checkHelpers.resolveWorkspacePath()).toBe(
      join("/agent/home", "workspace"),
    );
  });

  test("throws when neither WORKSPACE_PATH nor AGENT_HOME is set", () => {
    expect(() => checkHelpers.resolveWorkspacePath()).toThrow(
      "AGENT_HOME is not set",
    );
  });
});

// ---------------------------------------------------------------------------
// readAllowSelfReview / readCleanupMergedWorktrees / readCleanupAfterDays
//
// ARD-1.1: the state/agent-policy.md file tier is gone — each reader is the
// synced ref value, else a hardcoded default while the ref has never synced
// (e.g. the config fetch keeps failing).
// ---------------------------------------------------------------------------

describe("readAllowSelfReview", () => {
  test("never-synced ref (config fetch failing) returns the hardcoded default false", async () => {
    expect(
      await checkHelpers.readAllowSelfReview(
        "/nonexistent",
        createAllowSelfReviewRef(),
      ),
    ).toBe(false);
  });

  test("DB-hit: an injected ref that has synced true is returned", async () => {
    const configRef = createAllowSelfReviewRef();
    configRef.set(true);
    expect(
      await checkHelpers.readAllowSelfReview("/nonexistent", configRef),
    ).toBe(true);
  });

  test("DB-hit: an injected ref that has synced false is returned", async () => {
    const configRef = createAllowSelfReviewRef();
    configRef.set(false);
    expect(
      await checkHelpers.readAllowSelfReview("/nonexistent", configRef),
    ).toBe(false);
  });
});

describe("readCleanupMergedWorktrees", () => {
  test("never-synced ref (config fetch failing) returns the hardcoded default true", async () => {
    expect(
      await checkHelpers.readCleanupMergedWorktrees(
        "/nonexistent",
        createCleanupMergedWorktreesRef(),
      ),
    ).toBe(true);
  });

  test("DB-hit: an injected ref that has synced false is returned", async () => {
    const configRef = createCleanupMergedWorktreesRef();
    configRef.set(false);
    expect(
      await checkHelpers.readCleanupMergedWorktrees("/nonexistent", configRef),
    ).toBe(false);
  });

  test("DB-hit: an injected ref that has synced true is returned", async () => {
    const configRef = createCleanupMergedWorktreesRef();
    configRef.set(true);
    expect(
      await checkHelpers.readCleanupMergedWorktrees("/nonexistent", configRef),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isMergeOnlyUpdate
// ---------------------------------------------------------------------------

describe("isMergeOnlyUpdate", () => {
  test("returns true when every commit after the anchor is a merge commit", async () => {
    const deps = {
      listPrCommits: async () => [
        { sha: "a", parents: [{ sha: "root" }] },
        { sha: "b", parents: [{ sha: "a" }, { sha: "other" }] },
        { sha: "c", parents: [{ sha: "b" }, { sha: "other2" }] },
      ],
    };
    expect(await checkHelpers.isMergeOnlyUpdate(1, "a", deps)).toBe(true);
  });

  test("returns false when a non-merge commit follows the anchor", async () => {
    const deps = {
      listPrCommits: async () => [
        { sha: "a", parents: [{ sha: "root" }] },
        { sha: "b", parents: [{ sha: "a" }] },
      ],
    };
    expect(await checkHelpers.isMergeOnlyUpdate(1, "a", deps)).toBe(false);
  });

  test("returns false when the anchor commit is not found", async () => {
    const deps = {
      listPrCommits: async () => [{ sha: "z", parents: [{ sha: "root" }] }],
    };
    expect(await checkHelpers.isMergeOnlyUpdate(1, "missing", deps)).toBe(
      false,
    );
  });

  test("returns false when there are no commits after the anchor", () => {
    const deps = {
      listPrCommits: async () => [{ sha: "a", parents: [{ sha: "root" }] }],
    };
    expect(checkHelpers.isMergeOnlyUpdate(1, "a", deps)).resolves.toBe(false);
  });

  test("returns false when listPrCommits throws", async () => {
    const deps = {
      listPrCommits: async () => {
        throw new Error("network error");
      },
    };
    expect(await checkHelpers.isMergeOnlyUpdate(1, "a", deps)).toBe(false);
  });

  test("passes the repo argument through to listPrCommits", async () => {
    let receivedRepo: string | undefined;
    const deps = {
      listPrCommits: async (_prNumber: number, repo?: string) => {
        receivedRepo = repo;
        return [
          { sha: "a", parents: [{ sha: "root" }] },
          { sha: "b", parents: [{ sha: "a" }, { sha: "other" }] },
        ];
      },
    };
    await checkHelpers.isMergeOnlyUpdate(1, "a", deps, "acme/example-repo");
    expect(receivedRepo).toBe("acme/example-repo");
  });
});

// ---------------------------------------------------------------------------
// createTaskStoreClient — query() response shape handling
// ---------------------------------------------------------------------------

describe("createTaskStoreClient query()", () => {
  const FAKE_TASK = {
    id: "T-1",
    title: "Do the thing",
    status: "pending" as const,
  };

  let savedEnv: { url?: string; token?: string };

  beforeEach(() => {
    savedEnv = {
      url: process.env.SHIPWRIGHT_TASK_STORE_URL,
      token: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
    };
    process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.com";
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
  });

  afterEach(() => {
    if (savedEnv.url !== undefined) {
      process.env.SHIPWRIGHT_TASK_STORE_URL = savedEnv.url;
    } else {
      delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    }
    if (savedEnv.token !== undefined) {
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN = savedEnv.token;
    } else {
      delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    }
  });

  test("unwraps { tasks } envelope from ?ready=true", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({ tasks: [FAKE_TASK], total: 1 }),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    const result = await client.query(new URLSearchParams({ ready: "true" }));
    expect(result).toEqual([FAKE_TASK]);
  });

  test("unwraps paginated { tasks } envelope (returned by ?status=...)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [FAKE_TASK],
          total: 1,
          limit: 50,
        }),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    const result = await client.query(
      new URLSearchParams({ status: "in_progress" }),
    );
    expect(result).toEqual([FAKE_TASK]);
  });

  test("returns empty array when paginated envelope has empty tasks list", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({ tasks: [], total: 0, limit: 50 }),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    const result = await client.query(
      new URLSearchParams({ status: "in_progress" }),
    );
    expect(result).toEqual([]);
  });

  test("throws on unrecognised response shape", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({ unexpected: true }),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.query(new URLSearchParams({ status: "in_progress" })),
    ).rejects.toThrow("Unexpected task-store response format");
  });

  test("accepts a legacy bare Task[] response", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => [FAKE_TASK],
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    const result = await client.query(new URLSearchParams({ ready: "true" }));
    expect(result).toEqual([FAKE_TASK]);
  });

  test("throws when the query response is not ok", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        text: async () => "",
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.query(new URLSearchParams({ ready: "true" })),
    ).rejects.toThrow("task-store GET /tasks");
  });

  test("attaches a truncated response body snippet to the thrown error", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        text: async () => '{"error":"database unreachable"}',
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.query(new URLSearchParams({ ready: "true" })),
    ).rejects.toThrow(/database unreachable/);
  });

  test("truncates a long response body attached to the thrown error", async () => {
    const longBody = "x".repeat(2000);
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        text: async () => longBody,
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    let caught: Error | undefined;
    try {
      await client.query(new URLSearchParams({ ready: "true" }));
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(caught?.message.length).toBeLessThan(longBody.length);
  });

  test("redacts credentials out of the response body snippet", async () => {
    // Shape of a Prisma P1013 error echoed verbatim by task-store's onError.
    const leakyBody = JSON.stringify({
      error:
        "P1013: the provided database string is invalid: postgresql://swuser:hunter2@db.internal:5432/task_store",
    });
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        text: async () => leakyBody,
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    let caught: Error | undefined;
    try {
      await client.query(new URLSearchParams({ ready: "true" }));
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    // The credentials are gone…
    expect(caught?.message).not.toContain("hunter2");
    expect(caught?.message).not.toContain("swuser");
    // …but the diagnostic remainder that motivated the snippet survives.
    expect(caught?.message).toContain("P1013");
    expect(caught?.message).toContain("db.internal:5432");
    expect(caught?.message).toContain("[Filtered]");
  });

  test("still throws the status-only error when reading the response body fails", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        text: async (): Promise<string> => {
          throw new Error("body already consumed");
        },
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.query(new URLSearchParams({ ready: "true" })),
    ).rejects.toThrow("task-store GET /tasks");
  });

  test("update() PATCHes the task and returns the parsed response", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return {
        ok: true,
        json: async () => ({ ...FAKE_TASK, status: "in_progress" }),
      } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    const result = await client.update("T-1", { status: "in_progress" });

    expect(capturedUrl).toBe("https://task-store.example.com/tasks/T-1");
    expect(capturedInit?.method).toBe("PATCH");
    expect(result).toEqual({ ...FAKE_TASK, status: "in_progress" });
  });

  test("throws when the update response is not ok", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 404,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.update("T-1", { status: "in_progress" }),
    ).rejects.toThrow("task-store PATCH /tasks/T-1");
  });

  // ─── getTask() (DTW-1.3) ──────────────────────────────────────────────────

  test("getTask() GETs /tasks/:id and returns the parsed task", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ...FAKE_TASK, status: "in_progress" }),
      } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    const result = await client.getTask("T-1");

    expect(capturedUrl).toBe("https://task-store.example.com/tasks/T-1");
    expect(capturedInit?.method ?? "GET").toBe("GET");
    expect(result).toEqual({ ...FAKE_TASK, status: "in_progress" });
  });

  test("getTask() returns null on 404", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 404,
        json: async () => ({ error: "not found" }),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.getTask("T-missing")).resolves.toBeNull();
  });

  test("getTask() throws on other non-ok statuses (e.g. 500)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.getTask("T-1")).rejects.toThrow(
      "task-store GET /tasks/T-1 → 500",
    );
  });

  // ─── heartbeatTask() (DTW-1.3) ────────────────────────────────────────────

  test("heartbeatTask() POSTs to /tasks/:id/heartbeat with a valid empty JSON body", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return { ok: true, status: 200, json: async () => FAKE_TASK } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.heartbeatTask("T-1");

    expect(capturedUrl).toBe(
      "https://task-store.example.com/tasks/T-1/heartbeat",
    );
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBe("{}");
  });

  test("heartbeatTask() throws on a non-ok status so the caller can stop resuming", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 403,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.heartbeatTask("T-1")).rejects.toThrow(
      "task-store POST /tasks/T-1/heartbeat → 403",
    );
  });

  // ─── getPr() (CRT-1.2) ────────────────────────────────────────────────────

  const FAKE_PR = {
    id: "clx0987654321",
    repo: "app-vitals/shipwright",
    prNumber: 42,
    commitSha: "abc123def456",
    reviewState: "pending",
    claimedBy: "agent-123",
  };

  test("getPr() GETs /prs/:id and returns the parsed PR", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ...FAKE_PR, reviewState: "approved" }),
      } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    const result = await client.getPr("clx0987654321");

    expect(capturedUrl).toBe(
      "https://task-store.example.com/prs/clx0987654321",
    );
    expect(capturedInit?.method ?? "GET").toBe("GET");
    expect(result).toEqual({ ...FAKE_PR, reviewState: "approved" });
  });

  test("getPr() returns null on 404", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 404,
        json: async () => ({ error: "not found" }),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.getPr("clx-missing")).resolves.toBeNull();
  });

  test("getPr() throws on other non-ok statuses (e.g. 500)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.getPr("clx0987654321")).rejects.toThrow(
      "task-store GET /prs/clx0987654321 → 500",
    );
  });

  // ─── heartbeatPr() (CRT-1.2) ──────────────────────────────────────────────

  test("heartbeatPr() POSTs to /prs/:id/heartbeat with a valid empty JSON body", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return { ok: true, status: 200, json: async () => FAKE_PR } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.heartbeatPr("clx0987654321");

    expect(capturedUrl).toBe(
      "https://task-store.example.com/prs/clx0987654321/heartbeat",
    );
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBe("{}");
  });

  test("heartbeatPr() throws on a non-ok status so the caller can stop resuming", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 403,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.heartbeatPr("clx0987654321")).rejects.toThrow(
      "task-store POST /prs/clx0987654321/heartbeat → 403",
    );
  });

  // ─── releasePr() (PRL-1.3) ────────────────────────────────────────────────

  test("releasePr() POSTs to /prs/:id/release with a valid empty JSON body", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return { ok: true, status: 200, json: async () => FAKE_PR } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.releasePr("clx0987654321");

    expect(capturedUrl).toBe(
      "https://task-store.example.com/prs/clx0987654321/release",
    );
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBe("{}");
  });

  test("releasePr() throws on a non-ok status", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 409,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.releasePr("clx0987654321")).rejects.toThrow(
      "task-store POST /prs/clx0987654321/release → 409",
    );
  });

  // ─── releaseTask() ────────────────────────────────────────────────────────

  test("releaseTask() POSTs to /tasks/:id/release with a valid empty JSON body", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.releaseTask("clx1234567890");

    expect(capturedUrl).toBe(
      "https://task-store.example.com/tasks/clx1234567890/release",
    );
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBe("{}");
  });

  test("releaseTask() throws on a non-ok status", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 409,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.releaseTask("clx1234567890")).rejects.toThrow(
      "task-store POST /tasks/clx1234567890/release → 409",
    );
  });

  test("claim() POSTs to /tasks/:id/claim", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return { ok: true, status: 200, json: async () => FAKE_TASK } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.claim("T-1");

    expect(capturedUrl).toBe("https://task-store.example.com/tasks/T-1/claim");
    expect(capturedInit?.method).toBe("POST");
    // headers always sets Content-Type: application/json — a truly empty
    // body would fail the server's JSON parse
    expect(capturedInit?.body).toBe("{}");
  });

  test("claim() returns true on 200", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => FAKE_TASK,
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.claim("T-1")).resolves.toBe(true);
  });

  test("claim() returns true on 201", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 201,
        json: async () => FAKE_TASK,
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.claim("T-1")).resolves.toBe(true);
  });

  test("claim() returns false on 409 (does not throw)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 409,
        json: async () => ({ error: "already claimed" }),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.claim("T-1")).resolves.toBe(false);
  });

  test("claim() throws on other non-ok statuses (e.g. 500)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.claim("T-1")).rejects.toThrow(
      "task-store POST /tasks/T-1/claim",
    );
  });

  // ─── claimPr() (CBD-1.3) ──────────────────────────────────────────────────

  test("claimPr() POSTs to /prs/claim with the right body", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return { ok: true, status: 200, json: async () => FAKE_PR } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.claimPr({
      repo: "app-vitals/shipwright",
      prNumber: 42,
      commitSha: "abc123def456",
      phase: "review",
    });

    expect(capturedUrl).toBe("https://task-store.example.com/prs/claim");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBe(
      JSON.stringify({
        repo: "app-vitals/shipwright",
        prNumber: 42,
        commitSha: "abc123def456",
        phase: "review",
      }),
    );
  });

  test("claimPr() forwards authorLogin/title and renames headRefName -> headRef in the outbound body (POM-1.2)", async () => {
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return { ok: true, status: 200, json: async () => FAKE_PR } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.claimPr({
      repo: "app-vitals/shipwright",
      prNumber: 42,
      commitSha: "abc123def456",
      phase: "review",
      authorLogin: "octocat",
      headRefName: "feat/some-branch",
      title: "Add the origin metrics dimension",
    });

    const sentBody = JSON.parse(capturedInit?.body as string);
    expect(sentBody).toEqual({
      repo: "app-vitals/shipwright",
      prNumber: 42,
      commitSha: "abc123def456",
      phase: "review",
      authorLogin: "octocat",
      headRef: "feat/some-branch",
      title: "Add the origin metrics dimension",
    });
    // The client-side field name must never leak into the outbound request.
    expect(sentBody.headRefName).toBeUndefined();
  });

  test("claimPr() forwards authorIsBot/hasAutomatedLabel/hasShipwrightLabel in the outbound body (POF-1.2)", async () => {
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return { ok: true, status: 200, json: async () => FAKE_PR } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.claimPr({
      repo: "app-vitals/shipwright",
      prNumber: 42,
      commitSha: "abc123def456",
      phase: "review",
      authorIsBot: true,
      hasAutomatedLabel: false,
      hasShipwrightLabel: true,
    });

    const sentBody = JSON.parse(capturedInit?.body as string);
    expect(sentBody).toEqual({
      repo: "app-vitals/shipwright",
      prNumber: 42,
      commitSha: "abc123def456",
      phase: "review",
      authorIsBot: true,
      hasAutomatedLabel: false,
      hasShipwrightLabel: true,
    });
  });

  test("claimPr() omits authorLogin/headRef/title from the outbound body when not supplied", async () => {
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return { ok: true, status: 200, json: async () => FAKE_PR } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.claimPr({
      repo: "app-vitals/shipwright",
      prNumber: 42,
      commitSha: "abc123def456",
      phase: "review",
    });

    const sentBody = JSON.parse(capturedInit?.body as string);
    expect("authorLogin" in sentBody).toBe(false);
    expect("headRef" in sentBody).toBe(false);
    expect("headRefName" in sentBody).toBe(false);
    expect("title" in sentBody).toBe(false);
  });

  test("claimPr() returns {id, commitSha} on 200", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => FAKE_PR,
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.claimPr({
        repo: "app-vitals/shipwright",
        prNumber: 42,
        commitSha: "abc123def456",
        phase: "review",
      }),
    ).resolves.toEqual({ id: "clx0987654321", commitSha: "abc123def456" });
  });

  test("claimPr() returns {id, commitSha} on 201", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 201,
        json: async () => FAKE_PR,
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.claimPr({
        repo: "app-vitals/shipwright",
        prNumber: 42,
        commitSha: "abc123def456",
        phase: "merge",
      }),
    ).resolves.toEqual({ id: "clx0987654321", commitSha: "abc123def456" });
  });

  test("claimPr() falls back to the request commitSha when the response omits it", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ ...FAKE_PR, commitSha: null }),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.claimPr({
        repo: "app-vitals/shipwright",
        prNumber: 42,
        commitSha: "abc123def456",
        phase: "patch",
      }),
    ).resolves.toEqual({ id: "clx0987654321", commitSha: "abc123def456" });
  });

  test("claimPr() returns null on 409 (does not throw)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 409,
        json: async () => ({ error: "already claimed" }),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.claimPr({
        repo: "app-vitals/shipwright",
        prNumber: 42,
        commitSha: "abc123def456",
        phase: "review",
      }),
    ).resolves.toBeNull();
  });

  test("claimPr() throws on other non-ok statuses (e.g. 500)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.claimPr({
        repo: "app-vitals/shipwright",
        prNumber: 42,
        commitSha: "abc123def456",
        phase: "review",
      }),
    ).rejects.toThrow("task-store POST /prs/claim → 500");
  });

  // ─── recordSkip() / resetSkip() (SKT-2.1) ──────────────────────────────────
  //
  // Unlike claim/claimPr/update, these two methods must NEVER throw — they're
  // called fire-and-forget from the loop orchestrator's dispatch path, and a
  // task-store error here must not abort or delay the dispatch loop.

  test("recordSkip() POSTs to /tasks/:id/skip for itemType 'task'", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.recordSkip("task", "SKT-2.1");

    expect(capturedUrl).toBe(
      "https://task-store.example.com/tasks/SKT-2.1/skip",
    );
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBe("{}");
  });

  test("recordSkip() forwards a supplied reason as the JSON body (SRB-1.1)", async () => {
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.recordSkip(
      "task",
      "SKT-2.1",
      "dev-task:deferred:unmet-hidden-requirement",
    );

    expect(capturedInit?.body).toBe(
      JSON.stringify({ reason: "dev-task:deferred:unmet-hidden-requirement" }),
    );
  });

  test("blockPr() PATCHes blocked + reason, and blockedHeadSha only when supplied (POH-2.2)", async () => {
    const bodies: unknown[] = [];
    const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.blockPr(
      "rec-1",
      "acme/x",
      "why",
      "patch_no_progress",
      "sha-A",
    );
    await client.blockPr("rec-1", "acme/x", "why", "patch_no_progress");

    expect(bodies).toEqual([
      {
        repo: "acme/x",
        blocked: true,
        blockedReason: "why",
        reasonCode: "patch_no_progress",
        blockedHeadSha: "sha-A",
      },
      {
        repo: "acme/x",
        blocked: true,
        blockedReason: "why",
        reasonCode: "patch_no_progress",
      },
    ]);
  });

  test("recordSkip() POSTs to /prs/:id/skip for itemType 'pr'", async () => {
    let capturedUrl: string | undefined;
    const fakeFetch = (async (url: RequestInfo | URL) => {
      capturedUrl = String(url);
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.recordSkip("pr", "clx-record-id");

    expect(capturedUrl).toBe(
      "https://task-store.example.com/prs/clx-record-id/skip",
    );
  });

  test("recordSkip() forwards a supplied reason to /prs/:id/skip for itemType 'pr'", async () => {
    let capturedBody: unknown;
    const fakeFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = init?.body;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.recordSkip("pr", "clx-record-id", "no-progress");

    expect(capturedBody).toBe(JSON.stringify({ reason: "no-progress" }));
  });

  test("resetSkip() POSTs to /tasks/:id/skip/reset for itemType 'task'", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.resetSkip("task", "SKT-2.1");

    expect(capturedUrl).toBe(
      "https://task-store.example.com/tasks/SKT-2.1/skip/reset",
    );
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBe("{}");
  });

  test("resetSkip() POSTs to /prs/:id/skip/reset for itemType 'pr'", async () => {
    let capturedUrl: string | undefined;
    const fakeFetch = (async (url: RequestInfo | URL) => {
      capturedUrl = String(url);
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.resetSkip("pr", "clx-record-id");

    expect(capturedUrl).toBe(
      "https://task-store.example.com/prs/clx-record-id/skip/reset",
    );
  });

  test("recordSkip() swallows a non-ok HTTP response (does not throw)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.recordSkip("task", "SKT-2.1")).resolves.toBeUndefined();
  });

  test("recordSkip() swallows a network error (does not throw)", async () => {
    const fakeFetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.recordSkip("pr", "clx-record-id"),
    ).resolves.toBeUndefined();
  });

  test("resetSkip() swallows a non-ok HTTP response (does not throw)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(client.resetSkip("task", "SKT-2.1")).resolves.toBeUndefined();
  });

  test("resetSkip() swallows a network error (does not throw)", async () => {
    const fakeFetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.resetSkip("pr", "clx-record-id"),
    ).resolves.toBeUndefined();
  });

  test("recordClosingMessage() POSTs to /tasks/:id/closing-message for kind 'task'", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    const body = { runId: "r", phase: "dev-task", message: "m" };
    await client.recordClosingMessage("task", "t1", body);

    expect(capturedUrl).toBe(
      "https://task-store.example.com/tasks/t1/closing-message",
    );
    expect(capturedInit?.method).toBe("POST");
    expect(JSON.parse(String(capturedInit?.body))).toEqual(body);
  });

  test("recordClosingMessage() POSTs to /prs/:id/closing-message for kind 'pr'", async () => {
    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fakeFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await client.recordClosingMessage("pr", "clx-record-id", {
      runId: "r",
      phase: "review",
      message: "m",
    });

    expect(capturedUrl).toBe(
      "https://task-store.example.com/prs/clx-record-id/closing-message",
    );
    expect(capturedInit?.method).toBe("POST");
  });

  test("recordClosingMessage() throws on a non-ok response", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 404,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const client = createTaskStoreClient({ fetchFn: fakeFetch });
    await expect(
      client.recordClosingMessage("task", "t1", { message: "m" }),
    ).rejects.toThrow("task-store POST /tasks/t1/closing-message → 404");
  });
});

// ---------------------------------------------------------------------------
// parseCandidateId
// ---------------------------------------------------------------------------

describe("parseCandidateId", () => {
  test("splits a valid org/repo#number id", () => {
    expect(parseCandidateId("app-vitals/shipwright#42")).toEqual({
      repo: "app-vitals/shipwright",
      prNumber: 42,
    });
  });

  test("handles a bare repo name without an org", () => {
    expect(parseCandidateId("shipwright#7")).toEqual({
      repo: "shipwright",
      prNumber: 7,
    });
  });

  test("returns null when there is no '#'", () => {
    expect(parseCandidateId("app-vitals/shipwright")).toBeNull();
  });

  test("returns null when the repo part is empty", () => {
    expect(parseCandidateId("#42")).toBeNull();
  });

  test("returns null when the number part is not an integer", () => {
    expect(parseCandidateId("app-vitals/shipwright#abc")).toBeNull();
    expect(parseCandidateId("app-vitals/shipwright#4.5")).toBeNull();
    expect(parseCandidateId("app-vitals/shipwright#")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// createTaskStatusQuery
// ---------------------------------------------------------------------------

describe("createTaskStatusQuery", () => {
  let savedEnv: { url?: string; token?: string };

  beforeEach(() => {
    savedEnv = {
      url: process.env.SHIPWRIGHT_TASK_STORE_URL,
      token: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
    };
    process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.com";
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
  });

  afterEach(() => {
    if (savedEnv.url !== undefined) {
      process.env.SHIPWRIGHT_TASK_STORE_URL = savedEnv.url;
    } else {
      delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    }
    if (savedEnv.token !== undefined) {
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN = savedEnv.token;
    } else {
      delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    }
  });

  test("returns { status, createdAt } when a linked task is found with both fields present", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            {
              id: "T-1",
              title: "Do the thing",
              status: "in_progress",
              createdAt: "2026-05-01T00:00:00.000Z",
            },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(result).toEqual({
      status: "in_progress",
      createdAt: "2026-05-01T00:00:00.000Z",
      priority: "medium",
    });
  });

  test("reports the highest priority across bundled linked tasks", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            { id: "T-1", title: "a", status: "pending", priority: "low" },
            { id: "T-2", title: "b", status: "pending", priority: "high" },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(result?.priority).toBe("high");
  });

  test("returns { status, createdAt: undefined } when the matched task has no createdAt", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [{ id: "T-1", title: "Do the thing", status: "pending" }],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(result).toEqual({
      status: "pending",
      createdAt: undefined,
      priority: "medium",
    });
  });

  test("returns null when no linked task is found (empty tasks array)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({ tasks: [] }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(result).toBeNull();
  });

  test("throws when the lookup response is not ok (fail-closed)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    await expect(query("acme/example-repo", 42)).rejects.toThrow(
      "task-store GET /tasks",
    );
  });

  test("throws when SHIPWRIGHT_TASK_STORE_URL/TOKEN are not configured", async () => {
    delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;

    const query = createTaskStatusQuery();
    await expect(query("acme/example-repo", 42)).rejects.toThrow(
      "SHIPWRIGHT_TASK_STORE_URL/SHIPWRIGHT_TASK_STORE_TOKEN not configured",
    );
  });

  // ─── PTL-1.1: multi-task-aware lookup + OR-blocked semantics ──────────────
  //
  // GET /tasks?repo=&pr= can return MORE than one task for the same
  // (repo, pr) — a bundle where several tasks share one PR (91/1294 linked
  // groups, ~7%, per the live task-store). Taking only tasks[0] means a
  // blocked bundle-mate can be silently missed depending on API return
  // order. These tests pin down the OR-across-all-matches behavior:
  // isTaskBlockedForDispatch on the returned LinkedTaskInfo must be true if
  // ANY matched task has status:"blocked" (hitl never gates), regardless of which
  // position it appears in.

  test("bundle: blockingTasks carries the ids of the blocked tasks only; hitl:true does not contribute (TLH-1.2)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            { id: "T-1", title: "a", status: "pr_open", hitl: false },
            { id: "T-2", title: "b", status: "pr_open", hitl: true },
            { id: "T-3", title: "c", status: "blocked" },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(result?.blockingTasks).toEqual([{ id: "T-3", status: "blocked" }]);
    expect(formatTaskBlockedReason(result)).toBe(
      "task-blocked:T-3(status=blocked)",
    );
  });

  test("formatTaskBlockedReason falls back to bare task-blocked without ids", () => {
    expect(formatTaskBlockedReason(null)).toBe("task-blocked");
    expect(formatTaskBlockedReason({ blockingTasks: [] })).toBe("task-blocked");
  });

  test("bundle: only the SECOND of two matched tasks is hitl:true — result is NOT blocked (hitl is not a PR gate)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            {
              id: "T-1",
              title: "First bundle-mate",
              status: "pr_open",
              createdAt: "2026-05-01T00:00:00.000Z",
              hitl: false,
            },
            {
              id: "T-2",
              title: "Second bundle-mate",
              status: "pr_open",
              createdAt: "2026-05-02T00:00:00.000Z",
              hitl: true,
            },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(result).not.toBeNull();
    expect(isTaskBlockedForDispatch(result)).toBe(false);
  });

  test("bundle: only the SECOND of two matched tasks has status:'blocked' — result still reports blocked (OR across all matches)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            {
              id: "T-1",
              title: "First bundle-mate",
              status: "pr_open",
              createdAt: "2026-05-01T00:00:00.000Z",
              hitl: false,
            },
            {
              id: "T-2",
              title: "Second bundle-mate",
              status: "blocked",
              createdAt: "2026-05-02T00:00:00.000Z",
              hitl: false,
            },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(result).not.toBeNull();
    expect(isTaskBlockedForDispatch(result)).toBe(true);
  });

  test("bundle: neither of two matched tasks is hitl/blocked — result is not blocked", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            {
              id: "T-1",
              title: "First bundle-mate",
              status: "pr_open",
              createdAt: "2026-05-01T00:00:00.000Z",
              hitl: false,
            },
            {
              id: "T-2",
              title: "Second bundle-mate",
              status: "in_progress",
              createdAt: "2026-05-02T00:00:00.000Z",
              hitl: false,
            },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(result).not.toBeNull();
    expect(isTaskBlockedForDispatch(result)).toBe(false);
  });

  test("single matched hitl:true pr_open task does NOT block its PR", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            {
              id: "T-1",
              title: "Solo task",
              status: "pr_open",
              createdAt: "2026-05-01T00:00:00.000Z",
              hitl: true,
            },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(isTaskBlockedForDispatch(result)).toBe(false);
  });

  test("terminal done hitl:true task alongside pr_open hitl:false task does not block (TLH-1.1)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            {
              id: "T-1",
              title: "Task 1",
              status: "done",
              createdAt: "2026-05-01T00:00:00.000Z",
              hitl: true,
            },
            {
              id: "T-2",
              title: "Task 2",
              status: "pr_open",
              createdAt: "2026-05-02T00:00:00.000Z",
              hitl: false,
            },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(isTaskBlockedForDispatch(result)).toBe(false);
  });

  test("terminal merged hitl:true task listed after pr_open hitl:false task does not block (TLH-1.1)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            {
              id: "T-1",
              title: "Task 1",
              status: "pr_open",
              createdAt: "2026-05-01T00:00:00.000Z",
              hitl: false,
            },
            {
              id: "T-2",
              title: "Task 2",
              status: "merged",
              createdAt: "2026-05-02T00:00:00.000Z",
              hitl: true,
            },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(isTaskBlockedForDispatch(result)).toBe(false);
  });

  test("non-terminal hitl:true task does not block alongside a done task", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            {
              id: "T-1",
              title: "Task 1",
              status: "done",
              createdAt: "2026-05-01T00:00:00.000Z",
              hitl: false,
            },
            {
              id: "T-2",
              title: "Task 2",
              status: "pr_open",
              createdAt: "2026-05-02T00:00:00.000Z",
              hitl: true,
            },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(isTaskBlockedForDispatch(result)).toBe(false);
  });

  test("non-terminal blocked status still blocks alongside a done task (TLH-1.1)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            {
              id: "T-1",
              title: "Task 1",
              status: "done",
              createdAt: "2026-05-01T00:00:00.000Z",
              hitl: false,
            },
            {
              id: "T-2",
              title: "Task 2",
              status: "blocked",
              createdAt: "2026-05-02T00:00:00.000Z",
              hitl: false,
            },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(isTaskBlockedForDispatch(result)).toBe(true);
  });

  test("all-terminal linked tasks with a hitl:true task do not block", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            {
              id: "T-1",
              title: "Task 1",
              status: "done",
              createdAt: "2026-05-01T00:00:00.000Z",
              hitl: true,
            },
            {
              id: "T-2",
              title: "Task 2",
              status: "merged",
              createdAt: "2026-05-02T00:00:00.000Z",
              hitl: false,
            },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createTaskStatusQuery({ fetchFn: fakeFetch });
    const result = await query("acme/example-repo", 42);
    expect(isTaskBlockedForDispatch(result)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// createBundleCompleteQuery
// ---------------------------------------------------------------------------

// Emulates the task-store's `/tasks` filters (branch, repo, any-of status, pr)
// so the query's own request shape decides which tasks come back.
function serverFilteredFetch(
  all: Array<{
    id: string;
    repo?: string;
    branch?: string;
    status: string;
    pr?: number | null;
  }>,
  seen?: { params?: URLSearchParams },
): typeof fetch {
  return (async (u: string) => {
    const p = new URL(String(u)).searchParams;
    if (seen) seen.params = p;
    const statuses = p.get("status")?.split(",");
    const tasks = all.filter(
      (t) =>
        (!p.get("branch") || t.branch === p.get("branch")) &&
        (!p.get("repo") || t.repo === p.get("repo")) &&
        (!statuses || statuses.includes(t.status)) &&
        (!p.get("pr") || t.pr === Number(p.get("pr"))),
    );
    return { ok: true, json: async () => ({ tasks }) } as Response;
  }) as unknown as typeof fetch;
}

describe("createBundleCompleteQuery", () => {
  let savedEnv: { url?: string; token?: string };

  beforeEach(() => {
    savedEnv = {
      url: process.env.SHIPWRIGHT_TASK_STORE_URL,
      token: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
    };
    process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.com";
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
  });

  afterEach(() => {
    if (savedEnv.url !== undefined) {
      process.env.SHIPWRIGHT_TASK_STORE_URL = savedEnv.url;
    } else {
      delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    }
    if (savedEnv.token !== undefined) {
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN = savedEnv.token;
    } else {
      delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    }
  });

  test("passes repo alongside branch to GET /tasks", async () => {
    let url = "";
    const fakeFetch = (async (u: string) => {
      url = String(u);
      return { ok: true, json: async () => ({ tasks: [] }) } as Response;
    }) as unknown as typeof fetch;
    await createBundleCompleteQuery({ fetchFn: fakeFetch })(
      "feat/x",
      "org/repo",
    );
    const params = new URL(url).searchParams;
    expect(params.get("branch")).toBe("feat/x");
    expect(params.get("repo")).toBe("org/repo");
    // In-flight statuses are filtered server-side; no pr without a bundle opt-out.
    expect(params.get("status")).toBe("pending,in_progress,blocked");
    expect(params.has("pr")).toBe(false);
  });

  test("an unbundled branch sends pr so the server selects the owning task", async () => {
    const seen: { params?: URLSearchParams } = {};
    await createBundleCompleteQuery({
      fetchFn: serverFilteredFetch([], seen),
      isUnbundled: () => true,
    })("feat/x", "org/repo", 7);
    expect(seen.params?.get("pr")).toBe("7");
  });

  test("a blocked sibling in another repo does not hold the PR; a same-repo one does", async () => {
    const all = [
      { id: "A", repo: "org/other", branch: "feat/x", status: "blocked" },
      { id: "B", repo: "org/repo", branch: "feat/x", status: "pr_open" },
      { id: "C", repo: "org/repo", branch: "feat/y", status: "blocked" },
    ];
    const fakeFetch = serverFilteredFetch(all);
    const query = createBundleCompleteQuery({ fetchFn: fakeFetch });
    expect(await query("feat/x", "org/repo")).toBe(true);
    expect(await query("feat/x", "org/other")).toBe(false);
  });

  describe("unbundled branches", () => {
    const tasks = [
      { id: "A", repo: "org/repo", branch: "feat/x", status: "pr_open", pr: 7 },
      {
        id: "B",
        repo: "org/repo",
        branch: "feat/x",
        status: "blocked",
        pr: null,
      },
      {
        id: "C",
        repo: "org/repo",
        branch: "feat/x",
        status: "pending",
        pr: null,
      },
    ];
    const fakeFetch = (async (u: string) =>
      serverFilteredFetch(tasks)(u)) as unknown as typeof fetch;

    test("without the config, siblings still hold the PR (gate unchanged)", async () => {
      const query = createBundleCompleteQuery({
        fetchFn: fakeFetch,
        isUnbundled: () => false,
      });
      expect(await query("feat/x", "org/repo", 7)).toBe(false);
    });

    test("with the branch listed, only the PR-owning task gates", async () => {
      const query = createBundleCompleteQuery({
        fetchFn: fakeFetch,
        isUnbundled: (repo, branch) =>
          repo === "org/repo" && branch === "feat/x",
      });
      expect(await query("feat/x", "org/repo", 7)).toBe(true);
    });

    test("with the branch listed, a not-ready owning task still holds", async () => {
      const query = createBundleCompleteQuery({
        fetchFn: fakeFetch,
        isUnbundled: () => true,
      });
      expect(await query("feat/x", "org/repo", 9)).toBe(true); // no owner found
      tasks[0] = { ...tasks[0], status: "in_progress" };
      expect(await query("feat/x", "org/repo", 7)).toBe(false);
      tasks[0] = { ...tasks[0], status: "pr_open" };
    });

    test("a listed branch is ignored when no PR number is given", async () => {
      const query = createBundleCompleteQuery({
        fetchFn: fakeFetch,
        isUnbundled: () => true,
      });
      expect(await query("feat/x", "org/repo")).toBe(false);
    });
  });

  test("readUnbundledBranches reads the repo checkout config, ignoring bad files", () => {
    const ws = mkdtempSync(join(tmpdir(), "ub-"));
    const dir = join(ws, "repos", "repo", ".shipwright");
    mkdirSync(dir, { recursive: true });
    expect(readUnbundledBranches(ws, "org/repo").size).toBe(0);
    writeFileSync(join(dir, "branches.json"), '{"unbundled":["b1"]}');
    expect([...readUnbundledBranches(ws, "org/repo")]).toEqual(["b1"]);
    writeFileSync(join(dir, "branches.json"), "{nope");
    expect(readUnbundledBranches(ws, "org/repo").size).toBe(0);
    writeFileSync(join(dir, "branches.json"), '{"unbundled":[1]}');
    expect(readUnbundledBranches(ws, "org/repo").size).toBe(0);
  });

  test("default lookup reads branches.json under the injected workspace root", async () => {
    const ws = mkdtempSync(join(tmpdir(), "ub-default-"));
    const dir = join(ws, "repos", "repo", ".shipwright");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "branches.json"), '{"unbundled":["feat/listed"]}');
    const fakeFetch = (async (u: string) => {
      const p = new URL(String(u)).searchParams;
      const branch = p.get("branch") ?? "";
      const repo = p.get("repo") ?? "";
      return serverFilteredFetch([
        { id: "A", repo, branch, status: "pr_open", pr: 7 },
        { id: "B", repo, branch, status: "pending", pr: null },
      ])(u);
    }) as unknown as typeof fetch;
    const query = createBundleCompleteQuery({
      fetchFn: fakeFetch,
      workspacePath: ws,
    });
    // Listed branch: unbundled, so only the PR-owning task gates.
    expect(await query("feat/listed", "org/repo", 7)).toBe(true);
    // Unlisted branch: bundled, so the pending sibling still holds the PR.
    expect(await query("feat/unlisted", "org/repo", 7)).toBe(false);
    // Same branch name in a repo with no config: bundled.
    expect(await query("feat/listed", "org/other", 7)).toBe(false);
    rmSync(ws, { recursive: true, force: true });
  });

  test("returns true when the branch has zero tasks", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({ tasks: [] }),
      }) as Response) as unknown as typeof fetch;

    const query = createBundleCompleteQuery({ fetchFn: fakeFetch });
    const result = await query("feat/example-branch", "org/repo");
    expect(result).toBe(true);
  });

  test("returns true when all tasks on the branch are complete (pr_open/merged/approved)", async () => {
    // The server drops non-in-flight tasks via the status filter.
    const fakeFetch = serverFilteredFetch([
      {
        id: "T-1",
        branch: "feat/example-branch",
        repo: "org/repo",
        status: "pr_open",
      },
      {
        id: "T-2",
        branch: "feat/example-branch",
        repo: "org/repo",
        status: "merged",
      },
      {
        id: "T-3",
        branch: "feat/example-branch",
        repo: "org/repo",
        status: "approved",
      },
    ]);

    const query = createBundleCompleteQuery({ fetchFn: fakeFetch });
    const result = await query("feat/example-branch", "org/repo");
    expect(result).toBe(true);
  });

  test("returns false when at least one task on the branch is pending", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [
            { id: "T-1", title: "First", status: "pr_open" },
            { id: "T-2", title: "Second", status: "pending" },
          ],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createBundleCompleteQuery({ fetchFn: fakeFetch });
    const result = await query("feat/example-branch", "org/repo");
    expect(result).toBe(false);
  });

  test("returns false when at least one task on the branch is in_progress", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [{ id: "T-1", title: "First", status: "in_progress" }],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createBundleCompleteQuery({ fetchFn: fakeFetch });
    const result = await query("feat/example-branch", "org/repo");
    expect(result).toBe(false);
  });

  test("returns false when at least one task on the branch is blocked", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          tasks: [{ id: "T-1", title: "First", status: "blocked" }],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createBundleCompleteQuery({ fetchFn: fakeFetch });
    const result = await query("feat/example-branch", "org/repo");
    expect(result).toBe(false);
  });

  test("throws when the lookup response is not ok (fail-closed)", async () => {
    const fakeFetch = (async () =>
      ({
        ok: false,
        status: 500,
        json: async () => ({}),
      }) as Response) as unknown as typeof fetch;

    const query = createBundleCompleteQuery({ fetchFn: fakeFetch });
    await expect(query("feat/example-branch", "org/repo")).rejects.toThrow(
      "task-store GET /tasks",
    );
  });

  test("throws when SHIPWRIGHT_TASK_STORE_URL/TOKEN are not configured", async () => {
    delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;

    const query = createBundleCompleteQuery();
    await expect(query("feat/example-branch", "org/repo")).rejects.toThrow(
      "SHIPWRIGHT_TASK_STORE_URL/SHIPWRIGHT_TASK_STORE_TOKEN not configured",
    );
  });
});

// ---------------------------------------------------------------------------
// createPrRecordQuery
// ---------------------------------------------------------------------------

describe("createPrRecordQuery", () => {
  let savedEnv: { url?: string; token?: string };

  beforeEach(() => {
    savedEnv = {
      url: process.env.SHIPWRIGHT_TASK_STORE_URL,
      token: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
    };
    process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.com";
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
  });

  afterEach(() => {
    if (savedEnv.url !== undefined) {
      process.env.SHIPWRIGHT_TASK_STORE_URL = savedEnv.url;
    } else {
      delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    }
    if (savedEnv.token !== undefined) {
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN = savedEnv.token;
    } else {
      delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    }
  });

  test("does not append ready to the request params by default", async () => {
    let capturedUrl: string | undefined;
    const fakeFetch = (async (url: RequestInfo | URL) => {
      capturedUrl = String(url);
      return {
        ok: true,
        json: async () => ({ prs: [] }),
      } as Response;
    }) as unknown as typeof fetch;

    const query = createPrRecordQuery({ fetchFn: fakeFetch });
    await query("acme/example-repo", 42);

    expect(capturedUrl).toBeDefined();
    expect(new URL(capturedUrl as string).searchParams.get("ready")).toBeNull();
  });

  test("appends ready=true to the request params when ready: true is passed", async () => {
    let capturedUrl: string | undefined;
    const fakeFetch = (async (url: RequestInfo | URL) => {
      capturedUrl = String(url);
      return {
        ok: true,
        json: async () => ({ prs: [] }),
      } as Response;
    }) as unknown as typeof fetch;

    const query = createPrRecordQuery({ fetchFn: fakeFetch, ready: true });
    await query("acme/example-repo", 42);

    expect(capturedUrl).toBeDefined();
    expect(new URL(capturedUrl as string).searchParams.get("ready")).toBe(
      "true",
    );
  });

  test("returns the record when ready: true is passed and a match is found", async () => {
    const fakeFetch = (async () =>
      ({
        ok: true,
        json: async () => ({
          prs: [{ commitSha: "sha1", reviewState: "posted" }],
        }),
      }) as Response) as unknown as typeof fetch;

    const query = createPrRecordQuery({ fetchFn: fakeFetch, ready: true });
    const result = await query("acme/example-repo", 42);
    expect(result).toEqual({ commitSha: "sha1", reviewState: "posted" });
  });
});

// ---------------------------------------------------------------------------
// createTaskStoreClient — missing env vars
// ---------------------------------------------------------------------------

describe("createTaskStoreClient env validation", () => {
  let savedEnv: { url?: string; token?: string };
  let savedExit: typeof process.exit;
  let exitCode: number | undefined;

  beforeEach(() => {
    savedEnv = {
      url: process.env.SHIPWRIGHT_TASK_STORE_URL,
      token: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
    };
    savedExit = process.exit;
    exitCode = undefined;
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit;
  });

  afterEach(() => {
    process.exit = savedExit;
    if (savedEnv.url !== undefined) {
      process.env.SHIPWRIGHT_TASK_STORE_URL = savedEnv.url;
    } else {
      delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    }
    if (savedEnv.token !== undefined) {
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN = savedEnv.token;
    } else {
      delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    }
  });

  test("exits 1 when SHIPWRIGHT_TASK_STORE_URL is missing", () => {
    delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
    expect(() => createTaskStoreClient()).toThrow();
    expect(exitCode).toBe(1);
  });

  test("exits 1 when SHIPWRIGHT_TASK_STORE_TOKEN is missing", () => {
    process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.com";
    delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
    expect(() => createTaskStoreClient()).toThrow();
    expect(exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Removed exports
// ---------------------------------------------------------------------------

describe("removed exports", () => {
  test("readReviews is not exported from check-helpers", () => {
    expect(
      (checkHelpers as Record<string, unknown>).readReviews,
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// isCleanApproveBody
// ---------------------------------------------------------------------------

describe("isCleanApproveBody", () => {
  test("matches a leading APPROVE", () => {
    expect(isCleanApproveBody("APPROVE")).toBe(true);
    expect(isCleanApproveBody("APPROVE — looks good")).toBe(true);
  });

  test("matches a leading APPROVE with markdown bold markers stripped", () => {
    expect(isCleanApproveBody("**APPROVE** — all criteria met")).toBe(true);
  });

  test("matches a narrative 'Verdict: APPROVE' label anywhere in the body", () => {
    expect(
      isCleanApproveBody(
        "All 5 acceptance criteria met. Verdict: APPROVE (posted as COMMENT — GitHub disallows self-approval via the API).",
      ),
    ).toBe(true);
  });

  test("matches 'Verdict: APPROVE' case-insensitively with bold markers", () => {
    expect(isCleanApproveBody("verdict: **approve** — ship it")).toBe(true);
  });

  test("does not match free-form approval prose without APPROVE or the Verdict label", () => {
    expect(isCleanApproveBody("Looks good, no blocking issues.")).toBe(false);
  });

  test("does not match a non-APPROVE verdict", () => {
    expect(isCleanApproveBody("Verdict: CHANGES_REQUESTED")).toBe(false);
    expect(isCleanApproveBody("Verdict: DISAPPROVE")).toBe(false);
  });
});

describe("VERDICT_TERMINAL_LABEL", () => {
  test("matches 'Verdict: APPROVE'", () => {
    expect(VERDICT_TERMINAL_LABEL.test("Verdict: APPROVE")).toBe(true);
  });

  test("matches 'Verdict: COMMENT'", () => {
    expect(VERDICT_TERMINAL_LABEL.test("Verdict: COMMENT")).toBe(true);
  });

  test("matches case-insensitively", () => {
    expect(VERDICT_TERMINAL_LABEL.test("verdict: approve")).toBe(true);
    expect(VERDICT_TERMINAL_LABEL.test("VERDICT: COMMENT")).toBe(true);
  });

  test("matches with markdown bold markers around either word", () => {
    expect(VERDICT_TERMINAL_LABEL.test("**Verdict**: **APPROVE**")).toBe(true);
    expect(
      VERDICT_TERMINAL_LABEL.test("verdict: **comment** — see notes"),
    ).toBe(true);
  });

  test("matches a narrative label trailing reasoning on the same line", () => {
    expect(
      VERDICT_TERMINAL_LABEL.test(
        "All 5 acceptance criteria met. Verdict: APPROVE (posted as COMMENT — GitHub disallows self-approval via the API).",
      ),
    ).toBe(true);
  });

  test("does not match a non-terminal verdict", () => {
    expect(VERDICT_TERMINAL_LABEL.test("Verdict: CHANGES_REQUESTED")).toBe(
      false,
    );
  });

  test("does not match plain narrative text with no Verdict label", () => {
    expect(VERDICT_TERMINAL_LABEL.test("Looks good, no blocking issues.")).toBe(
      false,
    );
  });
});

describe("isTerminalReviewLabel", () => {
  test("a plain APPROVED review with no Verdict: text classifies as terminal", () => {
    expect(isTerminalReviewLabel({ state: "APPROVED", body: "LGTM" })).toBe(
      true,
    );
    expect(isTerminalReviewLabel({ state: "APPROVED", body: "" })).toBe(true);
  });

  test("a body carrying a Verdict: APPROVE or Verdict: COMMENT label classifies as terminal regardless of state", () => {
    expect(
      isTerminalReviewLabel({ state: "COMMENTED", body: "Verdict: APPROVE" }),
    ).toBe(true);
    expect(
      isTerminalReviewLabel({ state: "COMMENTED", body: "Verdict: COMMENT" }),
    ).toBe(true);
  });

  test("a non-approved review with no Verdict label is not terminal", () => {
    expect(
      isTerminalReviewLabel({
        state: "CHANGES_REQUESTED",
        body: "Please fix this.",
      }),
    ).toBe(false);
    expect(
      isTerminalReviewLabel({ state: "COMMENTED", body: "Looks good." }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// reviewsAtHeadCommit / hasAnyReviewAtHead / classifyReviewState (RVD-1.1)
//
// Promoted from pr-state-reconciler.ts — pr-state-reconciler.unit.test.ts
// already exercises these thoroughly end-to-end via reconcileReviewState(),
// so this block covers the pure functions directly (now that they're
// check-helpers.ts's own exports) rather than duplicating every scenario.
// ---------------------------------------------------------------------------

function makeReviewNode(overrides: Partial<ReviewNode> = {}): ReviewNode {
  return {
    author: { login: "some-reviewer" },
    state: "COMMENTED",
    submittedAt: "2026-07-15T10:00:00.000Z",
    commit: { oid: "head-sha" },
    body: "",
    ...overrides,
  };
}

function makeReviewThread(overrides: Partial<ReviewThread> = {}): ReviewThread {
  return {
    isResolved: true,
    comments: { nodes: [{ author: { login: "some-reviewer" }, body: "" }] },
    ...overrides,
  };
}

function makeReviewData(overrides: Partial<PrReviewData> = {}): PrReviewData {
  return {
    headRefOid: "head-sha",
    reviews: { nodes: [] },
    reviewThreads: { nodes: [] },
    comments: { nodes: [] },
    ...overrides,
  };
}

describe("reviewsAtHeadCommit", () => {
  test("returns only reviews whose commit.oid matches headRefOid", () => {
    const data = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({ commit: { oid: "head-sha" }, body: "at head" }),
          makeReviewNode({ commit: { oid: "old-sha" }, body: "stale" }),
        ],
      },
    });
    const result = reviewsAtHeadCommit(data);
    expect(result).toHaveLength(1);
    expect(result[0].body).toBe("at head");
  });

  test("returns an empty array when no reviews exist", () => {
    expect(reviewsAtHeadCommit(makeReviewData())).toEqual([]);
  });

  test("returns an empty array when all reviews are at a stale commit", () => {
    const data = makeReviewData({
      headRefOid: "head-sha",
      reviews: { nodes: [makeReviewNode({ commit: { oid: "old-sha" } })] },
    });
    expect(reviewsAtHeadCommit(data)).toEqual([]);
  });
});

describe("hasAnyReviewAtHead", () => {
  test("true when at least one review is at head", () => {
    const data = makeReviewData({
      headRefOid: "head-sha",
      reviews: { nodes: [makeReviewNode({ commit: { oid: "head-sha" } })] },
    });
    expect(hasAnyReviewAtHead(data)).toBe(true);
  });

  test("false when no reviews exist at all", () => {
    expect(hasAnyReviewAtHead(makeReviewData())).toBe(false);
  });

  test("false when reviews exist only at a stale commit", () => {
    const data = makeReviewData({
      headRefOid: "head-sha",
      reviews: { nodes: [makeReviewNode({ commit: { oid: "old-sha" } })] },
    });
    expect(hasAnyReviewAtHead(data)).toBe(false);
  });
});

describe("classifyReviewState", () => {
  test("returns null when no review exists at head", () => {
    expect(classifyReviewState(makeReviewData())).toBeNull();
  });

  test("returns null when reviews only exist at a stale commit", () => {
    const data = makeReviewData({
      headRefOid: "head-sha",
      reviews: { nodes: [makeReviewNode({ commit: { oid: "old-sha" } })] },
    });
    expect(classifyReviewState(data)).toBeNull();
  });

  test("returns 'approved' for a real APPROVED review at head", () => {
    const data = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "LGTM",
          }),
        ],
      },
    });
    expect(classifyReviewState(data)).toBe("approved");
  });

  test("returns 'approved' for a clean-approve-shaped COMMENTED review at head, from any author", () => {
    const data = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            author: { login: "out-of-band-reviewer" },
            state: "COMMENTED",
            commit: { oid: "head-sha" },
            body: "**APPROVE** — nothing else to add.",
          }),
        ],
      },
    });
    expect(classifyReviewState(data)).toBe("approved");
  });

  test("returns 'posted' for a terminal non-approve review at head with no unresolved threads or finding body", () => {
    const data = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "COMMENTED",
            commit: { oid: "head-sha" },
            body: "",
          }),
        ],
      },
      reviewThreads: { nodes: [makeReviewThread({ isResolved: true })] },
    });
    expect(classifyReviewState(data)).toBe("posted");
  });

  test("returns null for a genuine unresolved finding at head (unresolved thread)", () => {
    const data = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "CHANGES_REQUESTED",
            commit: { oid: "head-sha" },
            body: "Please fix the auth flow.",
          }),
        ],
      },
      reviewThreads: { nodes: [makeReviewThread({ isResolved: false })] },
    });
    expect(classifyReviewState(data)).toBeNull();
  });

  test("returns null for a genuine finding via non-empty body, even with all threads resolved", () => {
    const data = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            state: "COMMENTED",
            commit: { oid: "head-sha" },
            body: "Rename this variable before merging.",
          }),
        ],
      },
      reviewThreads: { nodes: [makeReviewThread({ isResolved: true })] },
    });
    expect(classifyReviewState(data)).toBeNull();
  });

  test("an approve from one reviewer never masks an independent unresolved finding from another reviewer at head", () => {
    const data = makeReviewData({
      headRefOid: "head-sha",
      reviews: {
        nodes: [
          makeReviewNode({
            author: { login: "reviewer-a" },
            state: "CHANGES_REQUESTED",
            commit: { oid: "head-sha" },
            body: "This breaks the auth flow.",
          }),
          makeReviewNode({
            author: { login: "reviewer-b" },
            state: "APPROVED",
            commit: { oid: "head-sha" },
            body: "LGTM",
          }),
        ],
      },
      reviewThreads: { nodes: [makeReviewThread({ isResolved: false })] },
    });
    expect(classifyReviewState(data)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// mapReposTolerant
// ---------------------------------------------------------------------------

describe("mapReposTolerant", () => {
  let savedWarn: typeof console.warn;
  let warnCalls: unknown[][];

  beforeEach(() => {
    savedWarn = console.warn;
    warnCalls = [];
    console.warn = (...args: unknown[]) => {
      warnCalls.push(args);
    };
  });

  afterEach(() => {
    console.warn = savedWarn;
  });

  test("flattens results across all repos when every call succeeds", async () => {
    const result = await checkHelpers.mapReposTolerant(
      ["org/repo-a", "org/repo-b"],
      "test-label",
      async (repo: string) => [`${repo}-item1`, `${repo}-item2`],
    );
    expect(result).toEqual([
      "org/repo-a-item1",
      "org/repo-a-item2",
      "org/repo-b-item1",
      "org/repo-b-item2",
    ]);
    expect(warnCalls).toHaveLength(0);
  });

  test("one repo throws mid-list — other repos' results are still returned and no exception propagates", async () => {
    const result = await checkHelpers.mapReposTolerant(
      ["org/repo-a", "org/inaccessible-repo", "org/repo-b"],
      "test-label",
      async (repo: string) => {
        if (repo === "org/inaccessible-repo") {
          throw new Error("access denied");
        }
        return [`${repo}-item`];
      },
    );
    expect(result).toEqual(["org/repo-a-item", "org/repo-b-item"]);
  });

  test("logs the failure via console.warn (not console.error) with label and repo info", async () => {
    const savedError = console.error;
    const errorCalls: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      errorCalls.push(args);
    };

    try {
      await checkHelpers.mapReposTolerant(
        ["org/inaccessible-repo"],
        "check-review",
        async () => {
          throw new Error("access denied");
        },
      );
    } finally {
      console.error = savedError;
    }

    expect(errorCalls).toHaveLength(0);
    expect(warnCalls).toHaveLength(1);
    const [message] = warnCalls[0];
    expect(String(message)).toContain("check-review");
    expect(String(message)).toContain("org/inaccessible-repo");
  });

  test("returns an empty array when every repo fails", async () => {
    const result = await checkHelpers.mapReposTolerant(
      ["org/repo-a", "org/repo-b"],
      "test-label",
      async () => {
        throw new Error("boom");
      },
    );
    expect(result).toEqual([]);
    expect(warnCalls).toHaveLength(2);
  });

  test("returns an empty array for an empty repo list without calling fn", async () => {
    let called = false;
    const result = await checkHelpers.mapReposTolerant(
      [],
      "test-label",
      async () => {
        called = true;
        return ["x"];
      },
    );
    expect(result).toEqual([]);
    expect(called).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isTaskBlockedForDispatch
// ---------------------------------------------------------------------------

describe("isTaskBlockedForDispatch", () => {
  test("returns false for a hitl:true pr_open task (hitl is not a PR gate)", () => {
    expect(
      isTaskBlockedForDispatch({
        status: "pr_open",
        hitl: true,
      } as Parameters<typeof isTaskBlockedForDispatch>[0]),
    ).toBe(false);
  });

  test("returns true when status is 'blocked'", () => {
    expect(isTaskBlockedForDispatch({ status: "blocked" })).toBe(true);
  });

  test("returns false when status is not 'blocked'", () => {
    expect(isTaskBlockedForDispatch({ status: "pr_open" })).toBe(false);
  });

  test("returns false for a null task", () => {
    expect(isTaskBlockedForDispatch(null)).toBe(false);
  });

  test("returns false for an undefined task", () => {
    expect(isTaskBlockedForDispatch(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isPrRecordBlockedForDispatch
// ---------------------------------------------------------------------------

describe("isPrRecordBlockedForDispatch", () => {
  test("returns true when blocked is true", () => {
    expect(isPrRecordBlockedForDispatch({ blocked: true })).toBe(true);
  });

  test("returns false when blocked is false", () => {
    expect(isPrRecordBlockedForDispatch({ blocked: false })).toBe(false);
  });

  test("returns false when blocked is undefined", () => {
    expect(isPrRecordBlockedForDispatch({})).toBe(false);
  });

  test("returns false when blocked is null", () => {
    expect(isPrRecordBlockedForDispatch({ blocked: null })).toBe(false);
  });

  test("returns false for a null record", () => {
    expect(isPrRecordBlockedForDispatch(null)).toBe(false);
  });

  test("returns false for an undefined record", () => {
    expect(isPrRecordBlockedForDispatch(undefined)).toBe(false);
  });
});

describe("redactBodySnippet", () => {
  test("masks userinfo credentials in a connection string", () => {
    expect(
      redactBodySnippet(
        "postgresql://swuser:hunter2@db.internal:5432/task_store",
      ),
    ).toBe("postgresql://[Filtered]@db.internal:5432/task_store");
  });

  test("masks well-known token prefixes", () => {
    const out = redactBodySnippet(
      "auth failed for ghp_abcdefghijklmnop and xoxb-123456789012-abcdef",
    );
    expect(out).not.toContain("ghp_abcdefghijklmnop");
    expect(out).not.toContain("xoxb-123456789012-abcdef");
    expect(out).toContain("[Filtered]");
  });

  test("masks Authorization scheme values", () => {
    expect(redactBodySnippet("upstream sent Bearer abcdef1234567890")).toBe(
      "upstream sent Bearer [Filtered]",
    );
  });

  test("masks secret-shaped key/value pairs in a JSON body", () => {
    const out = redactBodySnippet(
      '{"error":"env dump","DB_PASSWORD":"s3cr3t","api_key":"abc123","host":"db.internal"}',
    );
    expect(out).not.toContain("s3cr3t");
    expect(out).not.toContain("abc123");
    // Non-secret fields are untouched, so the snippet stays diagnostic.
    expect(out).toContain('"host":"db.internal"');
  });

  test("leaves an ordinary error body untouched", () => {
    const body = '{"error":"P2021: table `Task` does not exist"}';
    expect(redactBodySnippet(body)).toBe(body);
  });

  test("truncates to 500 chars", () => {
    expect(redactBodySnippet("x".repeat(5000))).toHaveLength(500);
  });

  test("redacts past the emit cut so a straddling secret is not half-emitted", () => {
    // The password starts just before the 500-char emit boundary — without the
    // wider scan window its leading characters would survive truncation.
    const padding = "x".repeat(470);
    const out = redactBodySnippet(
      `${padding}postgresql://u:supersecretpassword@db.internal/task_store`,
    );
    expect(out).not.toContain("supersecret");
    expect(out).toContain("[Filtered]");
  });

  test("returns an empty string for an empty body", () => {
    expect(redactBodySnippet("")).toBe("");
  });
});

// ─── clearStaleSkipBlock (PSL-3.2) ───────────────────────────────────────────

describe("clearStaleSkipBlock", () => {
  const blocked = {
    id: "pr-rec-1",
    blocked: true,
    blockedReason:
      "Auto-blocked after 3 consecutive skips (dispatched but found nothing to do)",
    blockedHeadSha: "sha-old",
    blockedReviewId: "finding-1",
    findings: [
      { id: "finding-1", source: "review", createdAt: "2026-10-07T10:00:00Z" },
    ],
  };

  function recorder(fail = false) {
    const calls: string[] = [];
    const fn = async (id: string) => {
      calls.push(id);
      if (fail) throw new Error("boom");
    };
    return { calls, fn };
  }

  test("clears when the live head SHA differs", async () => {
    const r = recorder();
    expect(
      await checkHelpers.clearStaleSkipBlock(blocked, "sha-new", r.fn),
    ).toBe(true);
    expect(r.calls).toEqual(["pr-rec-1"]);
  });

  test("clears when a newer review-source finding exists", async () => {
    const r = recorder();
    const record = {
      ...blocked,
      findings: [
        ...blocked.findings,
        {
          id: "finding-2",
          source: "review",
          createdAt: "2026-10-07T12:00:00Z",
        },
      ],
    };
    expect(
      await checkHelpers.clearStaleSkipBlock(record, "sha-old", r.fn),
    ).toBe(true);
    expect(r.calls).toEqual(["pr-rec-1"]);
  });

  test("stays blocked when head SHA and latest review are unchanged", async () => {
    const r = recorder();
    expect(
      await checkHelpers.clearStaleSkipBlock(blocked, "sha-old", r.fn),
    ).toBe(false);
    expect(r.calls).toEqual([]);
  });

  test("ignores patch-source findings when finding the latest review", async () => {
    const r = recorder();
    const record = {
      ...blocked,
      findings: [
        ...blocked.findings,
        { id: "patch-1", source: "patch", createdAt: "2026-10-07T12:00:00Z" },
      ],
    };
    expect(
      await checkHelpers.clearStaleSkipBlock(record, "sha-old", r.fn),
    ).toBe(false);
  });

  test("legacy block (null blockedHeadSha) stays blocked", async () => {
    const r = recorder();
    const record = { ...blocked, blockedHeadSha: null };
    expect(
      await checkHelpers.clearStaleSkipBlock(record, "sha-new", r.fn),
    ).toBe(false);
    expect(r.calls).toEqual([]);
  });

  describe("patch no-progress escalation block (POH-2.2)", () => {
    const escalated = {
      ...blocked,
      blockedReason: `${checkHelpers.PATCH_NO_PROGRESS_REASON_PREFIX} at sha-old — still unsettled: f1`,
      blockedReviewId: null,
      findings: undefined,
    };

    test("clears when the live head differs", async () => {
      const r = recorder();
      expect(
        await checkHelpers.clearStaleSkipBlock(escalated, "sha-new", r.fn),
      ).toBe(true);
      expect(r.calls).toEqual(["pr-rec-1"]);
    });

    test("stays blocked on the same head", async () => {
      const r = recorder();
      expect(
        await checkHelpers.clearStaleSkipBlock(escalated, "sha-old", r.fn),
      ).toBe(false);
      expect(r.calls).toEqual([]);
    });

    test("stays blocked on the same head even with a review-source finding and null blockedReviewId", async () => {
      const r = recorder();
      const record = {
        ...blocked,
        blockedReason: escalated.blockedReason,
        blockedReviewId: null,
        findings: [
          { id: "rev-1", source: "review", createdAt: "2026-10-01T00:00:00Z" },
        ],
      };
      expect(
        await checkHelpers.clearStaleSkipBlock(record, "sha-old", r.fn),
      ).toBe(false);
      expect(r.calls).toEqual([]);
    });

    test("without a blockedHeadSha stays blocked", async () => {
      const r = recorder();
      const record = { ...escalated, blockedHeadSha: null };
      expect(
        await checkHelpers.clearStaleSkipBlock(record, "sha-new", r.fn),
      ).toBe(false);
    });

    test("human-written block (no prefix) is untouched even with a stamped head", async () => {
      const r = recorder();
      const record = {
        ...escalated,
        blockedReason: "Escalated: needs human decision (patch Step 5a.7)",
      };
      expect(
        await checkHelpers.clearStaleSkipBlock(record, "sha-new", r.fn),
      ).toBe(false);
      expect(r.calls).toEqual([]);
    });
  });

  test("CI-failure-streak block stays blocked even when the head moved", async () => {
    const r = recorder();
    const record = {
      ...blocked,
      blockedReason: "Auto-blocked after 3 consecutive CI failures",
    };
    expect(
      await checkHelpers.clearStaleSkipBlock(record, "sha-new", r.fn),
    ).toBe(false);
    expect(r.calls).toEqual([]);
  });

  test("a resetSkip error leaves the PR blocked", async () => {
    const r = recorder(true);
    expect(
      await checkHelpers.clearStaleSkipBlock(blocked, "sha-new", r.fn),
    ).toBe(false);
  });

  test("no resetSkip dep, no record id, or unblocked record -> false", async () => {
    const r = recorder();
    expect(
      await checkHelpers.clearStaleSkipBlock(blocked, "sha-new", undefined),
    ).toBe(false);
    expect(
      await checkHelpers.clearStaleSkipBlock(
        { ...blocked, id: undefined },
        "sha-new",
        r.fn,
      ),
    ).toBe(false);
    expect(
      await checkHelpers.clearStaleSkipBlock(
        { ...blocked, blocked: false },
        "sha-new",
        r.fn,
      ),
    ).toBe(false);
    expect(r.calls).toEqual([]);
  });
});

describe("createTaskStoreClient read retry on connection errors", () => {
  let savedEnv: { url?: string; token?: string };

  beforeEach(() => {
    savedEnv = {
      url: process.env.SHIPWRIGHT_TASK_STORE_URL,
      token: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
    };
    process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.com";
    process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
  });

  afterEach(() => {
    if (savedEnv.url !== undefined)
      process.env.SHIPWRIGHT_TASK_STORE_URL = savedEnv.url;
    else delete process.env.SHIPWRIGHT_TASK_STORE_URL;
    if (savedEnv.token !== undefined)
      process.env.SHIPWRIGHT_TASK_STORE_TOKEN = savedEnv.token;
    else delete process.env.SHIPWRIGHT_TASK_STORE_TOKEN;
  });

  const okTasks = () =>
    new Response(JSON.stringify({ tasks: [] }), { status: 200 });
  const refused = () =>
    Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
      code: "ECONNREFUSED",
    });

  test("retries ECONNREFUSED with backoff and succeeds on a later attempt", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const client = createTaskStoreClient({
      fetchFn: async () => {
        if (++calls < 3) throw refused();
        return okTasks();
      },
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(await client.query(new URLSearchParams())).toEqual([]);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1000, 3000]);
  });

  test("rethrows the original error after 3 attempts", async () => {
    let calls = 0;
    const err = Object.assign(new Error("read ECONNRESET"), {
      code: "ECONNRESET",
    });
    const client = createTaskStoreClient({
      fetchFn: async () => {
        calls++;
        throw err;
      },
      sleepFn: async () => {},
    });
    await expect(client.getTask("t1")).rejects.toBe(err);
    expect(calls).toBe(3);
  });

  test("does not retry an HTTP 500 or a non-connection error", async () => {
    let calls = 0;
    const c1 = createTaskStoreClient({
      fetchFn: async () => {
        calls++;
        return new Response("boom", { status: 500 });
      },
      sleepFn: async () => {},
    });
    await expect(c1.query(new URLSearchParams())).rejects.toThrow("500");
    expect(calls).toBe(1);
    calls = 0;
    const c2 = createTaskStoreClient({
      fetchFn: async () => {
        calls++;
        throw new Error("other failure");
      },
      sleepFn: async () => {},
    });
    await expect(c2.getPr("p1")).rejects.toThrow("other failure");
    expect(calls).toBe(1);
  });

  test("retries when the connection code is only on err.cause (undici fetch failed)", async () => {
    let calls = 0;
    const client = createTaskStoreClient({
      fetchFn: async () => {
        if (++calls < 3)
          throw new TypeError("fetch failed", {
            cause: { code: "ECONNREFUSED" },
          });
        return okTasks();
      },
      sleepFn: async () => {},
    });
    expect(await client.query(new URLSearchParams())).toEqual([]);
    expect(calls).toBe(3);
  });

  test("retries when the connection error appears only in the message", async () => {
    let calls = 0;
    const client = createTaskStoreClient({
      fetchFn: async () => {
        if (++calls < 2) throw new Error("socket hang up: read ECONNRESET");
        return okTasks();
      },
      sleepFn: async () => {},
    });
    expect(await client.query(new URLSearchParams())).toEqual([]);
    expect(calls).toBe(2);
  });

  test("getPr retries ECONNRESET and returns the PR body", async () => {
    let calls = 0;
    const client = createTaskStoreClient({
      fetchFn: async () => {
        if (++calls < 2)
          throw Object.assign(new Error("read ECONNRESET"), {
            code: "ECONNRESET",
          });
        return new Response(JSON.stringify({ id: "p1", state: "open" }), {
          status: 200,
        });
      },
      sleepFn: async () => {},
    });
    expect(await client.getPr("p1")).toEqual({ id: "p1", state: "open" });
    expect(calls).toBe(2);
  });

  test("marks a connection error as unreachable only after retries fail", async () => {
    const client = createTaskStoreClient({
      fetchFn: async () => {
        throw refused();
      },
      sleepFn: async () => {},
    });
    const caught = await client
      .query(new URLSearchParams())
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect(isTaskStoreUnreachableError(caught)).toBe(true);
  });

  test("does not mark an HTTP error whose body mentions ECONNREFUSED", async () => {
    const client = createTaskStoreClient({
      fetchFn: async () =>
        new Response("connect ECONNREFUSED 127.0.0.1:5432", { status: 500 }),
      sleepFn: async () => {},
    });
    const caught = await client
      .query(new URLSearchParams())
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect(String(caught)).toContain("ECONNREFUSED");
    expect(isTaskStoreUnreachableError(caught)).toBe(false);
  });

  test("does not mark a non-connection transport error", async () => {
    const client = createTaskStoreClient({
      fetchFn: async () => {
        throw new Error("other failure");
      },
      sleepFn: async () => {},
    });
    const caught = await client
      .getTask("t1")
      .then(() => undefined)
      .catch((e: unknown) => e);
    expect(isTaskStoreUnreachableError(caught)).toBe(false);
  });

  test("does not retry writes (heartbeat)", async () => {
    let calls = 0;
    const client = createTaskStoreClient({
      fetchFn: async () => {
        calls++;
        throw refused();
      },
      sleepFn: async () => {},
    });
    await expect(client.heartbeatTask("t1")).rejects.toThrow("ECONNREFUSED");
    expect(calls).toBe(1);
  });
});
