/**
 * agent/src/coding/pr-task-link.integration.test.ts
 *
 * The server-derived PR link on the PR-state tick, driven through the
 * production deps (`buildProductionDeps`) against an in-memory task store and
 * a stubbed `gh`. Shows an in_progress task gains `pr` and `prCreatedAt`
 * without a status change, so the adherence Step 9 proof
 * (`task.pr != null || task.prCreatedAt != null`) reads true.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  __resetPrOpenTasksCursorForTests,
  buildProductionDeps,
  reconcilePrState,
} from "./pr-state-reconciler.ts";

const repo = "acme/example-repo";
const BRANCH = "feat/example-1-1";
const CREATED_AT = "2026-07-01T10:00:00Z";

interface StoredTask {
  id: string;
  repo: string;
  branch: string;
  status: string;
  pr: number | null;
  prCreatedAt: string | null;
}

/** Mirrors the adherence Step 9 proof in admin/src/coding/dev-task-adherence.ts. */
const step9Proof = (t: StoredTask) => t.pr != null || t.prCreatedAt != null;

function makeHarness(tasks: StoredTask[], openPrs: unknown[]) {
  const patches: Array<{ id: string; body: Record<string, unknown> }> = [];
  const ghCalls: string[][] = [];
  const flag = (args: string[], name: string) => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const ghJson = async <T>(args: string[]): Promise<T> => {
    if (args[0] === "pr" && args[1] === "list" && args.includes("open")) {
      ghCalls.push(args);
      // Only the PR whose head is the task branch in the task repo matches;
      // a call without --head/--repo gets nothing, so it cannot link.
      const matches =
        flag(args, "--head") === BRANCH && flag(args, "--repo") === repo;
      return (matches ? openPrs : []) as T;
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  const fetchFn = async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const method = init?.method ?? "GET";
    if (u.pathname === "/tasks" && method === "GET") {
      const status = u.searchParams.get("status");
      const branch = u.searchParams.get("branch");
      const items = tasks.filter(
        (t) =>
          (status === null || t.status === status) &&
          (branch === null || t.branch === branch),
      );
      return json({ tasks: items, nextCursor: null });
    }
    const m = u.pathname.match(/^\/tasks\/(.+)$/);
    if (m && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      patches.push({ id: m[1], body });
      Object.assign(tasks.find((t) => t.id === m[1]) ?? {}, body);
      return json({});
    }
    return json({ tasks: [], prs: [], nextCursor: null });
  };
  const deps = buildProductionDeps({
    ghJson,
    fetchFn,
    getScopedRepos: () => [repo],
    workspacePath: "/nonexistent-workspace",
  });
  deps.getRepos = () => [repo];
  deps.delay = async () => {};
  return { deps, patches, ghCalls };
}

const task = (over: Partial<StoredTask> = {}): StoredTask => ({
  id: "t-1",
  repo,
  branch: BRANCH,
  status: "in_progress",
  pr: null,
  prCreatedAt: null,
  ...over,
});

const saved: Record<string, string | undefined> = {};
const KEYS = [
  "SHIPWRIGHT_TASK_STORE_URL",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  "SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED",
  "SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED",
];
beforeEach(() => {
  __resetPrOpenTasksCursorForTests();
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.test";
  process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "fake-token";
  process.env.SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED = "false";
  process.env.SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED = "false";
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("server-derived task PR link", () => {
  test("a tick links an in_progress task to its open PR and the Step 9 proof reads true", async () => {
    const t = task();
    expect(step9Proof(t)).toBe(false);
    const h = makeHarness([t], [{ number: 77, createdAt: CREATED_AT }]);
    await reconcilePrState(h.deps);
    expect(h.patches).toEqual([
      { id: "t-1", body: { pr: 77, prCreatedAt: CREATED_AT } },
    ]);
    expect(h.ghCalls).toHaveLength(1);
    const call = h.ghCalls[0];
    expect(call[call.indexOf("--head") + 1]).toBe(BRANCH);
    expect(call[call.indexOf("--repo") + 1]).toBe(repo);
    expect(t.status).toBe("in_progress");
    expect(step9Proof(t)).toBe(true);
  });

  test("a bundle branch is left unlinked", async () => {
    const a = task();
    const b = task({ id: "t-2" });
    const h = makeHarness([a, b], [{ number: 77, createdAt: CREATED_AT }]);
    await reconcilePrState(h.deps);
    expect(h.patches).toEqual([]);
    expect(step9Proof(a)).toBe(false);
  });

  test("a task that already has pr is never overwritten", async () => {
    const t = task({ pr: 5 });
    const h = makeHarness([t], [{ number: 77, createdAt: CREATED_AT }]);
    await reconcilePrState(h.deps);
    expect(t.pr).toBe(5);
  });
});
