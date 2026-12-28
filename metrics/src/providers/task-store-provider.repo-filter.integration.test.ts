/**
 * metrics/src/providers/task-store-provider.repo-filter.integration.test.ts
 * Integration: the repeatable repo filter through the real HttpTaskStoreClient
 * (an injected FetchLike double that honours the store's repeatable `repo`
 * query param on /prs). Task and PR scopes are sent as repeated params;
 * per-repo figures add up to the unfiltered total.
 */

import { describe, expect, test } from "bun:test";
import {
  type FetchLike,
  HttpTaskStoreClient,
} from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import { OWN_SCOPE, scopeOf } from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";
import { RecordedAdminMetricsClient } from "./task-store-recorded.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };

const base = {
  accountId: "a1",
  origin: "shipwright",
  state: "merged",
  createdAt: "2026-05-01T00:00:00.000Z",
  verdictCommits: "pass",
  verdictCi: "pass",
  verdictReview: "pass",
};
let n = 0;
const pr = (repo: string, verdictOutcome: string, mergedAt: string) => ({
  ...base,
  id: `p${++n}`,
  prNumber: n,
  repo,
  mergedAt,
  verdictOutcome,
});
const PRS = [
  pr("org/alpha", "perfect", "2026-06-09T08:00:00.000Z"),
  pr("org/alpha", "perfect", "2026-06-03T08:00:00.000Z"),
  pr("org/alpha", "missed", "2026-06-02T08:00:00.000Z"),
  pr("org/beta", "perfect", "2026-06-04T08:00:00.000Z"),
  pr("org/beta", "missed", "2026-06-05T08:00:00.000Z"),
  pr("org/gamma", "perfect", "2026-06-06T08:00:00.000Z"),
];

const REPOS = ["org/alpha", "org/beta", "org/gamma"];
const snapshot = (repo: string) => ({
  repo,
  commitSha: `sha-${repo}`,
  linesPct: 80,
  branchesPct: null,
  functionsPct: null,
  measuredAt: "2026-06-05T08:00:00.000Z",
});
const siblingRow = (repo: string) => ({
  id: `s-${repo}`,
  prRecordId: `pr-${repo}`,
  passKey: `k-${repo}`,
  repo,
  reviewerType: "security",
  siblingMode: "advisory",
  siblingsOffered: ["x/y"],
  siblingsOpened: [],
  privateScanStatus: null,
  privateScanReason: null,
  privateScanMs: null,
  createdAt: "2026-06-05T08:00:00.000Z",
});
const advisoryFinding = (repo: string) => ({
  id: `f-${repo}`,
  prRecordId: `pr-${repo}`,
  passKey: `k-${repo}`,
  repo,
  reviewers: ["security"],
  verification: "verified",
  siblingsRelied: ["x/y"],
  createdAt: "2026-06-05T08:00:00.000Z",
});
/** Per-repo edited-after-planning counts; `org/missing` has no summary (404). */
const EDITED: Record<string, number> = {
  "org/alpha": 2,
  "org/beta": 5,
  "org/gamma": 7,
};

/**
 * A store double honouring the single `repo` param: /prs,
 * /review-passes/summary, the coverage history, sibling-usage and
 * advisory-finding pagers (each split over two pages) and the
 * edited-after-planning summary.
 */
