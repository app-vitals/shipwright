/**
 * metrics/src/providers/task-store-provider.repo-filter.integration.test.ts
 * Integration: the repeatable repo filter through the real HttpTaskStoreClient
 * (an injected FetchLike double that honours the store's single `repo` query
 * param). One repo is sent to the store; several are filtered client-side;
 * per-repo figures add up to the unfiltered total.
 */

import { describe, expect, test } from "bun:test";
import {
  type FetchLike,
  HttpTaskStoreClient,
} from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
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

/** A store double: serves /prs and /review-passes/summary, honouring `repo`. */
function makeStore() {
  const urls: string[] = [];
  const fetch: FetchLike = async (input) => {
    urls.push(input);
    const url = new URL(input);
    const repo = url.searchParams.get("repo");
    let body: unknown = {};
    if (url.pathname === "/prs") {
      body = { prs: PRS.filter((p) => !repo || p.repo === repo) };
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
    const r = await provider.perfectPr("30d", undefined, ["org/alpha"]);
    expect(r.headline).toMatchObject({ perfect: 2, missed: 1, final: 3 });
    expect(urls.some((u) => u.includes("repo=org%2Falpha"))).toBe(true);
  });

  test("per-repo figures sum to the unfiltered total", async () => {
    const { provider } = setup();
    const total = await provider.perfectPr("30d");
    const parts = await Promise.all(
      ["org/alpha", "org/beta", "org/gamma"].map((repo) =>
        provider.perfectPr("30d", undefined, [repo]),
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

  test("several repos are filtered client-side and the store gets no repo param", async () => {
    const { urls, provider } = setup();
    const r = await provider.perfectPr("30d", undefined, [
      "org/alpha",
      "org/beta",
    ]);
    expect(r.headline).toMatchObject({ perfect: 3, missed: 2, final: 5 });
    expect(urls.every((u) => !u.includes("repo="))).toBe(true);
  });

  test("merged-PRs query is narrowed to the filtered repos", async () => {
    const { provider } = setup();
    const t = await provider.query({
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
    const r = await provider.reviewPassSummary("30d", undefined, [
      "org/alpha",
      "org/beta",
    ]);
    expect(r.reviewers).toHaveLength(1);
    expect(r.reviewers[0]).toMatchObject({
      reviewerType: "security",
      passes: 5,
    });
    expect(
      urls.filter((u) => u.includes("/review-passes/summary")),
    ).toHaveLength(2);
  });

  test("on a repo-scoped provider the filter only narrows", async () => {
    const { provider } = setup("org/alpha");
    const same = await provider.perfectPr("30d", undefined, ["org/alpha"]);
    expect(same.headline.final).toBe(3);
    const other = await provider.perfectPr("30d", undefined, ["org/beta"]);
    expect(other.headline.final).toBe(0);
  });
});
