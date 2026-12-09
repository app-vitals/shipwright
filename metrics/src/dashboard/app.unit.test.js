/**
 * metrics/src/dashboard/app.unit.test.js
 * Unit tests for the pure fetch-concurrency helper extracted from app.js
 * (fetchConcurrent). app.js is a plain browser `<script>` (not an ES module,
 * no DOM globals touched outside DOMContentLoaded) — importing it for its
 * side effect exposes the pure helper on `globalThis.__dashboardAppTestExports`
 * only when `window` is undefined (i.e. under bun:test), so this file needs
 * no DOM/browser globals to run.
 */

import { beforeAll, describe, expect, test } from "bun:test";

let fetchConcurrent;
let createLoadSupervisor;
let createRefreshScheduler;
let createSectionLoader;
let computeFleetWeightedAvgCommits;
let buildCoverageTrend;
let fmtCoverageDelta;
let buildAdminTasksHref;
let fmtAsOfMeta;
let resolveTheme;
let nextTheme;
let fmtReadinessHeadline;
let sortFailingChecks;
let fmtFailingCheck;
let buildReadinessRows;
let buildReadinessTrend;
let normalizeAccountId;
let buildQuery;
let buildCoreUrls;
let buildSectionPath;
let accountSearch;
let bootAccount;

beforeAll(async () => {
  await import("./app.js");
  ({
    fetchConcurrent,
    createLoadSupervisor,
    createRefreshScheduler,
    createSectionLoader,
    computeFleetWeightedAvgCommits,
    buildCoverageTrend,
    fmtCoverageDelta,
    buildAdminTasksHref,
    fmtAsOfMeta,
    resolveTheme,
    nextTheme,
    fmtReadinessHeadline,
    sortFailingChecks,
    fmtFailingCheck,
    buildReadinessRows,
    buildReadinessTrend,
    normalizeAccountId,
    buildQuery,
    buildCoreUrls,
    buildSectionPath,
    accountSearch,
    bootAccount,
  } = globalThis.__dashboardAppTestExports);
});