function makeStore() {
  const urls: string[] = [];
  const pageOf = <T extends { repo: string }>(
    url: URL,
    key: string,
    rows: T[],
  ) => {
    const repo = url.searchParams.get("repo");
    const kept = rows.filter((r) => !repo || r.repo === repo);
    // A limited read is one page holding every row.
    if (url.searchParams.has("limit") && key === "snapshots") {
      return { [key]: kept, nextCursor: null };
    }
    const second = url.searchParams.get("cursor") === "2";
    const half = Math.ceil(kept.length / 2);
    return second
      ? { [key]: kept.slice(half), nextCursor: null }
      : { [key]: kept.slice(0, half), nextCursor: "2" };
  };
  const fetch: FetchLike = async (input) => {
    urls.push(input);
    const url = new URL(input);
    const repo = url.searchParams.get("repo");
    let body: unknown = {};
    if (
      url.pathname === "/task-summaries/edited-after-planning" &&
      repo !== null &&
      EDITED[repo] === undefined
    ) {
      return {
        ok: false,
        status: 404,
        text: async () => "not found",
        json: async () => ({ error: "not found" }),
      };
    }
    if (url.pathname === "/coverage-snapshots") {
      body = pageOf(url, "snapshots", REPOS.map(snapshot));
    } else if (url.pathname === "/review-passes/sibling-usage") {
      body = pageOf(url, "rows", REPOS.map(siblingRow));
    } else if (url.pathname === "/review-findings/advisory-siblings") {
      body = pageOf(url, "findings", REPOS.map(advisoryFinding));
    } else if (url.pathname === "/task-summaries/edited-after-planning") {
      body = {
        editedAfterPlanning: repo
          ? EDITED[repo]
          : Object.values(EDITED).reduce((a, n) => a + n, 0),
      };
    } else if (url.pathname === "/prs") {
      const repos = url.searchParams.getAll("repo");
      body = {
        prs: PRS.filter((p) => repos.length === 0 || repos.includes(p.repo)),
      };
    } else if (url.pathname === "/review-passes/summary") {
      const passes = repo === "org/alpha" ? 3 : repo === "org/beta" ? 2 : 6;
      body = {
        reviewers: [
          {
            reviewerType: "security",
            passes,
            returned: passes,
            survived: 1,
            posted: 1,
            caughtAlone: 0,
            alsoRaised: 0,
          },
        ],
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
      json: async () => body,
    };
  };
  return {
    urls,
    client: new HttpTaskStoreClient("http://store", "tok", fetch),
  };
}

function setup(repo?: string) {
  const { urls, client } = makeStore();
  const provider = new TaskStoreProvider(
    client,
    new RecordedAdminMetricsClient({
      totals: ZERO,
      byAgent: [],
      byCron: [],
      byModel: [],
      daily: [],
      byCronModel: [],
      byPhase: [],
    } as never),
    FixedClock("2026-06-10T12:00:00.000Z"),
    repo,
    0,
  );
  return { urls, provider };
}

describe("repo filter through the task-store client", () => {
  test("perfect-PR with one repo counts only that repo and sends it to the store", async () => {
    const { urls, provider } = setup();
    const r = await provider.perfectPr(
      scopeOf(undefined, ["org/alpha"]),
      "30d",
    );
    expect(r.headline).toMatchObject({ perfect: 2, missed: 1, final: 3 });
    expect(urls.some((u) => u.includes("repo=org%2Falpha"))).toBe(true);
  });

  test("per-repo figures sum to the unfiltered total", async () => {
    const { provider } = setup();
    const total = await provider.perfectPr(OWN_SCOPE, "30d");
    const parts = await Promise.all(
      ["org/alpha", "org/beta", "org/gamma"].map((repo) =>
        provider.perfectPr(scopeOf(undefined, [repo]), "30d"),
      ),
    );
    expect(parts.reduce((a, p) => a + p.headline.perfect, 0)).toBe(
      total.headline.perfect,
    );
    expect(parts.reduce((a, p) => a + p.headline.missed, 0)).toBe(
      total.headline.missed,
    );
    expect(total.headline).toMatchObject({ perfect: 4, missed: 2 });
  });

  test("several repos are sent to /prs as repeated repo params", async () => {
    const { urls, provider } = setup();
    const r = await provider.perfectPr(
      scopeOf(undefined, ["org/alpha", "org/beta"]),
      "30d",
    );
    expect(r.headline).toMatchObject({ perfect: 3, missed: 2, final: 5 });
    const prUrls = urls
      .filter((u) => new URL(u).pathname === "/prs")
      .map((u) => new URL(u).searchParams.getAll("repo"));
    expect(prUrls.length).toBeGreaterThan(0);
    for (const r of prUrls) expect(r).toEqual(["org/alpha", "org/beta"]);
  });

  test("merged-PRs query is narrowed to the filtered repos", async () => {
    const { provider } = setup();
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "mergedPrsByRepo",
      range: "30d",
      groupBy: "week",
      repos: ["org/beta", "org/gamma"],
    });
    const repoIdx = t.columns.indexOf("repo");
    const repos = new Set(t.results.map((r) => (r as unknown[])[repoIdx]));
    expect(repos).toEqual(new Set(["org/beta", "org/gamma"]));
  });

  test("review-pass summary for several repos is one request per repo, summed", async () => {
    const { urls, provider } = setup();
    const r = await provider.reviewPassSummary(
      scopeOf(undefined, ["org/alpha", "org/beta"]),
      "30d",
    );
    expect(r.reviewers).toHaveLength(1);
    expect(r.reviewers[0]).toMatchObject({
      reviewerType: "security",
      passes: 5,
    });
    expect(
      urls.filter((u) => u.includes("/review-passes/summary")),
    ).toHaveLength(2);
  });

  test("summary under a repo filter nulls the fleet-wide cron and waiting cells", async () => {
    const { provider } = setup();
    const cell = (t: { columns: string[]; results: unknown[] }, col: string) =>
      (t.results[0] as unknown[])[t.columns.indexOf(col)];
    const all = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: "30d",
    });
    // Unfiltered, the store double answers both reads (empty), so the cells are 0.
    expect(cell(all, "cron_tasks_created")).toBe(0);
    expect(cell(all, "waiting_on_person")).toBe(0);
    const filtered = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: "30d",
      repos: ["org/alpha"],
    });
    expect(cell(filtered, "cron_tasks_created")).toBeNull();
    expect(cell(filtered, "cron_tasks_shipped")).toBeNull();
    expect(cell(filtered, "waiting_on_person")).toBeNull();
  });

  test("stages sums edited-after-planning over several repos, one request each", async () => {
    const { urls, provider } = setup();
    const r = await provider.stages(
      scopeOf(undefined, ["org/alpha", "org/beta"]),
      "30d",
    );
    expect(r.stages.planSession.editedAfterPlanning.value).toBe(7);
    const asked = urls
      .filter((u) => u.includes("/task-summaries/edited-after-planning"))
      .map((u) => new URL(u).searchParams.get("repo"))
      .sort();
    expect(asked).toEqual(["org/alpha", "org/beta"]);
  });

  test("stages edited-after-planning is null when any named repo's summary is missing", async () => {
    const { provider } = setup();
    const r = await provider.stages(
      scopeOf(undefined, ["org/alpha", "org/missing"]),
      "30d",
    );
    expect(r.stages.planSession.editedAfterPlanning.value).toBeNull();
  });

  test("repo-filtered views are not memoised, so distinct lists do not accumulate", async () => {
    const { provider } = setup();
    const views = (provider as unknown as { views: Map<string, unknown> })
      .views;
    for (let i = 0; i < 50; i++) {
      await provider.perfectPr(scopeOf(undefined, [`org/r${i}`]), "30d");
    }
    expect(views.size).toBe(0);
  });

  test("on a repo-scoped provider the filter only narrows", async () => {
    const { provider } = setup("org/alpha");
    const same = await provider.perfectPr(
      scopeOf(undefined, ["org/alpha"]),
      "30d",
    );
    expect(same.headline.final).toBe(3);
    const other = await provider.perfectPr(
      scopeOf(undefined, ["org/beta"]),
      "30d",
    );
    expect(other.headline.final).toBe(0);
  });
});

