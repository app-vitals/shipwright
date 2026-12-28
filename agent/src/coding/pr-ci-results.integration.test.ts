/**
 * agent/src/coding/pr-ci-results.integration.test.ts
 *
 * The CI-results pass on the PR-state tick, driven through the production deps
 * (`buildProductionDeps`) against recorded GitHub fixtures
 * (`__fixtures__/ci-runs/`) and an in-memory task store, with an injected clock.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  __resetCiResultsThrottleForTests,
  buildProductionDeps,
  type PrStateReconcilerDeps,
  reconcilePrState,
} from "./pr-state-reconciler.ts";

const repo = "acme/example-repo";
const HEAD = "aaaa111";
const MERGE = "bbbb222";
const MERGED_AT = "2026-07-15T00:00:00.000Z";
const MIN = 60 * 1000;

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(join(import.meta.dir, "__fixtures__/ci-runs", name), "utf8"),
  );
}

interface StoredPr {
  id: string;
  repo: string;
  prNumber: number;
  state: string;
  mergedAt: string | null;
  ciCheckedAt: string | null;
  commitsAtMerge: number;
  ciResults?: Array<Record<string, unknown>>;
  ciFinalize?: boolean;
}

interface Harness {
  deps: PrStateReconcilerDeps;
  prs: StoredPr[];
  patches: Array<{ id: string; body: Record<string, unknown> }>;
  ghCalls: string[];
  fetchCalls: string[];
  setNow: (iso: string) => void;
  failGh: Set<string>;
}

/** gh routes: `api <path>` -> fixture name, per commit / run. */
function makeHarness(opts: {
  prs: Partial<StoredPr>[];
  gh: Record<string, string>;
  now: string;
}): Harness {
  let now = opts.now;
  const prs: StoredPr[] = opts.prs.map((p, i) => ({
    id: `pr-${i + 1}`,
    repo,
    prNumber: i + 1,
    state: "merged",
    mergedAt: MERGED_AT,
    ciCheckedAt: null,
    commitsAtMerge: 1,
    ...p,
  }));
  const patches: Harness["patches"] = [];
  const ghCalls: string[] = [];
  const fetchCalls: string[] = [];
  const failGh = new Set<string>();

  const ghJson = async <T>(args: string[]): Promise<T> => {
    const path = args[1] ?? "";
    ghCalls.push(path);
    if ([...failGh].some((f) => path.includes(f))) {
      throw new Error(`gh api ${path} failed (exit 1)`);
    }
    const prMatch = path.match(/pulls\/(\d+)$/);
    if (prMatch) {
      return {
        head: { sha: HEAD },
        merge_commit_sha: MERGE,
        commits: 1,
      } as T;
    }
    const name = opts.gh[path];
    if (!name) throw new Error(`no fixture for ${path}`);
    return fixture(name) as T;
  };

  const fetchFn = async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    fetchCalls.push(`${init?.method ?? "GET"} ${u.pathname}${u.search}`);
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    if (u.pathname === "/prs" && (init?.method ?? "GET") === "GET") {
      const wantUnchecked = u.searchParams.get("ciChecked") === "false";
      const items = prs.filter(
        (p) =>
          p.state === u.searchParams.get("state") &&
          (!wantUnchecked || p.ciCheckedAt === null),
      );
      return json({ prs: items, nextCursor: null });
    }
    const m = u.pathname.match(/^\/prs\/(.+)$/);
    if (m && init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      patches.push({ id: m[1], body });
      const pr = prs.find((p) => p.id === m[1]);
      if (pr && Array.isArray(body.ciResults)) {
        pr.ciResults = body.ciResults as Array<Record<string, unknown>>;
        pr.ciFinalize = body.ciFinalize === true;
        const pending = pr.ciResults.some((r) => r.finalConclusion === null);
        if (!pending || pr.ciFinalize) pr.ciCheckedAt = now;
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
  deps.now = () => now;
  deps.delay = async () => {};
  return {
    deps,
    prs,
    patches,
    ghCalls,
    fetchCalls,
    failGh,
    setNow: (iso) => {
      now = iso;
    },
  };
}

const ROUTES = {
  headRuns: `repos/${repo}/actions/runs?head_sha=${HEAD}&per_page=100`,
  mergeRuns: `repos/${repo}/actions/runs?head_sha=${MERGE}&per_page=100`,
};

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  __resetCiResultsThrottleForTests();
  for (const k of [
    "SHIPWRIGHT_TASK_STORE_URL",
    "SHIPWRIGHT_TASK_STORE_TOKEN",
    "SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED",
    "SHIPWRIGHT_AGENT_PR_CI_RESULTS_INTERVAL_MS",
    "SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED",
  ]) {
    saved[k] = process.env[k];
  }
  process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.test";
  process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "fake-token";
  delete process.env.SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED;
  delete process.env.SHIPWRIGHT_AGENT_PR_CI_RESULTS_INTERVAL_MS;
  // This suite asserts exact GitHub/task-store call lists for the CI pass.
  process.env.SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED = "false";
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const at = (minutesAfterMerge: number) =>
  new Date(Date.parse(MERGED_AT) + minutesAfterMerge * MIN).toISOString();

describe("CI-results pass", () => {
  test("a person-merged PR (no Shipwright merge call) gains head and merge commit results", async () => {
    const h = makeHarness({
      prs: [{}],
      now: at(15),
      gh: {
        [ROUTES.headRuns]: "head-runs-clean.json",
        [ROUTES.mergeRuns]: "merge-runs-clean.json",
      },
    });
    await reconcilePrState(h.deps);
    expect(h.patches).toHaveLength(1);
    expect(h.patches[0].body.ciResults).toEqual([
      {
        commitSha: HEAD,
        workflowName: "CI",
        phase: "pre_merge",
        firstConclusion: "success",
        finalConclusion: "success",
        attemptCount: 1,
      },
      {
        commitSha: MERGE,
        workflowName: "CI",
        phase: "post_merge",
        firstConclusion: "success",
        finalConclusion: "success",
        attemptCount: 1,
      },
    ]);
    expect(h.patches[0].body.ciFinalize).toBe(false);
    expect(h.prs[0].ciCheckedAt).not.toBeNull();
  });

  test("a run that passed on attempt 2 has its attempts read and attempt 1's failure is sent", async () => {
    const h = makeHarness({
      prs: [{}],
      now: at(15),
      gh: {
        [ROUTES.headRuns]: "head-runs-rerun.json",
        [ROUTES.mergeRuns]: "merge-runs-clean.json",
        [`repos/${repo}/actions/runs/9002/attempts/1`]:
          "head-run-9002-attempt-1.json",
      },
    });
    await reconcilePrState(h.deps);
    const pre = (
      h.patches[0].body.ciResults as Array<Record<string, unknown>>
    ).find((r) => r.phase === "pre_merge");
    expect(pre).toMatchObject({
      workflowName: "CI",
      firstConclusion: "failure",
      finalConclusion: "success",
      attemptCount: 2,
      attemptConclusions: ["failure", "success"],
    });
    // the latest attempt is already known from the listing; only attempt 1 is fetched
    expect(h.ghCalls.filter((c) => c.includes("/attempts/"))).toEqual([
      `repos/${repo}/actions/runs/9002/attempts/1`,
    ]);
  });

  test("a PR inside the settle window is not fetched at all", async () => {
    const h = makeHarness({ prs: [{}], now: at(5), gh: {} });
    await reconcilePrState(h.deps);
    expect(h.ghCalls).toEqual([]);
    expect(h.patches).toEqual([]);
  });

  test("a PR merged outside the recency window is ignored", async () => {
    const h = makeHarness({
      prs: [{ mergedAt: at(-4 * 24 * 60) }],
      now: at(15),
      gh: {},
    });
    await reconcilePrState(h.deps);
    expect(h.ghCalls).toEqual([]);
  });

  test("a pending run before the cap leaves the PR provisional, and at the cap is stored as pending without blocking", async () => {
    const h = makeHarness({
      prs: [{}],
      now: at(30),
      gh: {
        [ROUTES.headRuns]: "head-runs-clean.json",
        [ROUTES.mergeRuns]: "merge-runs-pending.json",
      },
    });
    await reconcilePrState(h.deps);
    expect(h.patches[0].body.ciFinalize).toBe(false);
    expect(h.prs[0].ciCheckedAt).toBeNull();

    h.setNow(at(61));
    await reconcilePrState(h.deps);
    expect(h.patches).toHaveLength(2);
    expect(h.patches[1].body.ciFinalize).toBe(true);
    const deploy = (
      h.patches[1].body.ciResults as Array<Record<string, unknown>>
    ).find((r) => r.workflowName === "Deploy");
    expect(deploy?.finalConclusion).toBeNull();
    expect(h.prs[0].ciCheckedAt).not.toBeNull();
  });

  test("a complete PR is not fetched again on the next pass", async () => {
    const h = makeHarness({
      prs: [{}],
      now: at(15),
      gh: {
        [ROUTES.headRuns]: "head-runs-clean.json",
        [ROUTES.mergeRuns]: "merge-runs-clean.json",
      },
    });
    await reconcilePrState(h.deps);
    const ghBefore = h.ghCalls.length;
    await reconcilePrState(h.deps);
    expect(h.ghCalls.length).toBe(ghBefore);
    expect(h.patches).toHaveLength(1);
  });

  test("a failed GitHub fetch leaves the PR unchanged and the pass moves on to the next PR", async () => {
    const h = makeHarness({
      prs: [{}, {}],
      now: at(15),
      gh: {
        [ROUTES.headRuns]: "head-runs-clean.json",
        [ROUTES.mergeRuns]: "merge-runs-clean.json",
      },
    });
    h.failGh.add("pulls/1");
    await reconcilePrState(h.deps);
    expect(h.prs[0].ciCheckedAt).toBeNull();
    expect(h.prs[0].ciResults).toBeUndefined();
    expect(h.patches.map((p) => p.id)).toEqual(["pr-2"]);
  });

  test("a failed write logs and moves on", async () => {
    const h = makeHarness({
      prs: [{}, {}],
      now: at(15),
      gh: {
        [ROUTES.headRuns]: "head-runs-clean.json",
        [ROUTES.mergeRuns]: "merge-runs-clean.json",
      },
    });
    const real = h.deps.patchPrRecord;
    let first = true;
    h.deps.patchPrRecord = async (id, fields) => {
      if (first && "ciResults" in fields) {
        first = false;
        throw new Error("task-store PATCH failed → 500");
      }
      return real(id, fields);
    };
    await reconcilePrState(h.deps);
    expect(h.patches.map((p) => p.id)).toEqual(["pr-2"]);
  });

  test("kill switch false: no GitHub or task-store calls from the pass", async () => {
    process.env.SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED = "false";
    const h = makeHarness({ prs: [{}], now: at(15), gh: {} });
    // isolate the pass: other passes' task-store reads are not under test
    h.deps.listOpenPrRecords = async () => ({ items: [], nextCursor: null });
    h.deps.listMergedPrRecords = async () => ({ items: [], nextCursor: null });
    h.deps.listPrOpenTasks = async () => ({ items: [], nextCursor: null });
    h.deps.listInProgressTasks = async () => ({ items: [], nextCursor: null });
    await reconcilePrState(h.deps);
    expect(h.ghCalls).toEqual([]);
    expect(h.fetchCalls).toEqual([]);
  });

  test("the interval throttle skips a tick that comes too soon", async () => {
    process.env.SHIPWRIGHT_AGENT_PR_CI_RESULTS_INTERVAL_MS = String(10 * MIN);
    const h = makeHarness({
      prs: [{}],
      now: at(15),
      gh: {
        [ROUTES.headRuns]: "head-runs-clean.json",
        [ROUTES.mergeRuns]: "merge-runs-pending.json",
      },
    });
    await reconcilePrState(h.deps);
    expect(h.patches).toHaveLength(1);
    h.setNow(at(20));
    await reconcilePrState(h.deps);
    expect(h.patches).toHaveLength(1);
    h.setNow(at(26));
    await reconcilePrState(h.deps);
    expect(h.patches).toHaveLength(2);
  });
});
