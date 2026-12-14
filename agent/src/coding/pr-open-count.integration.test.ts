/**
 * agent/src/coding/pr-open-count.integration.test.ts
 *
 * The count-at-open write on the PR-state tick, driven through the production
 * deps (`buildProductionDeps`) against recorded GitHub fixtures
 * (`__fixtures__/open-count/`) and an in-memory task store, injected clock.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  __resetCiResultsThrottleForTests,
  buildProductionDeps,
  reconcilePrState,
} from "./pr-state-reconciler.ts";

const repo = "acme/example-repo";
const NOW = "2026-07-15T10:20:00.000Z";

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      join(import.meta.dir, "__fixtures__/open-count", name),
      "utf8",
    ),
  );
}

interface Stored {
  id: string;
  repo: string;
  prNumber: number;
  state: string;
  origin: string | null;
  commitsAtOpen: number | null;
  commitsAtMerge: number | null;
}

function makeHarness(
  prs: Array<Partial<Stored>>,
  opts: { ghState?: string; failCommits?: boolean } = {},
) {
  const stored: Stored[] = prs.map((p, i) => ({
    id: `pr-${i + 1}`,
    repo,
    prNumber: i + 1,
    state: "open",
    origin: "shipwright",
    commitsAtOpen: null,
    commitsAtMerge: 3,
    ...p,
  }));
  const patches: Array<{ id: string; body: Record<string, unknown> }> = [];
  const ghCalls: string[] = [];

  const ghJson = async <T>(args: string[]): Promise<T> => {
    if (args[0] === "pr") {
      return { state: opts.ghState ?? "OPEN", mergedAt: null } as T;
    }
    const path = args[1] ?? "";
    ghCalls.push(path);
    if (/pulls\/\d+$/.test(path)) return fixture("pull-created.json") as T;
    if (/pulls\/\d+\/commits/.test(path)) {
      if (opts.failCommits) throw new Error(`gh api ${path} failed`);
      return fixture("pull-commits.json") as T;
    }
    throw new Error(`no fixture for ${path}`);
  };

  const fetchFn = async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), { status: 200 });
    if (u.pathname === "/prs" && (init?.method ?? "GET") === "GET") {
      const state = u.searchParams.get("state");
      // Honor the `fields` projection like the real task store: only the
      // named keys come back, so a key dropped from the list is absent.
      const fields = u.searchParams.get("fields")?.split(",");
      const project = (p: Stored) =>
        fields
          ? Object.fromEntries(
              Object.entries(p).filter(([k]) => fields.includes(k)),
            )
          : p;
      return json({
        prs: stored.filter((p) => p.state === state).map(project),
        nextCursor: null,
      });
    }
    const m = u.pathname.match(/^\/prs\/(.+)$/);
    if (m && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      patches.push({ id: m[1], body });
      const pr = stored.find((p) => p.id === m[1]);
      if (pr && typeof body.commitsAtOpen === "number") {
        pr.commitsAtOpen = body.commitsAtOpen;
      }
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
  deps.now = () => NOW;
  deps.delay = async () => {};
  return { deps, stored, patches, ghCalls };
}

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  __resetCiResultsThrottleForTests();
  for (const k of [
    "SHIPWRIGHT_TASK_STORE_URL",
    "SHIPWRIGHT_TASK_STORE_TOKEN",
    "SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED",
    "SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED",
  ]) {
    saved[k] = process.env[k];
  }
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

describe("count at open on the PR-state tick", () => {
  test("open PR: counts commits dated at or before creation, excluding the later CI-fix commit", async () => {
    const h = makeHarness([{}]);
    await reconcilePrState(h.deps);
    expect(h.patches).toEqual([{ id: "pr-1", body: { commitsAtOpen: 2 } }]);
  });

  test("the later-pushed commit is excluded even when first seen on a later tick, and a recorded count is never re-fetched", async () => {
    const h = makeHarness([{}]);
    await reconcilePrState(h.deps);
    const callsAfterFirst = h.ghCalls.length;
    await reconcilePrState(h.deps);
    expect(h.stored[0].commitsAtOpen).toBe(2);
    expect(h.patches).toHaveLength(1);
    expect(h.ghCalls.length).toBe(callsAfterFirst);
  });

  test("merged record with a null count is backfilled with commits known", async () => {
    const h = makeHarness([{ state: "merged" }]);
    await reconcilePrState(h.deps);
    expect(h.patches).toEqual([{ id: "pr-1", body: { commitsAtOpen: 2 } }]);
  });

  test("merged record with a recorded count is not re-fetched or re-patched", async () => {
    const h = makeHarness([{ state: "merged", commitsAtOpen: 2 }]);
    await reconcilePrState(h.deps);
    expect(h.patches).toEqual([]);
    expect(h.ghCalls).toEqual([]);
  });

  test("fetch failure leaves the count null and the pass completes", async () => {
    const h = makeHarness([{}], { failCommits: true });
    await reconcilePrState(h.deps);
    expect(h.patches).toEqual([]);
    expect(h.stored[0].commitsAtOpen).toBeNull();
  });

  test("a non-Shipwright PR is untouched with no GitHub call", async () => {
    const h = makeHarness([{ origin: "human" }]);
    await reconcilePrState(h.deps);
    expect(h.patches).toEqual([]);
    expect(h.ghCalls).toEqual([]);
  });
});
