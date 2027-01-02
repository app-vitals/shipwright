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
let buildOutcomeSegments;
let buildNoCoverageLine;
let buildSpeedRow;
let fmtAsOfMeta;
let resolveTheme;
let nextTheme;
let buildReadinessRows;
let buildReadinessTrendChips;
let deriveCronStatus;
let filterReadinessBlockers;
let buildLevelPopoverContent;
let readinessWindowDays;
let normalizeAccountId;
let buildQuery;
let buildExportHref;
let buildCoreUrls;
let buildSectionPath;
let buildQualityTrendSeries;
let buildReviewerRows;
let buildPerfectPrFigures;
let buildPerfectPrTrend;
let buildBlockedWorkModel;
let buildBlockedWorkPath;
let fmtDurationMs;
let fmtStageNumber;
let accountSearch;
let bootAccount;
let fmtPlanRate;
let buildAdherenceModel;
let buildPlanOutcomeRows;
let buildPlanRows;
let fmtEditedShare;
let METRIC_REGISTRY;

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
    buildOutcomeSegments,
    buildNoCoverageLine,
    buildSpeedRow,
    fmtAsOfMeta,
    resolveTheme,
    nextTheme,
    buildReadinessRows,
    buildReadinessTrendChips,
    deriveCronStatus,
    filterReadinessBlockers,
    buildLevelPopoverContent,
    readinessWindowDays,
    normalizeAccountId,
    buildQuery,
    buildExportHref,
    buildCoreUrls,
    buildSectionPath,
    buildQualityTrendSeries,
    buildReviewerRows,
    buildPerfectPrFigures,
    buildPerfectPrTrend,
    buildBlockedWorkModel,
    buildBlockedWorkPath,
    fmtDurationMs,
    fmtStageNumber,
    accountSearch,
    bootAccount,
    fmtPlanRate,
    buildAdherenceModel,
    buildPlanOutcomeRows,
    buildPlanRows,
    fmtEditedShare,
    METRIC_REGISTRY,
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
        url: "/features",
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