describe("fetchConcurrent", () => {
  test("issues every request before any of them settles", async () => {
    const callOrder = [];
    const gates = {
      "/one": deferred(),
      "/two": deferred(),
      "/three": deferred(),
    };
    const fakeFetch = (url) => {
      callOrder.push(url);
      return gates[url].promise.then(() => ({
        json: async () => ({ id: url }),
      }));
    };

    const entries = [
      { url: "/one", parse: (r) => r.json() },
      { url: "/two", parse: (r) => r.json() },
      { url: "/three", parse: (r) => r.json() },
    ];

    const resultPromise = fetchConcurrent(entries, fakeFetch);

    // All three requests are in flight before any of them has resolved.
    await Promise.resolve();
    expect(callOrder).toEqual(["/one", "/two", "/three"]);

    gates["/one"].resolve();
    gates["/two"].resolve();
    gates["/three"].resolve();
    await resultPromise;
  });

  test("results come back in entry order even when requests settle out of order", async () => {
    const gates = { "/a": deferred(), "/b": deferred(), "/c": deferred() };
    const fakeFetch = (url) =>
      gates[url].promise.then(() => ({ json: async () => ({ id: url }) }));

    const entries = [
      { url: "/a", parse: (r) => r.json() },
      { url: "/b", parse: (r) => r.json() },
      { url: "/c", parse: (r) => r.json() },
    ];

    const resultPromise = fetchConcurrent(entries, fakeFetch);
    gates["/c"].resolve();
    gates["/a"].resolve();
    gates["/b"].resolve();

    expect(await resultPromise).toEqual([
      { id: "/a" },
      { id: "/b" },
      { id: "/c" },
    ]);
  });

  test("a per-entry onError fallback (e.g. to null) does not affect other entries", async () => {
    const callOrder = [];
    const fakeFetch = (url) => {
      callOrder.push(url);
      if (url === "/fails") {
        return Promise.reject(new Error("boom"));
      }
      return Promise.resolve({ json: async () => ({ ok: url }) });
    };

    const errors = [];
    const entries = [
      { url: "/before", parse: (r) => r.json() },
      {
        url: "/fails",
        parse: (r) => r.json(),
        onError: (err) => {
          errors.push(err);
          return null;
        },
      },
      { url: "/after", parse: (r) => r.json() },
    ];

    const results = await fetchConcurrent(entries, fakeFetch);

    expect(callOrder).toEqual(["/before", "/fails", "/after"]);
    expect(results).toEqual([{ ok: "/before" }, null, { ok: "/after" }]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect(errors[0].message).toBe("boom");
  });

  test("an entry without onError propagates its rejection (matches summary/trends' uncaught behavior)", async () => {
    const fakeFetch = (url) => {
      if (url === "/summary") return Promise.reject(new Error("summary down"));
      return Promise.resolve({ json: async () => ({ ok: true }) });
    };

    const entries = [{ url: "/summary", parse: (r) => r.json() }];

    await expect(fetchConcurrent(entries, fakeFetch)).rejects.toThrow(
      "summary down",
    );
  });

  test("a rejection with no onError rejects the batch, while sibling requests were still issued", async () => {
    const callOrder = [];
    const fakeFetch = (url) => {
      callOrder.push(url);
      if (url === "/summary") return Promise.reject(new Error("summary down"));
      return Promise.resolve({ json: async () => ({ ok: true }) });
    };

    const entries = [
      { url: "/summary", parse: (r) => r.json() },
      { url: "/trends", parse: (r) => r.json() },
    ];

    await expect(fetchConcurrent(entries, fakeFetch)).rejects.toThrow(
      "summary down",
    );
    expect(callOrder).toEqual(["/summary", "/trends"]);
  });

  test("parse errors also route through onError when provided", async () => {
    const fakeFetch = () =>
      Promise.resolve({
        json: async () => {
          throw new Error("bad json");
        },
      });

    const errors = [];
    const entries = [
      {
        url: "/queue",
        parse: (r) => r.json(),
        onError: (err) => {
          errors.push(err);
          return null;
        },
      },
    ];

    const results = await fetchConcurrent(entries, fakeFetch);
    expect(results).toEqual([null]);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe("bad json");
  });

  test("empty entries resolves to an empty array without calling fetch", async () => {
    let called = false;
    const fakeFetch = () => {
      called = true;
      return Promise.resolve({ json: async () => ({}) });
    };

    const results = await fetchConcurrent([], fakeFetch);
    expect(results).toEqual([]);
    expect(called).toBe(false);
  });
});

describe("computeFleetWeightedAvgCommits", () => {
  test("single repo with avgCommitCount and commitBreakdown → returns weighted average (weight = byOrigin.shipwright)", () => {
    const repos = [
      {
        repo: "org/alpha",
        byOrigin: {
          shipwright: 5,
          ci: 1,
          dependency_bot: 0,
          human: 0,
          unknown: 0,
        },
        avgCommitCount: 4.0,
        commitBreakdown: {
          docsRefresh: 0.5,
          reviewPatch: 1.5,
          ciFix: 0.5,
          implementation: 1.5,
        },
      },
    ];

    const result = computeFleetWeightedAvgCommits(repos);

    expect(result.avgCommitCount).toBe(4.0);
    expect(result.commitBreakdown).toEqual({
      docsRefresh: 0.5,
      reviewPatch: 1.5,
      ciFix: 0.5,
      implementation: 1.5,
    });
  });

  test("multiple repos with different qualifying counts → computes fleet-wide weighted average", () => {
    const repos = [
      {
        repo: "org/alpha",
        byOrigin: {
          shipwright: 10,
          ci: 1,
          dependency_bot: 0,
          human: 0,
          unknown: 0,
        },
        avgCommitCount: 3.0,
        commitBreakdown: {
          docsRefresh: 0.3,
          reviewPatch: 0.9,
          ciFix: 0.6,
          implementation: 1.2,
        },
      },
      {
        repo: "org/beta",
        byOrigin: {
          shipwright: 5,
          ci: 2,
          dependency_bot: 0,
          human: 0,
          unknown: 0,
        },
        avgCommitCount: 4.0,
        commitBreakdown: {
          docsRefresh: 0.4,
          reviewPatch: 1.2,
          ciFix: 0.8,
          implementation: 1.6,
        },
      },
    ];

    const result = computeFleetWeightedAvgCommits(repos);

    // weighted avg = (10 * 3.0 + 5 * 4.0) / (10 + 5) = (30 + 20) / 15 = 3.33...
    expect(result.avgCommitCount).toBeCloseTo(3.33, 2);

    // weighted breakdown:
    // docsRefresh: (10 * 0.3 + 5 * 0.4) / 15 = (3 + 2) / 15 = 0.333...
    expect(result.commitBreakdown.docsRefresh).toBeCloseTo(0.333, 2);

    // reviewPatch: (10 * 0.9 + 5 * 1.2) / 15 = (9 + 6) / 15 = 1.0
    expect(result.commitBreakdown.reviewPatch).toBe(1.0);

    // ciFix: (10 * 0.6 + 5 * 0.8) / 15 = (6 + 4) / 15 = 0.6666...
    expect(result.commitBreakdown.ciFix).toBeCloseTo(0.667, 2);

    // implementation: (10 * 1.2 + 5 * 1.6) / 15 = (12 + 8) / 15 = 1.333...
    expect(result.commitBreakdown.implementation).toBeCloseTo(1.333, 2);
  });

  test("all repos with null avgCommitCount → returns null for avgCommitCount and commitBreakdown", () => {
    const repos = [
      {
        repo: "org/alpha",
        byOrigin: {
          shipwright: 5,
          ci: 1,
          dependency_bot: 0,
          human: 0,
          unknown: 0,
        },
        avgCommitCount: null,
        commitBreakdown: null,
      },
      {
        repo: "org/beta",
        byOrigin: {
          shipwright: 3,
          ci: 2,
          dependency_bot: 0,
          human: 0,
          unknown: 0,
        },
        avgCommitCount: null,
        commitBreakdown: null,
      },
    ];

    const result = computeFleetWeightedAvgCommits(repos);

    expect(result.avgCommitCount).toBeNull();
    expect(result.commitBreakdown).toBeNull();
  });

  test("empty repos array → returns null for avgCommitCount and commitBreakdown", () => {
    const repos = [];

    const result = computeFleetWeightedAvgCommits(repos);

    expect(result.avgCommitCount).toBeNull();
    expect(result.commitBreakdown).toBeNull();
  });

  test("repos with no qualifying shipwright PRs (byOrigin.shipwright = 0) → skipped from weighting", () => {
    const repos = [
      {
        repo: "org/alpha",
        byOrigin: {
          shipwright: 10,
          ci: 0,
          dependency_bot: 0,
          human: 0,
          unknown: 0,
        },
        avgCommitCount: 5.0,
        commitBreakdown: {
          docsRefresh: 0.5,
          reviewPatch: 1.5,
          ciFix: 0.5,
          implementation: 2.5,
        },
      },
      {
        repo: "org/beta",
        byOrigin: {
          shipwright: 0,
          ci: 5,
          dependency_bot: 0,
          human: 0,
          unknown: 0,
        },
        avgCommitCount: 3.0,
        commitBreakdown: {
          docsRefresh: 0.3,
          reviewPatch: 0.9,
          ciFix: 0.6,
          implementation: 1.2,
        },
      },
    ];

    const result = computeFleetWeightedAvgCommits(repos);

    // Only org/alpha should count (org/beta has 0 shipwright PRs)
    expect(result.avgCommitCount).toBe(5.0);
    expect(result.commitBreakdown).toEqual({
      docsRefresh: 0.5,
      reviewPatch: 1.5,
      ciFix: 0.5,
      implementation: 2.5,
    });
  });

  test("mixed case: some repos with null, some with data → uses only repos with data", () => {
    const repos = [
      {
        repo: "org/alpha",
        byOrigin: {
          shipwright: 10,
          ci: 0,
          dependency_bot: 0,
          human: 0,
          unknown: 0,
        },
        avgCommitCount: 2.0,
        commitBreakdown: {
          docsRefresh: 0.2,
          reviewPatch: 0.8,
          ciFix: 0.4,
          implementation: 0.6,
        },
      },
      {
        repo: "org/beta",
        byOrigin: {
          shipwright: 5,
          ci: 0,
          dependency_bot: 0,
          human: 0,
          unknown: 0,
        },
        avgCommitCount: null,
        commitBreakdown: null,
      },
    ];

    const result = computeFleetWeightedAvgCommits(repos);

    // Only org/alpha should count (org/beta has null)
    expect(result.avgCommitCount).toBe(2.0);
    expect(result.commitBreakdown).toEqual({
      docsRefresh: 0.2,
      reviewPatch: 0.8,
      ciFix: 0.4,
      implementation: 0.6,
    });
  });
});

describe("buildCoverageTrend", () => {
  const trend = [
    {
      repo: "org/alpha",
      measuredAt: "2026-06-10T12:00:00.000Z",
      commitSha: "a",
      linesPct: 81,
    },
    {
      repo: "org/beta",
      measuredAt: "2026-06-12T09:00:00.000Z",
      commitSha: "b",
      linesPct: 64,
    },
    {
      repo: "org/alpha",
      measuredAt: "2026-06-17T12:00:00.000Z",
      commitSha: "c",
      linesPct: 82.5,
    },
  ];

  test("one dataset per repo with one point per snapshot (null where a repo has none)", () => {
    const { labels, datasets } = buildCoverageTrend(trend, "");
    expect(labels).toHaveLength(3);
    expect(datasets.map((d) => d.label)).toEqual(["org/alpha", "org/beta"]);
    expect(datasets[0].data).toEqual([81, null, 82.5]);
    expect(datasets[1].data).toEqual([null, 64, null]);
  });

  test("repo filter restricts to that repo's series", () => {
    const { labels, datasets } = buildCoverageTrend(trend, "org/alpha");
    expect(labels).toHaveLength(2);
    expect(datasets).toHaveLength(1);
    expect(datasets[0].label).toBe("org/alpha");
    expect(datasets[0].data).toEqual([81, 82.5]);
  });

  test("empty input yields no labels or datasets", () => {
    expect(buildCoverageTrend([], "")).toEqual({ labels: [], datasets: [] });
    expect(buildCoverageTrend(undefined, "org/x").datasets).toEqual([]);
  });
});

describe("fmtCoverageDelta", () => {
  test("signs positive and negative deltas, formats to 1 decimal", () => {
    expect(fmtCoverageDelta(1.5)).toEqual({ text: "+1.5 pp", cls: "good" });
    expect(fmtCoverageDelta(-0.25).text).toBe("-0.3 pp");
    expect(fmtCoverageDelta(-2).cls).toBe("critical");
    expect(fmtCoverageDelta(0)).toEqual({ text: "0.0 pp", cls: "" });
  });

  test("null delta renders an em dash", () => {
    expect(fmtCoverageDelta(null)).toEqual({ text: "—", cls: "" });
  });
});

describe("buildAdminTasksHref (SCM-8.4)", () => {
  const filter = {
    originKind: "cron",
    originRef: "test-readiness",
    createdFrom: "2026-11-11T08:00:00.000Z",
    createdTo: "2026-11-18T07:59:59.999Z",
    source: "system-cron",
    bucket: "shipped",
  };

  test("targets /admin/tasks on the admin base with table view and all owners", () => {
    const url = new URL(buildAdminTasksHref("http://admin:3001/", filter));
    expect(url.origin).toBe("http://admin:3001");
    expect(url.pathname).toBe("/admin/tasks");
    expect(url.searchParams.get("view")).toBe("table");
    expect(url.searchParams.get("owner")).toBe("all");
  });

  test("forwards every filter param verbatim, including metrics-side bucket/sourceNot", () => {
    const url = new URL(
      buildAdminTasksHref("", {
        ...filter,
        sourceNot: "system-cron",
        status: "cancelled",
      }),
      "http://x",
    );
    for (const [k, v] of Object.entries({
      ...filter,
      sourceNot: "system-cron",
      status: "cancelled",
    })) {
      expect(url.searchParams.get(k)).toBe(v);
    }
  });

  test("empty admin base yields a same-origin relative href; missing filter is tolerated", () => {
    expect(buildAdminTasksHref("", filter).startsWith("/admin/tasks?")).toBe(
      true,
    );
    expect(buildAdminTasksHref(undefined, undefined)).toBe(
      "/admin/tasks?view=table&owner=all",
    );
  });
});

describe("fmtAsOfMeta (SCM-8.4)", () => {
  test("pluralizes repo scope", () => {
    expect(fmtAsOfMeta({ repoCount: 3 })).toBe("3 repos");
    expect(fmtAsOfMeta({ repoCount: 1 })).toBe("1 repo");
    expect(fmtAsOfMeta(undefined)).toBe("0 repos");
  });
});

describe("resolveTheme", () => {
  test("a saved choice wins over the system preference", () => {
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  test("with no saved choice it follows the system preference", () => {
    expect(resolveTheme(null, true)).toBe("dark");
    expect(resolveTheme(null, false)).toBe("light");
  });

  test("an unrecognised saved value is ignored", () => {
    expect(resolveTheme("sepia", true)).toBe("dark");
    expect(resolveTheme("", false)).toBe("light");
    expect(resolveTheme(undefined, false)).toBe("light");
  });
});

describe("nextTheme", () => {
  test("flips between the two themes", () => {
    expect(nextTheme("dark")).toBe("light");
    expect(nextTheme("light")).toBe("dark");
  });

  test("treats a missing theme as light", () => {
    expect(nextTheme(null)).toBe("dark");
  });
});

describe("readiness formatters (RDY-5.1)", () => {
  test("fmtReadinessHeadline renders the percentage and repo count", () => {
    expect(
      fmtReadinessHeadline({ percentAtOrAboveFloor: 50, repoCount: 2 }),
    ).toEqual({
      headline: "50% of repos at Level 3+",
      count: "2 repos",
    });
    expect(
      fmtReadinessHeadline({ percentAtOrAboveFloor: 33.3, repoCount: 1 }),
    ).toEqual({
      headline: "33.3% of repos at Level 3+",
      count: "1 repo",
    });
  });

  test("fmtReadinessHeadline handles no fresh repos", () => {
    expect(
      fmtReadinessHeadline({ percentAtOrAboveFloor: null, repoCount: 0 }),
    ).toEqual({
      headline: "No up-to-date repos scored",
      count: "0 repos",
    });
  });

  test("sortFailingChecks orders lowest level first, then by id, without mutating", () => {
    const checks = [
      { id: "b", level: 3, owner: "x", ownerRunning: true },
      { id: "z", level: 2, owner: "x", ownerRunning: true },
      { id: "a", level: 3, owner: "x", ownerRunning: true },
    ];
    expect(sortFailingChecks(checks).map((c) => c.id)).toEqual(["z", "a", "b"]);
    expect(checks.map((c) => c.id)).toEqual(["b", "z", "a"]);
  });

  test("fmtFailingCheck names the owner cron, or '<owner> not running'", () => {
    expect(
      fmtFailingCheck({
        id: "lockfile",
        level: 2,
        owner: "test-readiness",
        ownerRunning: true,
      }),
    ).toEqual({
      id: "lockfile",
      level: 2,
      ownerText: "test-readiness",
      noOwner: false,
    });
    expect(
      fmtFailingCheck({
        id: "preview-env",
        level: 3,
        owner: "environments-scan",
        ownerRunning: false,
      }),
    ).toEqual({
      id: "preview-env",
      level: 3,
      ownerText: "environments-scan not running",
      noOwner: true,
    });
  });

  test("buildReadinessRows maps repos to level plus sorted failing checks and stale flag", () => {
    const rows = buildReadinessRows([
      {
        repo: "org/beta",
        level: 2,
        stale: true,
        failingChecks: [
          {
            id: "preview-env",
            level: 3,
            owner: "environments-scan",
            ownerRunning: false,
          },
          {
            id: "lockfile",
            level: 2,
            owner: "test-readiness",
            ownerRunning: true,
          },
        ],
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].repo).toBe("org/beta");
    expect(rows[0].level).toBe(2);
    expect(rows[0].stale).toBe(true);
    expect(rows[0].checks.map((c) => c.id)).toEqual([
      "lockfile",
      "preview-env",
    ]);
    expect(rows[0].checks[1].ownerText).toBe("environments-scan not running");
  });

  test("buildReadinessTrend labels weeks and keeps null gaps", () => {
    const t = buildReadinessTrend([
      {
        weekStart: "2026-06-01T00:00:00.000Z",
        percentAtOrAboveFloor: null,
        repoCount: 0,
      },
      {
        weekStart: "2026-06-08T00:00:00.000Z",
        percentAtOrAboveFloor: 50,
        repoCount: 2,
      },
    ]);
    expect(t.labels).toEqual(["2026-06-01", "2026-06-08"]);
    expect(t.data).toEqual([null, 50]);
  });
});

// ─── Load supersede + visibility-aware refresh (metrics-page-load-2.1) ───────

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createLoadSupervisor", () => {
  test("load A then B before A resolves: only B renders and A's requests got an abort signal", async () => {
    const gates = { A: deferred(), B: deferred() };
    const signals = {};
    const rendered = [];
    const supervisor = createLoadSupervisor({
      runLoad: (signal, tag) => {
        signals[tag] = signal;
        return gates[tag].promise;
      },
      render: (data) => rendered.push(data),
      onError: () => {},
    });

    const a = supervisor.start("A");
    const b = supervisor.start("B");
    expect(signals.A.aborted).toBe(true);
    expect(signals.B.aborted).toBe(false);

    gates.B.resolve("data-B");
    gates.A.resolve("data-A"); // A resolves late, after B
    const [resA, resB] = await Promise.all([a, b]);

    expect(rendered).toEqual(["data-B"]);
    expect(resA.status).toBe("superseded");
    expect(resB.status).toBe("rendered");
  });

  test("a superseded load's rejection is not reported", async () => {
    const errors = [];
    const gate = deferred();
    const supervisor = createLoadSupervisor({
      runLoad: (_s, tag) => (tag === "A" ? gate.promise : Promise.resolve(1)),
      render: () => {},
      onError: (e) => errors.push(e),
    });
    const a = supervisor.start("A");
    await supervisor.start("B");
    gate.resolve(Promise.reject(new Error("aborted")));
    await a.catch(() => {});
    expect(errors).toEqual([]);
  });

  test("reports isInFlight while a load is pending and reports current-load errors", async () => {
    const gate = deferred();
    const errors = [];
    const supervisor = createLoadSupervisor({
      runLoad: () => gate.promise.then(() => Promise.reject(new Error("boom"))),
      render: () => {},
      onError: (e) => errors.push(e.message),
    });
    const p = supervisor.start();
    expect(supervisor.isInFlight()).toBe(true);
    gate.resolve();
    const res = await p;
    expect(res.status).toBe("error");
    expect(errors).toEqual(["boom"]);
    expect(supervisor.isInFlight()).toBe(false);
  });
});

function makeHarness({ visibility = "visible", getArgs } = {}) {
  const h = {
    visibility,
    requests: [],
    loadArgs: [],
    timeouts: new Map(),
    intervals: new Map(),
    nextId: 1,
    countdowns: [],
    rendered: [],
    gates: [],
  };
  const supervisor = createLoadSupervisor({
    runLoad: (signal, ...args) => {
      h.requests.push(signal);
      h.loadArgs.push(args);
      const g = deferred();
      h.gates.push(g);
      return g.promise;
    },
    render: (d) => h.rendered.push(d),
    onError: () => {},
  });
  h.scheduler = createRefreshScheduler({
    supervisor,
    intervalSec: 60,
    getVisibility: () => h.visibility,
    setTimer: (fn, ms) => {
      const id = h.nextId++;
      h.timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => h.timeouts.delete(id),
    setTicker: (fn, ms) => {
      const id = h.nextId++;
      h.intervals.set(id, { fn, ms });
      return id;
    },
    clearTicker: (id) => h.intervals.delete(id),
    onCountdown: (n) => h.countdowns.push(n),
    ...(getArgs ? { getArgs } : {}),
  });
  h.fireTimeout = () => {
    const [[id, t]] = [...h.timeouts];
    h.timeouts.delete(id);
    t.fn();
  };
  return h;
}

describe("createRefreshScheduler", () => {
  test("a refresh tick during an in-flight load starts no new requests", async () => {
    const h = makeHarness();
    const first = h.scheduler.loadNow();
    expect(h.requests.length).toBe(1);
    h.scheduler.tick();
    h.scheduler.tick();
    expect(h.requests.length).toBe(1);
    h.gates[0].resolve("x");
    await first;
    // Settling re-arms exactly one 60s timer.
    expect([...h.timeouts.values()].map((t) => t.ms)).toEqual([60000]);
  });

  test("a tick when idle starts one load; the timer re-arms after it settles", async () => {
    const h = makeHarness();
    const first = h.scheduler.loadNow();
    h.gates[0].resolve("x");
    await first;
    h.fireTimeout();
    expect(h.requests.length).toBe(2);
    h.gates[1].resolve("y");
    await Promise.resolve();
    await Promise.resolve();
    expect(h.timeouts.size).toBe(1);
  });

  test("no requests while hidden; exactly one load on transition to visible", async () => {
    const h = makeHarness({ visibility: "hidden" });
    h.scheduler.loadNow();
    h.scheduler.tick();
    h.scheduler.onVisibilityChange();
    expect(h.requests.length).toBe(0);
    expect(h.timeouts.size).toBe(0);
    expect(h.intervals.size).toBe(0);

    h.visibility = "visible";
    h.scheduler.onVisibilityChange();
    expect(h.requests.length).toBe(1);
    h.gates[0].resolve("x");
    await Promise.resolve();
    await Promise.resolve();
    expect(h.requests.length).toBe(1);
    expect(h.timeouts.size).toBe(1); // timer resumed
    expect(h.intervals.size).toBe(1); // countdown resumed
  });

  test("becoming hidden stops the timer and countdown", async () => {
    const h = makeHarness();
    const p = h.scheduler.loadNow();
    h.gates[0].resolve("x");
    await p;
    expect(h.timeouts.size).toBe(1);
    expect(h.intervals.size).toBe(1);
    h.visibility = "hidden";
    h.scheduler.onVisibilityChange();
    expect(h.timeouts.size).toBe(0);
    expect(h.intervals.size).toBe(0);
  });

  test("countdown starts at the interval and counts down each second", async () => {
    const h = makeHarness();
    const p = h.scheduler.loadNow();
    h.gates[0].resolve("x");
    await p;
    const [[, tick]] = [...h.intervals];
    expect(tick.ms).toBe(1000);
    tick.fn();
    tick.fn();
    expect(h.countdowns).toEqual([60, 59, 58]);
  });

  test("a range change (loadNow) mid-load supersedes the previous load", async () => {
    const h = makeHarness();
    h.scheduler.loadNow();
    h.scheduler.loadNow();
    expect(h.requests.length).toBe(2);
    expect(h.requests[0].aborted).toBe(true);
    expect(h.requests[1].aborted).toBe(false);
  });

  test("timer ticks and tab-visible reloads forward the live current range to runLoad", async () => {
    let currentRange = "today";
    const h = makeHarness({ getArgs: () => [currentRange] });
    const first = h.scheduler.loadNow(currentRange);
    h.gates[0].resolve("x");
    await first;

    // Range changes after the timer was armed; the tick must use the new one.
    currentRange = "7d";
    h.fireTimeout();
    expect(h.requests.length).toBe(2);
    h.gates[1].resolve("y");
    await Promise.resolve();
    await Promise.resolve();

    h.visibility = "hidden";
    h.scheduler.onVisibilityChange();
    currentRange = "30d";
    h.visibility = "visible";
    h.scheduler.onVisibilityChange();
    expect(h.loadArgs).toEqual([["today"], ["7d"], ["30d"]]);
  });
});

describe("createSectionLoader", () => {
  function setup(overrides = {}) {
    const fetches = [];
    const rendered = [];
    const errors = [];
    const states = [];
    const loader = createSectionLoader({
      fetchSection: (key, signal, range) => {
        const d = deferred();
        fetches.push({ key, range, signal, d });
        return d.promise;
      },
      render: (key, data) => rendered.push([key, data]),
      onError: (key, err) => errors.push([key, err.message]),
      onState: (key, state) => states.push([key, state]),
      ...overrides,
    });
    return { loader, fetches, rendered, errors, states };
  }

  test("ensureLoaded fetches a section once, however often it is asked", async () => {
    const { loader, fetches, rendered } = setup();
    const first = loader.ensureLoaded("features", "7d");
    loader.ensureLoaded("features", "7d");
    expect(fetches).toHaveLength(1);
    fetches[0].d.resolve({ rows: 1 });
    await first;
    loader.ensureLoaded("features", "7d");
    expect(fetches).toHaveLength(1);
    expect(rendered).toEqual([["features", { rows: 1 }]]);
    expect(loader.isRequested("features")).toBe(true);
    expect(loader.isRequested("tokens")).toBe(false);
  });

  test("reloadLoaded refetches only sections that were requested", async () => {
    const { loader, fetches } = setup();
    const p = loader.ensureLoaded("features", "7d");
    fetches[0].d.resolve({});
    await p;
    loader.ensureLoaded("tokens", "7d");
    fetches[1].d.resolve({});
    fetches.length = 0;
    loader.reloadLoaded("30d");
    expect(fetches.map((f) => [f.key, f.range])).toEqual([
      ["features", "30d"],
      ["tokens", "30d"],
    ]);
  });

  test("reloadLoaded with nothing requested issues no requests", () => {
    const { loader, fetches } = setup();
    loader.reloadLoaded("30d");
    expect(fetches).toHaveLength(0);
  });

  test("a failing section reports only its own error; others still render", async () => {
    const { loader, fetches, rendered, errors } = setup();
    const a = loader.ensureLoaded("features", "7d");
    const b = loader.ensureLoaded("tokens", "7d");
    fetches[0].d.reject(new Error("boom"));
    fetches[1].d.resolve({ ok: true });
    expect((await a).status).toBe("error");
    expect((await b).status).toBe("rendered");
    expect(errors).toEqual([["features", "boom"]]);
    expect(rendered).toEqual([["tokens", { ok: true }]]);
  });

  test("a throwing render is isolated to its section as an error", async () => {
    const errors = [];
    const { loader, fetches } = setup({
      render: (key) => {
        if (key === "features") throw new Error("bad render");
      },
      onError: (key, err) => errors.push([key, err.message]),
    });
    const a = loader.ensureLoaded("features", "7d");
    const b = loader.ensureLoaded("tokens", "7d");
    fetches[0].d.resolve({});
    fetches[1].d.resolve({});
    expect((await a).status).toBe("error");
    expect((await b).status).toBe("rendered");
    expect(errors).toEqual([["features", "bad render"]]);
  });

  test("retry refetches a failed section", async () => {
    const { loader, fetches, rendered } = setup();
    const a = loader.ensureLoaded("features", "7d");
    fetches[0].d.reject(new Error("boom"));
    await a;
    const r = loader.retry("features", "7d");
    expect(fetches).toHaveLength(2);
    fetches[1].d.resolve({ rows: 2 });
    expect((await r).status).toBe("rendered");
    expect(rendered).toEqual([["features", { rows: 2 }]]);
  });

  test("a deferred response for an old range is discarded and its signal aborted", async () => {
    const { loader, fetches, rendered } = setup();
    const old = loader.ensureLoaded("features", "7d");
    const stale = fetches[0];
    const fresh = loader.reloadLoaded("30d");
    expect(stale.signal.aborted).toBe(true);
    fetches[1].d.resolve({ range: "30d" });
    await fresh;
    stale.d.resolve({ range: "7d" });
    expect((await old).status).toBe("superseded");
    expect(rendered).toEqual([["features", { range: "30d" }]]);
  });

  test("reports loading and settled states per section", async () => {
    const { loader, fetches, states } = setup();
    const a = loader.ensureLoaded("features", "7d");
    fetches[0].d.resolve({});
    await a;
    const b = loader.ensureLoaded("tokens", "7d");
    fetches[1].d.reject(new Error("x"));
    await b;
    expect(states).toEqual([
      ["features", "loading"],
      ["features", "loaded"],
      ["tokens", "loading"],
      ["tokens", "error"],
    ]);
  });
});

describe("account param handling", () => {
  test("normalizeAccountId treats empty / all / missing as no account", () => {
    for (const v of [null, undefined, "", "  ", "all", "ALL"]) {
      expect(normalizeAccountId(v)).toBeNull();
    }
    expect(normalizeAccountId(" acct_1 ")).toBe("acct_1");
  });

  test("accountSearch prefers ?accountId=, then ?account=, then the cookie", () => {
    expect(accountSearch("?account=acct_1")).toBe("acct_1");
    expect(accountSearch("?account=all")).toBeNull();
    // matches the server: the legacy accountId wins when both are present
    expect(accountSearch("?account=a&accountId=b")).toBe("b");
    expect(accountSearch("", "x=1; shipwright_account=acct_c")).toBe("acct_c");
    expect(accountSearch("", "shipwright_account=all")).toBeNull();
    expect(accountSearch("", "shipwright_account=%E0%A4%A")).toBeNull();
    // an explicit param overrides the cookie, including an explicit "all"
    expect(accountSearch("?account=a", "shipwright_account=c")).toBe("a");
    expect(accountSearch("?accountId=all", "shipwright_account=c")).toBeNull();
  });

  test("accountSearch reads accountId from a location search string", () => {
    expect(accountSearch("?accountId=acct_1")).toBe("acct_1");
    expect(accountSearch("?accountId=all")).toBeNull();
    expect(accountSearch("?x=1")).toBeNull();
    expect(accountSearch("")).toBeNull();
  });

  test("buildQuery appends accountId only for a single account", () => {
    expect(buildQuery("7d")).toBe("preset=7d");
    expect(buildQuery("7d", null)).toBe("preset=7d");
    expect(buildQuery("7d", "a b")).toBe("preset=7d&accountId=a%20b");
    expect(buildQuery({ from: "f", to: "t" }, "x")).toBe(
      "from=f&to=t&accountId=x",
    );
  });

  test("core fetches (summary, trends) carry accountId; all omits it", () => {
    const [summary, trends] = buildCoreUrls("/metrics", "30d", "acct_1");
    expect(summary).toBe("/metrics/summary?preset=30d&accountId=acct_1");
    expect(trends).toBe(
      "/metrics/trends?preset=30d&accountId=acct_1&groupBy=day",
    );
    for (const u of buildCoreUrls("/metrics", "30d", null)) {
      expect(u).not.toContain("accountId");
    }
  });

  test("bootAccount: a selector marker resolving to all sends an explicit accountId=all", () => {
    // No marker (pinned owner/member, public, failed account list): no param.
    expect(bootAccount(null)).toBeNull();
    expect(bootAccount(undefined)).toBeNull();
    // Marker present and resolving to all: explicit "all", so the API does
    // not fall back to the shipwright_account cookie.
    for (const v of ["all", "ALL", ""]) expect(bootAccount(v)).toBe("all");
    expect(bootAccount("acct_1")).toBe("acct_1");

    const all = bootAccount("all");
    expect(buildQuery("7d", all)).toBe("preset=7d&accountId=all");
    for (const u of buildCoreUrls("/metrics", "7d", all)) {
      expect(u).toContain("accountId=all");
    }
    for (const key of [
      "features",
      "tokens",
      "mergedPrs",
      "coverage",
      "readiness",
      "systemCrons",
      "costEfficiency",
    ]) {
      expect(buildSectionPath(key, "7d", all)).toContain("accountId=all");
    }
    expect(buildSectionPath("readiness", "7d", all)).toBe(
      "/readiness?accountId=all",
    );
    // the admin tasks link keeps omitting `account` for all
    expect(buildAdminTasksHref("", {}, all)).not.toContain("account=");
  });

  test("all seven staged sections, incl. range-less readiness, carry accountId", () => {
    const keys = [
      "features",
      "tokens",
      "mergedPrs",
      "coverage",
      "readiness",
      "systemCrons",
      "costEfficiency",
    ];
    for (const key of keys) {
      expect(buildSectionPath(key, "7d", "acct_1")).toContain(
        "accountId=acct_1",
      );
      expect(buildSectionPath(key, "7d", null)).not.toContain("accountId");
    }
    expect(buildSectionPath("readiness", "7d", "acct_1")).toBe(
      "/readiness?accountId=acct_1",
    );
    expect(buildSectionPath("readiness", "7d", null)).toBe("/readiness");
  });

  test("buildAdminTasksHref carries the account as the admin `account` param", () => {
    const url = new URL(
      buildAdminTasksHref("", { source: "system-cron" }, "acct_1"),
      "http://x",
    );
    expect(url.searchParams.get("account")).toBe("acct_1");
    expect(url.searchParams.get("source")).toBe("system-cron");
    expect(buildAdminTasksHref("", {}, null)).not.toContain("account");
  });
});