describe("multi-repo narrowing in the client pagers", () => {
  const two = ["org/alpha", "org/beta"];
  const repos = (rows: { repo: string }[]) =>
    [...new Set(rows.map((r) => r.repo))].sort();

  test("coverage history keeps only the named repos across every page", async () => {
    const { urls, client } = makeStore();
    const rows = await client.listCoverageHistory({ repo: two });
    expect(repos(rows)).toEqual(two);
    expect(urls.every((u) => !u.includes("repo="))).toBe(true);
  });

  test("coverage history with a limit keeps only the named repos", async () => {
    const { client } = makeStore();
    const rows = await client.listCoverageHistory({ repo: two, limit: 10 });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => two.includes(r.repo))).toBe(true);
  });

  test("sibling usage keeps only the named repos across every page", async () => {
    const { client } = makeStore();
    const rows = await client.listSiblingUsage({
      repo: two,
      from: "2026-06-01T00:00:00.000Z",
      to: "2026-06-10T00:00:00.000Z",
    });
    expect(repos(rows)).toEqual(two);
  });

  test("advisory sibling findings keep only the named repos across every page", async () => {
    const { client } = makeStore();
    const rows = await client.listAdvisorySiblingFindings({
      repo: two,
      from: "2026-06-01T00:00:00.000Z",
      to: "2026-06-10T00:00:00.000Z",
    });
    expect(repos(rows)).toEqual(two);
  });
});