describe("readiness by repo rows and statuses (RDY-15.3)", () => {
  const ADMIN = { adminBase: "http://admin.test", isAdmin: true };
  const MEMBER = { adminBase: "http://admin.test", isAdmin: false };
  const cron = (over = {}) => ({
    cron: "docs-freshness",
    level: 2,
    levelChange: 0,
    cronOff: null,
    failingAtNextLevel: false,
    openTasks: 0,
    waitingTasks: 0,
    session: "docs-freshness-org-repo",
    ...over,
  });
  const repo = (over = {}) => ({
    repo: "org/repo",
    level: 2,
    stale: false,
    levelChange: 0,
    anyOwnerRunning: true,
    crons: [cron()],
    ...over,
  });

  test("passing links to the docs for the next level", () => {
    const s = deriveCronStatus(cron(), ADMIN);
    expect(s.status).toBe("passing");
    expect(s.label).toBe("Passing");
    expect(s.href).toBe(
      "https://shipwrightharness.com/docs/system-crons/#docs-freshness-level-3",
    );
  });

  test("passing at Level 5 links to the Level 5 docs", () => {
    const s = deriveCronStatus(cron({ level: 5 }), ADMIN);
    expect(s.href).toEndWith("#docs-freshness-level-5");
  });

  test("in progress links to the cron's session for the repo", () => {
    const s = deriveCronStatus(
      cron({ failingAtNextLevel: true, openTasks: 2 }),
      ADMIN,
    );
    expect(s.status).toBe("in-progress");
    expect(s.label).toBe("In progress");
    expect(s.href).toBe(
      "http://admin.test/admin/sessions/docs-freshness-org-repo",
    );
  });

  test("waiting on you wins over in progress and links to the session", () => {
    const s = deriveCronStatus(
      cron({ failingAtNextLevel: true, openTasks: 2, waitingTasks: 1 }),
      ADMIN,
    );
    expect(s.status).toBe("waiting");
    expect(s.label).toBe("Waiting on you");
    expect(s.href).toBe(
      "http://admin.test/admin/sessions/docs-freshness-org-repo",
    );
  });

  test("not started links to the docs for the failing level", () => {
    const s = deriveCronStatus(cron({ failingAtNextLevel: true }), ADMIN);
    expect(s.status).toBe("not-started");
    expect(s.label).toBe("Not started");
    expect(s.href).toEndWith("#docs-freshness-level-3");
  });

  test("cron off, disabled: admin gets an Enable link to the cron", () => {
    const s = deriveCronStatus(cron({ cronOff: "disabled" }), ADMIN);
    expect(s.status).toBe("cron-off");
    expect(s.label).toBe("Enable docs-freshness");
    expect(s.href).toBe(
      "http://admin.test/admin/settings/system-crons?cron=docs-freshness",
    );
  });

  test("cron off, out of scope: admin gets an Add this repo link", () => {
    const s = deriveCronStatus(cron({ cronOff: "out_of_scope" }), ADMIN);
    expect(s.label).toBe("Add this repo to docs-freshness");
    expect(s.href).toEndWith("?cron=docs-freshness");
  });

  test("cron off for a member is text only", () => {
    const s = deriveCronStatus(cron({ cronOff: "disabled" }), MEMBER);
    expect(s.label).toBe(
      "docs-freshness is not enabled for this repo; ask an admin",
    );
    expect(s.href).toBeNull();
  });

  test("cron off with no admin base is text only", () => {
    const s = deriveCronStatus(cron({ cronOff: "disabled" }), {
      adminBase: "",
      isAdmin: true,
    });
    expect(s.label).toBe("Enable docs-freshness");
    expect(s.href).toBeNull();
  });

  test("window days follow the page range, defaulting to 30", () => {
    expect(readinessWindowDays("today")).toBe(1);
    expect(readinessWindowDays("7d")).toBe(7);
    expect(readinessWindowDays("30d")).toBe(30);
    expect(readinessWindowDays("90d")).toBe(90);
    expect(readinessWindowDays({ from: "a", to: "b" })).toBe(30);
  });

  test("rows sort highest level first, ties by repo", () => {
    const rows = buildReadinessRows(
      [
        repo({ repo: "org/b", level: 2 }),
        repo({ repo: "org/c", level: 4 }),
        repo({ repo: "org/a", level: 2 }),
      ],
      ADMIN,
    );
    expect(rows.map((r) => r.repo)).toEqual(["org/c", "org/a", "org/b"]);
  });

  test("a repo with no owning cron enabled is not listed", () => {
    const rows = buildReadinessRows(
      [repo({ anyOwnerRunning: false }), repo({ repo: "org/ok" })],
      ADMIN,
    );
    expect(rows.map((r) => r.repo)).toEqual(["org/ok"]);
  });

  test("a repo awaiting a re-score carries its catalogue version and rescorePending", () => {
    const [row] = buildReadinessRows(
      [repo({ stale: true, rescorePending: true, catalogueVersion: 2 })],
      ADMIN,
    );
    expect(row.rescorePending).toBe(true);
    expect(row.catalogueVersion).toBe(2);
    const [ok] = buildReadinessRows([repo({ catalogueVersion: 3 })], ADMIN);
    expect(ok.rescorePending).toBe(false);
  });

  test("a mixed-version trend keeps older weeks visible, flagged as a catalogue change", () => {
    const chips = buildReadinessTrendChips([
      {
        weekStart: "2026-12-01T00:00:00.000Z",
        percentAtOrAboveFloor: 50,
        repoCount: 2,
        catalogueVersions: [2],
        catalogueChange: true,
      },
      {
        weekStart: "2026-12-08T00:00:00.000Z",
        percentAtOrAboveFloor: null,
        repoCount: 0,
        catalogueVersions: [],
        catalogueChange: false,
      },
      {
        weekStart: "2026-12-15T00:00:00.000Z",
        percentAtOrAboveFloor: 100,
        repoCount: 1,
        catalogueVersions: [3],
        catalogueChange: false,
      },
    ]);
    expect(chips.map((c) => [c.week, c.catalogueChange, c.versions])).toEqual([
      ["2026-12-01", true, [2]],
      ["2026-12-15", false, [3]],
    ]);
  });

  test("a Level 0 repo in scope is listed with an empty bar", () => {
    const [row] = buildReadinessRows([repo({ level: 0 })], ADMIN);
    expect(row.level).toBe(0);
    expect(row.barPct).toBe(0);
  });

  test("bar fills on a fixed 0 to 5 scale", () => {
    const rows = buildReadinessRows(
      [repo({ level: 5 }), repo({ repo: "org/x", level: 2 })],
      ADMIN,
    );
    expect(rows.map((r) => r.barPct)).toEqual([100, 40]);
  });

  test("arrow reflects the level change; none when unknown", () => {
    const arrows = [3, -1, 0, null].map(
      (levelChange) =>
        buildReadinessRows([repo({ levelChange })], ADMIN)[0].arrow,
    );
    expect(arrows).toEqual([
      { dir: "up", text: "+3" },
      { dir: "down", text: "-1" },
      { dir: "flat", text: "0" },
      null,
    ]);
  });

  test("a stale repo is listed with the stale marker and no cron rows", () => {
    const [row] = buildReadinessRows(
      [repo({ stale: true, anyOwnerRunning: false, crons: [] })],
      ADMIN,
    );
    expect(row.stale).toBe(true);
    expect(row.crons).toEqual([]);
  });

  test("each repo row carries one status row per cron", () => {
    const [row] = buildReadinessRows(
      [
        repo({
          crons: [cron(), cron({ cron: "environments", cronOff: "disabled" })],
        }),
      ],
      ADMIN,
    );
    expect(row.crons.map((c) => [c.cron, c.status.status])).toEqual([
      ["docs-freshness", "passing"],
      ["environments", "cron-off"],
    ]);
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
    expect(loader.isRequested("coverage")).toBe(false);
  });

  test("reloadLoaded refetches only sections that were requested", async () => {
    const { loader, fetches } = setup();
    const p = loader.ensureLoaded("features", "7d");
    fetches[0].d.resolve({});
    await p;
    loader.ensureLoaded("coverage", "7d");
    fetches[1].d.resolve({});
    fetches.length = 0;
    loader.reloadLoaded("30d");
    expect(fetches.map((f) => [f.key, f.range])).toEqual([
      ["features", "30d"],
      ["coverage", "30d"],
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
    const b = loader.ensureLoaded("coverage", "7d");
    fetches[0].d.reject(new Error("boom"));
    fetches[1].d.resolve({ ok: true });
    expect((await a).status).toBe("error");
    expect((await b).status).toBe("rendered");
    expect(errors).toEqual([["features", "boom"]]);
    expect(rendered).toEqual([["coverage", { ok: true }]]);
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
    const b = loader.ensureLoaded("coverage", "7d");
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
    const b = loader.ensureLoaded("coverage", "7d");
    fetches[1].d.reject(new Error("x"));
    await b;
    expect(states).toEqual([
      ["features", "loading"],
      ["features", "loaded"],
      ["coverage", "loading"],
      ["coverage", "error"],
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

  test("buildExportHref carries the group, range and account", () => {
    expect(buildExportHref("/metrics", "coverage", "30d", null)).toBe(
      "/metrics/export/coverage?preset=30d",
    );
    expect(buildExportHref("/metrics", "merged-prs", "7d", "acct_1")).toBe(
      "/metrics/export/merged-prs?preset=7d&accountId=acct_1",
    );
    expect(buildExportHref("/m/metrics", "headline", "today", "all")).toBe(
      "/m/metrics/export/headline?preset=today&accountId=all",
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

  test("core fetches are Operations-only: the Quality tab requests no summary or trends", () => {
    expect(buildCoreUrls("/metrics", "30d", null, "quality")).toEqual([]);
    expect(buildCoreUrls("/metrics", "30d", null, "operations")).toHaveLength(
      2,
    );
    expect(buildCoreUrls("/metrics", "30d", null)).toHaveLength(2);
  });

  test("Quality tab lazy sections read the existing summary and trends routes", () => {
    expect(buildSectionPath("qualitySummary", "30d", "acct_1")).toBe(
      "/summary?preset=30d&accountId=acct_1",
    );
    expect(buildSectionPath("qualityTrends", "30d", null)).toBe(
      "/trends?preset=30d&groupBy=day",
    );
  });

  test("buildQualityTrendSeries carries only quality series, never throughput", () => {
    const rows = [
      {
        period: "2026-01-01",
        tasksCompleted: 5,
        ciGates: 4,
        ciFirstPassCount: 3,
        cleanFirstReviewClean: 2,
        simplifyFixes: 7,
      },
    ];
    const series = buildQualityTrendSeries(rows);
    expect(series.map((s) => s.label)).toEqual([
      "CI first pass",
      "Clean first review",
      "Simplify fixes",
    ]);
    expect(series.map((s) => s.values)).toEqual([[3], [2], [7]]);
    expect(buildQualityTrendSeries([])).toEqual([]);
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
      "mergedPrs",
      "coverage",
      "readiness",
      "systemCrons",
    ]) {
      expect(buildSectionPath(key, "7d", all)).toContain("accountId=all");
    }
    expect(buildSectionPath("readiness", "7d", all)).toBe(
      "/readiness?changeWindowDays=7&accountId=all",
    );
    // the admin tasks link keeps omitting `account` for all
    expect(buildAdminTasksHref("", {}, all)).not.toContain("account=");
  });

  test("all five staged sections carry accountId", () => {
    const keys = [
      "features",
      "mergedPrs",
      "coverage",
      "readiness",
      "systemCrons",
    ];
    for (const key of keys) {
      expect(buildSectionPath(key, "7d", "acct_1")).toContain(
        "accountId=acct_1",
      );
      expect(buildSectionPath(key, "7d", null)).not.toContain("accountId");
    }
    expect(buildSectionPath("readiness", "7d", "acct_1")).toBe(
      "/readiness?changeWindowDays=7&accountId=acct_1",
    );
    expect(buildSectionPath("readiness", "90d", null)).toBe(
      "/readiness?changeWindowDays=90",
    );
    expect(buildSectionPath("readiness", "today", null)).toBe(
      "/readiness?changeWindowDays=1",
    );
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

describe("filterReadinessBlockers (RDY-15.4)", () => {
  const checks = [
    { id: "a", level: 3, title: "A", reason: null },
    { id: "b", level: 4, title: "B", reason: "why" },
    { id: "c", level: 3, title: "C", reason: "x" },
  ];

  test("lists only the checks at the repo's next level by default", () => {
    expect(filterReadinessBlockers(checks, 2).map((c) => c.id)).toEqual([
      "a",
      "c",
    ]);
  });

  test("show all returns every failing check", () => {
    expect(filterReadinessBlockers(checks, 2, true)).toHaveLength(3);
  });

  test("empty input yields an empty list", () => {
    expect(filterReadinessBlockers([], 2)).toEqual([]);
    expect(filterReadinessBlockers(undefined, 2, true)).toEqual([]);
  });

  test("a repo with failures only above the next level has no blockers", () => {
    expect(filterReadinessBlockers(checks, 0)).toEqual([]);
  });
});

describe("buildLevelPopoverContent (RDY-15.4)", () => {
  const catalogue = {
    owners: [
      {
        id: "docs-freshness",
        levels: [
          {
            level: 1,
            description: "One.",
            docsAnchor: "docs-freshness-level-1",
            notYet: false,
          },
          {
            level: 2,
            description: "Two.",
            docsAnchor: "odd-anchor",
            notYet: true,
          },
        ],
      },
    ],
  };

  test("returns the description and a docs link on the catalogue anchor", () => {
    const c = buildLevelPopoverContent(catalogue, "docs-freshness", 1);
    expect(c.description).toBe("One.");
    expect(c.href).toBe(
      "https://shipwrightharness.com/docs/system-crons/#docs-freshness-level-1",
    );
  });

  test("falls back to the cron-level anchor when the catalogue anchor differs", () => {
    const c = buildLevelPopoverContent(catalogue, "docs-freshness", 2);
    expect(c.href).toMatch(/#docs-freshness-level-2$/);
  });

  test("level 0 describes level 1", () => {
    expect(buildLevelPopoverContent(catalogue, "docs-freshness", 0).level).toBe(
      1,
    );
  });

  test("returns null without a catalogue or a matching cron or level", () => {
    expect(buildLevelPopoverContent(null, "docs-freshness", 1)).toBeNull();
    expect(buildLevelPopoverContent(catalogue, "nope", 1)).toBeNull();
    expect(buildLevelPopoverContent(catalogue, "docs-freshness", 4)).toBeNull();
  });
});

describe("metric registry covers every rendered metric key", () => {
  test("every data-metric in the rendered page has a registry entry", async () => {
    const { renderDashboardPage } = await import("./dashboard-page.ts");
    const html = renderDashboardPage({
      userName: "T",
      isOwner: true,
      audience: "member",
      basePath: "",
    });
    const keys = [...html.matchAll(/data-metric="([^"]+)"/g)].map((m) => m[1]);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(Object.keys(METRIC_REGISTRY)).toContain(key);
    }
  });
});

const fc = (count, bucket) => ({
  count,
  filter: { originKind: "cron", originRef: "c1", bucket },
});

describe("buildOutcomeSegments", () => {
  const buckets = {
    shipped: fc(6, "shipped"),
    inFlight: fc(1, "inFlight"),
    stuck: fc(1, "stuck"),
    failed: fc(0, "failed"),
    noOp: fc(2, "noOp"),
    pending: fc(0, "pending"),
  };

  test("returns one segment per outcome with label, value and share of the total", () => {
    const segs = buildOutcomeSegments(buckets);
    expect(segs.map((s) => s.key)).toEqual([
      "shipped",
      "inFlight",
      "stuck",
      "failed",
      "noOp",
      "pending",
    ]);
    expect(segs.map((s) => s.label)).toEqual([
      "Shipped",
      "In flight",
      "Stuck",
      "Failed",
      "No-op",
      "Pending",
    ]);
    expect(segs.map((s) => s.count)).toEqual([6, 1, 1, 0, 2, 0]);
    expect(segs[0].pct).toBe(60);
    expect(segs[3].pct).toBe(0);
    expect(segs.reduce((a, s) => a + s.pct, 0)).toBeCloseTo(100);
  });

  test("an all-zero cron yields zero shares, not NaN", () => {
    const zero = Object.fromEntries(
      Object.keys(buckets).map((k) => [k, fc(0, k)]),
    );
    expect(buildOutcomeSegments(zero).every((s) => s.pct === 0)).toBe(true);
  });

  test("tolerates missing buckets", () => {
    const segs = buildOutcomeSegments({ shipped: fc(2, "shipped") });
    expect(segs.find((s) => s.key === "shipped").count).toBe(2);
    expect(segs.find((s) => s.key === "stuck").count).toBe(0);
  });
});

describe("buildNoCoverageLine", () => {
  test("names the repos with merged PRs and no coverage", () => {
    expect(buildNoCoverageLine(["org/a", "org/b"])).toBe(
      "No coverage reported for repos with merged PRs in range: org/a, org/b",
    );
  });
  test("is empty when every repo has coverage or the read is unavailable", () => {
    expect(buildNoCoverageLine([])).toBe("");
    expect(buildNoCoverageLine(null)).toBe("");
    expect(buildNoCoverageLine(undefined)).toBe("");
  });
});

describe("buildSpeedRow", () => {
  test("formats cycle time, merge-to-deployed with its task count, and waiting", () => {
    expect(
      buildSpeedRow({
        avgCycleTimeHours: 5.25,
        avgMergeToDeployedHours: 2,
        mergeToDeployedTasks: 7,
        waitingOnPersonCount: 3,
      }),
    ).toEqual({
      cycleTime: "5.3h",
      mergeToDeployed: "2.0h",
      mergeToDeployedMeta: "based on 7 tasks",
      waiting: "3",
    });
  });

  test("merge-to-deployed shows no value (not zero) when no task qualifies", () => {
    const r = buildSpeedRow({
      avgCycleTimeHours: null,
      avgMergeToDeployedHours: null,
      mergeToDeployedTasks: 0,
      waitingOnPersonCount: 0,
    });
    expect(r.cycleTime).toBe("--");
    expect(r.mergeToDeployed).toBe("--");
    expect(r.mergeToDeployedMeta).toBe("no tasks with both timestamps");
    expect(r.waiting).toBe("0");
  });

  test("singular task count and null waiting count", () => {
    const r = buildSpeedRow({
      avgMergeToDeployedHours: 1.5,
      mergeToDeployedTasks: 1,
      waitingOnPersonCount: null,
    });
    expect(r.mergeToDeployedMeta).toBe("based on 1 task");
    expect(r.waiting).toBe("--");
  });
});

describe("fmtStageNumber", () => {
  const num = (over) => ({
    value: 1,
    unit: "count",
    numerator: null,
    denominator: null,
    ...over,
  });

  test("a ratio shows numerator/denominator and percentage", () => {
    expect(
      fmtStageNumber(
        num({ value: 0.5, unit: "share", numerator: 5, denominator: 10 }),
      ),
    ).toBe("5/10 (50%)");
  });

  test("count, average and hours units", () => {
    expect(fmtStageNumber(num({ value: 12 }))).toBe("12");
    expect(fmtStageNumber(num({ value: 1.25, unit: "average" }))).toBe("1.3");
    expect(fmtStageNumber(num({ value: 2.5, unit: "hours" }))).toBe("2.5h");
  });

  test("a zero value is a number, not not available", () => {
    expect(fmtStageNumber(num({ value: 0 }))).toBe("0");
  });

  test("null value or missing number reads not available", () => {
    expect(fmtStageNumber(num({ value: null, unit: "share" }))).toBe(
      "not available",
    );
    expect(fmtStageNumber(undefined)).toBe("not available");
    expect(fmtStageNumber(null)).toBe("not available");
  });

  test("the stages section path carries the range and account", () => {
    expect(buildSectionPath("stages", "7d", "acct_1")).toBe(
      "/quality/stages?preset=7d&accountId=acct_1",
    );
  });
});

describe("buildReviewerRows", () => {
  const row = (over = {}) => ({
    reviewerType: "security",
    passes: 4,
    returned: 10,
    survived: 7,
    posted: 6,
    caughtAlone: 3,
    alsoRaised: 2,
    findingsPerPass: 2.5,
    shareUpheld: { survived: 7, returned: 10, ratio: 0.7 },
    ranWhenConfigured: { available: false, value: null },
    ...over,
  });

  test("one row per reviewer type with share upheld as numerator/denominator", () => {
    const rows = buildReviewerRows([row(), row({ reviewerType: "tests" })]);
    expect(rows).toEqual([
      ["security", "2.5", "7/10", "3", "2", "not available"],
      ["tests", "2.5", "7/10", "3", "2", "not available"],
    ]);
  });

  test("null ratio and null findings per pass show not available", () => {
    const [cells] = buildReviewerRows([
      row({
        returned: 0,
        survived: 0,
        findingsPerPass: null,
        shareUpheld: { survived: 0, returned: 0, ratio: null },
      }),
    ]);
    expect(cells[1]).toBe("not available");
    expect(cells[2]).toBe("not available");
  });

  test("empty or missing input yields no rows", () => {
    expect(buildReviewerRows([])).toEqual([]);
    expect(buildReviewerRows(undefined)).toEqual([]);
  });

  test("the reviewers section path carries the range and account", () => {
    expect(buildSectionPath("reviewers", "7d", "acct_1")).toBe(
      "/quality/reviewers?preset=7d&accountId=acct_1",
    );
  });
});

describe("perfect-PR figures", () => {
  const part = (pass, miss, unknown) => ({
    pass,
    miss,
    unknown,
    rate: pass + miss ? pass / (pass + miss) : null,
  });
  const data = (over = {}) => ({
    headline: { perfect: 6, missed: 4, final: 10, rate: 0.6 },
    parts: {
      commits: part(9, 1, 2),
      ci: part(8, 2, 0),
      review: part(7, 3, 1),
    },
    blank: 3,
    closedWithoutMerge: 2,
    strict: { perfect: 4, known: 5, rate: 0.8 },
    ...over,
  });

  test("headline and each part show numerator and denominator", () => {
    const f = buildPerfectPrFigures(data());
    expect(f.headline).toBe("6/10 (60%)");
    expect(f.parts).toEqual([
      { key: "commits", label: "Commits", rate: "9/10 (90%)", unknown: "2" },
      { key: "ci", label: "CI", rate: "8/10 (80%)", unknown: "0" },
      { key: "review", label: "Review", rate: "7/10 (70%)", unknown: "1" },
    ]);
  });

  test("blank and closed counts are separate from the headline", () => {
    const f = buildPerfectPrFigures(data());
    expect(f.blank).toBe("3");
    expect(f.closedWithoutMerge).toBe("2");
  });

  test("strict is known-perfect out of known with a not-yet-known note", () => {
    const f = buildPerfectPrFigures(data());
    expect(f.strict).toBe("4/5 (80%)");
    expect(f.strictNote).toContain("Not yet known");
  });

  test("no verdicts reads 0/0 rather than a percentage", () => {
    const f = buildPerfectPrFigures(
      data({
        headline: { perfect: 0, missed: 0, final: 0, rate: null },
        strict: { perfect: 0, known: 0, rate: null },
      }),
    );
    expect(f.headline).toBe("0/0");
    expect(f.strict).toBe("0/0");
  });

  test("the section path carries the range and account", () => {
    expect(buildSectionPath("perfectPr", "7d", "acct_1")).toBe(
      "/quality/perfect-pr?preset=7d&accountId=acct_1",
    );
  });
});

describe("perfect-PR weekly trend", () => {
  const week = (w, perfect, missed) => ({
    week: w,
    perfect,
    missed,
    final: perfect + missed,
    blank: 0,
    closedWithoutMerge: 0,
  });
  const trend = (releases = []) => ({
    weeks: [
      week("2026-11-02", 2, 3),
      week("2026-11-09", 4, 1),
      week("2026-11-16", 5, 0),
    ],
    releases,
  });

  test("two series differ by dash and marker shape, not only colour", () => {
    const t = buildPerfectPrTrend(trend());
    expect(t.empty).toBe(false);
    const [perfect, missed] = t.series;
    expect(perfect.label).toBe("Perfect");
    expect(missed.label).toBe("Missed");
    expect(perfect.dashed).toBe(false);
    expect(missed.dashed).toBe(true);
    expect(perfect.marker).not.toBe(missed.marker);
    expect(perfect.points).toHaveLength(3);
    // higher count plots higher (smaller y)
    expect(perfect.points[2].y).toBeLessThan(perfect.points[0].y);
  });

  test("series use palette classes only", () => {
    const t = buildPerfectPrTrend(trend());
    for (const s of t.series) expect(s.cls).toMatch(/^pp-series-/);
  });

  test("a data table row exists for every week", () => {
    const t = buildPerfectPrTrend(trend());
    expect(t.rows).toEqual([
      ["2026-11-02", "2", "3", "5", "0", "0"],
      ["2026-11-09", "4", "1", "5", "0", "0"],
      ["2026-11-16", "5", "0", "5", "0", "0"],
    ]);
    expect(t.ariaLabel).toContain("3 weeks");
  });

  test("no releases means no markers and no error", () => {
    expect(buildPerfectPrTrend(trend([])).releases).toEqual([]);
    expect(buildPerfectPrTrend({ weeks: trend().weeks }).releases).toEqual([]);
  });

  test("a release inside the range gets a marker; one before it is dropped", () => {
    const t = buildPerfectPrTrend(
      trend([
        { version: "v1.2.0", firstSeenAt: "2026-11-10T12:00:00.000Z" },
        { version: "v0.9.0", firstSeenAt: "2026-10-01T00:00:00.000Z" },
      ]),
    );
    expect(t.releases.map((r) => r.version)).toEqual(["v1.2.0"]);
    const x = t.releases[0].x;
    expect(x).toBeGreaterThan(t.series[0].points[1].x);
    expect(x).toBeLessThan(t.series[0].points[2].x);
  });

  test("no weeks is empty, with no series", () => {
    expect(buildPerfectPrTrend({ weeks: [], releases: [] }).empty).toBe(true);
    expect(buildPerfectPrTrend(undefined).empty).toBe(true);
  });

  test("a single week plots without dividing by zero", () => {
    const t = buildPerfectPrTrend({
      weeks: [week("2026-11-02", 1, 1)],
      releases: [],
    });
    for (const p of t.series[0].points) expect(Number.isFinite(p.x)).toBe(true);
  });
});

describe("back to the plan row models", () => {
  const rate = (pass, known) => ({ pass, known });

  test("every rate shows numerator and denominator, even with none known", () => {
    expect(fmtPlanRate(rate(8, 10))).toBe("8/10 (80%)");
    expect(fmtPlanRate(rate(0, 0))).toBe("0/0");
    expect(fmtPlanRate(undefined)).toBe("0/0");
  });

  test("outcome rows label the no-value group and carry all four rates", () => {
    const rows = buildPlanOutcomeRows(
      [
        {
          key: "high",
          tasks: 12,
          commits: rate(9, 10),
          ci: rate(5, 10),
          review: rate(1, 3),
          overall: rate(4, 10),
        },
        {
          key: null,
          tasks: 2,
          commits: rate(0, 0),
          ci: rate(0, 0),
          review: rate(0, 0),
          overall: rate(0, 0),
        },
      ],
      "None set",
    );
    expect(rows[0]).toEqual({
      label: "high",
      cells: ["12", "9/10 (90%)", "5/10 (50%)", "1/3 (33%)", "4/10 (40%)"],
    });
    expect(rows[1].label).toBe("None set");
    expect(rows[1].cells.slice(1)).toEqual(["0/0", "0/0", "0/0", "0/0"]);
  });

  test("starting-point rows keep the derived key as the label", () => {
    const zero = { commits: rate(0, 0), ci: rate(0, 0), review: rate(0, 0) };
    const rows = buildPlanOutcomeRows(
      [
        { key: "prd", tasks: 3, ...zero, overall: rate(2, 3) },
        { key: "plan-session", tasks: 1, ...zero, overall: rate(0, 0) },
      ],
      "Unknown",
    );
    expect(rows.map((r) => r.label)).toEqual(["prd", "plan-session"]);
    expect(rows[0].cells[4]).toBe("2/3 (67%)");
  });

  test("plan rows flag unstamped plans and show share perfect as n/d", () => {
    const rows = buildPlanRows([
      {
        planDocumentId: "doc-1",
        session: "SESSION-A",
        pluginVersion: "1.2.3",
        model: "opus",
        ranBy: "dan",
        stamped: true,
        tasks: 14,
        perfect: rate(3, 12),
        editedAfterPlanning: { edited: 5, tasks: 14 },
      },
      {
        planDocumentId: "doc-2",
        session: null,
        pluginVersion: null,
        model: null,
        ranBy: null,
        stamped: false,
        tasks: 10,
        perfect: rate(2, 8),
        editedAfterPlanning: null,
      },
    ]);
    expect(rows[0]).toEqual({
      unstamped: false,
      label: "SESSION-A",
      cells: ["1.2.3", "opus", "dan", "14", "3/12 (25%)", "5/14"],
    });
    expect(rows[1].unstamped).toBe(true);
    expect(rows[1].label).toBe("doc-2");
    expect(rows[1].cells).toEqual([
      "--",
      "--",
      "--",
      "10",
      "2/8 (25%)",
      "not available",
    ]);
  });

  test("the edited-after-planning share is numerator over the plan's tasks, or not available", () => {
    expect(fmtEditedShare({ edited: 3, tasks: 12 })).toBe("3/12");
    expect(fmtEditedShare({ edited: 0, tasks: 10 })).toBe("0/10");
    expect(fmtEditedShare(null)).toBe("not available");
    expect(fmtEditedShare(undefined)).toBe("not available");
  });
});

describe("buildAdherenceModel", () => {
  const step = (over = {}) => ({
    stepNumber: "1",
    title: "Claim the task",
    proofKind: "apiCall",
    followed: 8,
    skipped: 1,
    unmeasured: 1,
    ...over,
  });

  test("always yields dev-task, review and patch in that order", () => {
    const m = buildAdherenceModel({
      commands: [{ command: "patch", runs: 2, adherentRuns: 1, steps: [] }],
    });
    expect(m.map((c) => c.command)).toEqual(["dev-task", "review", "patch"]);
  });

  test("rate is adherentRuns/runs with numerator and denominator", () => {
    const [dev] = buildAdherenceModel({
      commands: [
        { command: "dev-task", runs: 10, adherentRuns: 7, steps: [step()] },
      ],
    });
    expect(dev.rate).toBe("7/10 (70%)");
    expect(dev.rows).toEqual([
      ["1", "Claim the task", "apiCall", "8", "1", "1"],
    ]);
  });

  test("skipped shows its with-reason / no-reason split when sent", () => {
    const [dev] = buildAdherenceModel({
      commands: [
        {
          command: "dev-task",
          runs: 10,
          adherentRuns: 7,
          steps: [
            step({ skipped: 3, skippedWithReason: 2, skippedNoReason: 1 }),
            step({ skipped: 0, skippedWithReason: 0, skippedNoReason: 0 }),
          ],
        },
      ],
    });
    expect(dev.rows[0][4]).toBe("3 (2 with reason, 1 no reason)");
    expect(dev.rows[1][4]).toBe("0");
  });

  test("the no-reason count shows its gave-none / nothing-recorded split when sent", () => {
    const [dev] = buildAdherenceModel({
      commands: [
        {
          command: "dev-task",
          runs: 10,
          adherentRuns: 7,
          steps: [
            step({
              skipped: 5,
              skippedWithReason: 2,
              skippedNoReason: 3,
              skippedNoReasonGiven: 2,
              skippedNotRecorded: 1,
            }),
            step({
              skipped: 2,
              skippedWithReason: 2,
              skippedNoReason: 0,
              skippedNoReasonGiven: 0,
              skippedNotRecorded: 0,
            }),
          ],
        },
      ],
    });
    expect(dev.rows[0][4]).toBe(
      "5 (2 with reason, 3 no reason: 2 gave none, 1 nothing recorded)",
    );
    expect(dev.rows[1][4]).toBe("2 (2 with reason, 0 no reason)");
  });

  test("a command with no runs shows not available and no rows", () => {
    const [dev, review] = buildAdherenceModel({
      commands: [{ command: "dev-task", runs: 0, adherentRuns: 0, steps: [] }],
    });
    expect(dev.rate).toBe("not available");
    expect(dev.rows).toEqual([]);
    expect(review.rate).toBe("not available");
  });

  test("a truncated command is flagged", () => {
    const [dev] = buildAdherenceModel({
      commands: [
        {
          command: "dev-task",
          runs: 3,
          adherentRuns: 3,
          steps: [],
          truncated: true,
        },
      ],
    });
    expect(dev.truncated).toBe(true);
  });

  test("missing data yields three empty commands", () => {
    expect(buildAdherenceModel(null)).toHaveLength(3);
  });
});

describe("blocked-work chart model", () => {
  const HOUR = 3_600_000;
  const group = (episodes, open, total) => ({
    episodes,
    open,
    totalDurationMs: total * HOUR,
    medianDurationMs: 2 * HOUR,
    p90DurationMs: 72 * HOUR,
  });
  const data = () => ({
    headline: {
      blocks: 10,
      openNow: 3,
      named: { count: 8, total: 10, ratio: 0.8 },
    },
    categories: [
      { category: "unnamed", ...group(2, 1, 30), codes: [] },
      {
        category: "ci",
        ...group(5, 2, 10),
        codes: [{ code: "main_red", resolver: "either", ...group(5, 2, 10) }],
      },
      { category: "review", ...group(3, 0, 60), codes: [] },
    ],
    trend: [
      { weekStart: "2026-11-02", blocks: 4, unnamed: 1, categories: [] },
      { weekStart: "2026-11-09", blocks: 6, unnamed: 1, categories: [] },
    ],
    unnamedTexts: [{ text: "no progress at <n>", count: 2 }],
    waitingOnDependency: 4,
  });

  test("headline figures show numerator and denominator", () => {
    const m = buildBlockedWorkModel(data(), "blocks");
    expect(m.empty).toBe(false);
    expect(m.headline).toEqual({
      blocks: "10",
      openNow: "3",
      named: "8/10 (80%) named",
    });
  });

  test("chart 1 draws blocks per week with unnamed as a second, dashed series", () => {
    const { trend } = buildBlockedWorkModel(data(), "blocks");
    const [all, unnamed] = trend.series;
    expect(all.label).toBe("All blocks");
    expect(unnamed.label).toBe("Unnamed");
    expect(all.dashed).toBe(false);
    expect(unnamed.dashed).toBe(true);
    expect(all.marker).not.toBe(unnamed.marker);
    expect(all.points.map((p) => p.value)).toEqual([4, 6]);
    expect(unnamed.points.map((p) => p.value)).toEqual([1, 1]);
    expect(trend.rows).toEqual([
      ["2026-11-02", "4", "1/4 (25%)"],
      ["2026-11-09", "6", "1/6 (17%)"],
    ]);
  });

  test("chart 2 has one bar per category, descending, with count and share", () => {
    const { bars } = buildBlockedWorkModel(data(), "blocks");
    expect(bars.items.map((b) => b.category)).toEqual([
      "ci",
      "review",
      "unnamed",
    ]);
    expect(bars.items.map((b) => b.label)).toEqual([
      "5/10 (50%)",
      "3/10 (30%)",
      "2/10 (20%)",
    ]);
    expect(bars.items[0].w).toBeGreaterThan(bars.items[1].w);
    expect(bars.items[1].w).toBeGreaterThan(bars.items[2].w);
    expect(bars.items[1].y).toBeGreaterThan(bars.items[0].y);
    expect(bars.rows).toEqual([
      ["ci", "5/10 (50%)", "10.0h/4.2d (10%)"],
      ["review", "3/10 (30%)", "2.5d/4.2d (60%)"],
      ["unnamed", "2/10 (20%)", "30.0h/4.2d (30%)"],
    ]);
  });

  test("the time measure reorders the bars by total duration", () => {
    const { bars } = buildBlockedWorkModel(data(), "time");
    expect(bars.items.map((b) => b.category)).toEqual([
      "review",
      "unnamed",
      "ci",
    ]);
    expect(bars.items[0].label).toBe("2.5d/4.2d (60%)");
    expect(bars.items[0].w).toBeGreaterThan(bars.items[1].w);
    expect(bars.rows.map((r) => r[0])).toEqual(["review", "unnamed", "ci"]);
  });

  test("the category table lists figures and expands to codes with their resolver", () => {
    const { categories } = buildBlockedWorkModel(data(), "blocks");
    expect(categories.map((c) => c.category)).toEqual([
      "ci",
      "review",
      "unnamed",
    ]);
    expect(categories[0].cells).toEqual([
      "5",
      "2",
      "2.0h",
      "3.0d",
      "10.0h",
      "",
    ]);
    expect(categories[0].codes).toEqual([
      {
        code: "main_red",
        cells: ["5", "2", "2.0h", "3.0d", "10.0h", "either"],
      },
    ]);
  });

  test("unnamed texts and the waiting line", () => {
    const m = buildBlockedWorkModel(data(), "blocks");
    expect(m.unnamed).toEqual([["no progress at <n>", "2"]]);
    expect(m.waiting).toBe("4 tasks are waiting on an earlier task.");
    expect(
      buildBlockedWorkModel({ ...data(), waitingOnDependency: 1 }).waiting,
    ).toBe("1 task is waiting on an earlier task.");
    // Only tasks wait, so a PR-records-only view has no waiting line.
    expect(
      buildBlockedWorkModel(data(), "blocks", "pull_request").waiting,
    ).toBe("");
  });

  const share = (count, total) => ({
    count,
    total,
    ratio: total > 0 ? count / total : null,
  });
  const sources = (over = {}) => ({
    sent: share(5, 8),
    parsed: share(1, 8),
    missing: share(2, 8),
    notRecorded: 2,
    missingByMethod: [{ method: "update", ...share(2, 2) }],
    ...over,
  });

  test("reason sources show each share with numerator and denominator", () => {
    const m = buildBlockedWorkModel({ ...data(), reasonSources: sources() });
    expect(m.sources.rows).toEqual([
      ["Sent by the writer", "5/8 (63%)"],
      ["Parsed from the text", "1/8 (13%)"],
      ["Missing", "2/8 (25%)"],
    ]);
    expect(m.sources.note).toBe(
      "2 blocks have no recorded source and are left out of these shares.",
    );
    expect(m.sources.methods).toEqual([["update", "2/2 (100%)"]]);
  });

  test("a zero denominator shows no percentage", () => {
    const m = buildBlockedWorkModel({
      ...data(),
      reasonSources: sources({
        sent: share(0, 0),
        parsed: share(0, 0),
        missing: share(0, 0),
        notRecorded: 1,
        missingByMethod: [],
      }),
    });
    expect(m.sources.rows.map((r) => r[1])).toEqual(["0/0", "0/0", "0/0"]);
    expect(m.sources.note).toBe(
      "1 block has no recorded source and is left out of these shares.",
    );
    expect(m.sources.methods).toEqual([]);
  });

  test("no reason sources in the response shows not available, not zeros", () => {
    for (const reasonSources of [null, undefined]) {
      const m = buildBlockedWorkModel({ ...data(), reasonSources });
      expect(m.sources.rows).toEqual([]);
      expect(m.sources.methods).toEqual([]);
      expect(m.sources.note).toBe(
        "Not available: the task store does not report how reasons arrived.",
      );
    }
  });

  test("an empty range is empty and shows 0/0", () => {
    const m = buildBlockedWorkModel({
      headline: {
        blocks: 0,
        openNow: 0,
        named: { count: 0, total: 0, ratio: null },
      },
      categories: [],
      trend: [],
      unnamedTexts: [],
      waitingOnDependency: 0,
    });
    expect(m.empty).toBe(true);
    expect(m.headline.named).toBe("0/0 named");
    expect(m.bars.items).toEqual([]);
  });

  test("durations read in minutes, hours or days", () => {
    expect(fmtDurationMs(0)).toBe("0m");
    expect(fmtDurationMs(45 * 60_000)).toBe("45m");
    expect(fmtDurationMs(HOUR)).toBe("1.0h");
    expect(fmtDurationMs(48 * HOUR)).toBe("2.0d");
  });

  test("the section reads both kinds by default and filters by query parameter", () => {
    expect(buildSectionPath("blockedWork", "7d", "acct_1")).toBe(
      "/quality/blocks?preset=7d&accountId=acct_1",
    );
    expect(buildBlockedWorkPath("preset=7d", "")).toBe(
      "/quality/blocks?preset=7d",
    );
    expect(buildBlockedWorkPath("preset=7d", "task")).toBe(
      "/quality/blocks?preset=7d&subjectKind=task",
    );
  });
});
