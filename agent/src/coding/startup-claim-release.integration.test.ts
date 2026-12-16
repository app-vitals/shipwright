/**
 * agent/src/coding/startup-claim-release.integration.test.ts
 *
 * Start-up pass against an in-memory task-store double (served through the
 * production deps' fetch seam, mirroring the real release routes) with an
 * injected clock. Covers: orphan release before the first dispatch, other
 * agents and fresh claims untouched, skip/branch/pr fields preserved, run
 * once per process, and fail-soft/bounded behaviour on store errors.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  buildProductionDeps,
  releaseStartupClaims,
  runOnceBounded,
} from "./startup-claim-release.ts";

const AGENT = "agent-a";
const START = Date.parse("2026-01-01T12:00:00Z");
const BEFORE = "2026-01-01T11:00:00Z";
const AFTER = "2026-01-01T12:00:05Z";

interface Rec {
  id: string;
  [k: string]: unknown;
}

class StoreDouble {
  tasks: Rec[] = [];
  prs: Rec[] = [];
  calls: string[] = [];
  failList = false;
  hang = false;

  fetch = async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    // The base URL comes from the environment; route on the tail only.
    u.pathname = u.pathname.replace(/^.*?(?=\/(?:tasks|prs)(?:\/|$))/, "");
    const method = init?.method ?? "GET";
    this.calls.push(`${method} ${u.pathname}`);
    if (this.hang) return new Promise<Response>(() => {});
    if (this.failList && method === "GET") {
      return new Response("boom", { status: 500 });
    }
    const json = (b: unknown) => Response.json(b);
    const m = u.pathname.match(/^\/(tasks|prs)(?:\/([^/]+)(\/release)?)?$/);
    if (!m) return new Response("nf", { status: 404 });
    const coll = m[1] === "tasks" ? this.tasks : this.prs;
    const [, , id, rel] = m;
    if (!id) {
      let rows = coll;
      const cb = u.searchParams.get("claimedBy");
      if (cb) rows = rows.filter((r) => r.claimedBy === cb);
      const st = u.searchParams.get("status");
      if (st) rows = rows.filter((r) => r.status === st);
      const repo = u.searchParams.get("repo");
      if (repo) rows = rows.filter((r) => r.repo === repo);
      const state = u.searchParams.get("state");
      if (state) rows = rows.filter((r) => r.state === state);
      return json({ [m[1]]: rows, nextCursor: null });
    }
    const rec = coll.find((r) => r.id === id);
    if (!rec) return new Response("nf", { status: 404 });
    if (!rel) return json(rec);
    // Mirrors TaskService.releaseRow / PullRequestService.release.
    rec.claimedBy = null;
    rec.claimedAt = null;
    rec.heartbeatAt = null;
    if (m[1] === "tasks" && rec.status === "in_progress") {
      rec.status = "pending";
    }
    if (
      m[1] === "prs" &&
      rec.reviewState !== "posted" &&
      rec.reviewState !== "approved"
    ) {
      rec.reviewState = "pending";
    }
    return json(rec);
  };
}

const ENV_KEYS = ["SHIPWRIGHT_TASK_STORE_URL", "SHIPWRIGHT_TASK_STORE_TOKEN"];
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function setup() {
  // buildProductionDeps reads the base URL from the environment; without it
  // the double receives a relative URL that new URL() rejects.
  process.env.SHIPWRIGHT_TASK_STORE_URL = "http://task-store.test";
  process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
  const store = new StoreDouble();
  store.tasks = [
    {
      id: "t-orphan",
      repo: "org/r",
      status: "in_progress",
      claimedBy: AGENT,
      claimedAt: BEFORE,
      heartbeatAt: BEFORE,
      skipCount: 2,
      lastSkipReason: "waiting",
      branch: "feat/x",
      pr: 7,
    },
    {
      id: "t-other",
      repo: "org/r",
      status: "in_progress",
      claimedBy: "agent-b",
      claimedAt: BEFORE,
      heartbeatAt: BEFORE,
    },
    {
      id: "t-fresh",
      repo: "org/r",
      status: "in_progress",
      claimedBy: AGENT,
      claimedAt: AFTER,
      heartbeatAt: AFTER,
    },
    {
      id: "t-hb",
      repo: "org/r",
      status: "in_progress",
      claimedBy: AGENT,
      claimedAt: BEFORE,
      heartbeatAt: AFTER,
    },
  ];
  store.prs = [
    {
      id: "p-claimed",
      repo: "org/r",
      state: "open",
      reviewState: "in_progress",
      claimedBy: AGENT,
      claimedAt: BEFORE,
      heartbeatAt: BEFORE,
    },
    {
      id: "p-posted",
      repo: "org/r",
      state: "open",
      reviewState: "posted",
      claimedBy: AGENT,
      claimedAt: BEFORE,
      heartbeatAt: BEFORE,
    },
    {
      id: "p-other",
      repo: "org/r",
      state: "open",
      reviewState: "in_progress",
      claimedBy: "agent-b",
      claimedAt: BEFORE,
      heartbeatAt: BEFORE,
    },
    {
      id: "p-fresh",
      repo: "org/r",
      state: "open",
      reviewState: "in_progress",
      claimedBy: AGENT,
      claimedAt: AFTER,
      heartbeatAt: AFTER,
    },
  ];
  const deps = buildProductionDeps({
    agentId: AGENT,
    startedAtMs: START,
    getScopedRepos: () => ["org/r"],
    fetchFn: store.fetch,
  });
  return { store, deps };
}

const byId = (rows: Rec[], id: string) => rows.find((r) => r.id === id) as Rec;

describe("start-up claim release (task-store double)", () => {
  test("releases only this agent's pre-start claims, preserving other fields", async () => {
    const { store, deps } = setup();
    await releaseStartupClaims(deps);

    const t = byId(store.tasks, "t-orphan");
    expect(t.status).toBe("pending");
    expect(t.claimedBy).toBeNull();
    expect(t.skipCount).toBe(2);
    expect(t.lastSkipReason).toBe("waiting");
    expect(t.branch).toBe("feat/x");
    expect(t.pr).toBe(7);

    expect(byId(store.tasks, "t-other").claimedBy).toBe("agent-b");
    expect(byId(store.tasks, "t-fresh").claimedBy).toBe(AGENT);
    expect(byId(store.tasks, "t-hb").claimedBy).toBe(AGENT);

    const p = byId(store.prs, "p-claimed");
    expect(p.claimedBy).toBeNull();
    expect(p.reviewState).toBe("pending");
    const posted = byId(store.prs, "p-posted");
    expect(posted.claimedBy).toBeNull();
    expect(posted.reviewState).toBe("posted");
    expect(byId(store.prs, "p-other").claimedBy).toBe("agent-b");
    expect(byId(store.prs, "p-fresh").claimedBy).toBe(AGENT);
  });

  test("runs once per process: later calls do nothing", async () => {
    const { store, deps } = setup();
    const gate = runOnceBounded((s) => releaseStartupClaims(deps, s), 1000);
    await gate();
    const callsAfterFirst = store.calls.length;
    // A claim taken later by an earlier-looking record must not be swept.
    byId(store.tasks, "t-fresh").claimedAt = BEFORE;
    byId(store.tasks, "t-fresh").heartbeatAt = BEFORE;
    await gate();
    await gate();
    expect(store.calls.length).toBe(callsAfterFirst);
    expect(byId(store.tasks, "t-fresh").claimedBy).toBe(AGENT);
  });

  test("the gate resolves only after releases finish (before dispatch)", async () => {
    const { store, deps } = setup();
    const gate = runOnceBounded((s) => releaseStartupClaims(deps, s), 1000);
    await gate();
    // At the point the first dispatch would start, the orphan is released.
    expect(byId(store.tasks, "t-orphan").status).toBe("pending");
  });

  test("a task-store error is logged and the gate still resolves", async () => {
    const { store, deps } = setup();
    store.failList = true;
    const gate = runOnceBounded((s) => releaseStartupClaims(deps, s), 1000);
    await gate();
    expect(byId(store.tasks, "t-orphan").claimedBy).toBe(AGENT);
  });

  test("a hung task store times out within the bound", async () => {
    const { store, deps } = setup();
    store.hang = true;
    const gate = runOnceBounded((s) => releaseStartupClaims(deps, s), 50);
    const t0 = Date.now();
    await gate();
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
