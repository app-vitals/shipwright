/**
 * metrics/src/providers/task-store-provider.clean-first-review.integration.test.ts
 * Clean first review: drive TaskStoreProvider.summary()/trends() through the
 * real HttpTaskStoreClient (pagination, updatedSince pre-filter, matchesRepo,
 * inWindow(prAnchor)) over recorded live-shape /prs pages. The transport is an
 * injected FetchLike (no mock.module, no global.fetch).
 *
 * Definition: merged + origin "shipwright" + reviewCycles >= 1 is the
 * denominator; of those, patchCycles = 0 is the numerator. Open PRs, PRs of
 * another origin and merged PRs never reviewed are excluded.
 */

import { describe, expect, test } from "bun:test";
import { HttpTaskStoreClient } from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import { OWN_SCOPE } from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";
import {
  createRecordedPrsFetch,
  PAGE_1,
  PAGE_2,
  RecordedAdminMetricsClient,
  type RecordedPrsPage,
} from "./task-store-recorded.ts";

const CLOCK = FixedClock("2026-06-10T12:00:00.000Z");

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, total: 0 };

function makeProvider(pages: Record<string, RecordedPrsPage>) {
  const fetchImpl = createRecordedPrsFetch(pages);
  const client = new HttpTaskStoreClient("http://store.test", "k", fetchImpl);
  const admin = new RecordedAdminMetricsClient({
    totals: ZERO,
    byAgent: [],
    byCron: [],
    byModel: [],
    daily: [],
    byCronModel: [],
    byPhase: [],
  });
  return { provider: new TaskStoreProvider(client, admin, CLOCK), fetchImpl };
}

async function cfr(provider: TaskStoreProvider, range: "today" | "7d" | "30d") {
  const t = await provider.query({ ...OWN_SCOPE, kind: "summary", range });
  const at = (c: string) => t.results[0][t.columns.indexOf(c)] as number;
  return {
    total: at("clean_first_review_total"),
    clean: at("clean_first_review_clean"),
  };
}

describe("TaskStoreProvider.summary() clean first review over paginated /prs", () => {
  test.each([
    ["today", 1, 1],
    ["7d", 2, 1],
    ["30d", 3, 2],
  ] as const)("%s window: total=%d clean=%d", async (range, total, clean) => {
    const { provider, fetchImpl } = makeProvider({
      "": PAGE_1,
      "cursor-2": PAGE_2,
    });
    expect(await cfr(provider, range)).toEqual({ total, clean });
    const prsCalls = fetchImpl.requests.filter((u) => u.includes("/prs"));
    // Two pages per PR read: the window read, the summary's independent
    // 7-day read (shared with the window when the range is 7d) and the
    // unwindowed read behind the cron table.
    expect(prsCalls).toHaveLength(range === "7d" ? 4 : 6);
    expect(prsCalls[1]).toContain("cursor=cursor-2");
  });

  test("excludes open PRs, other origins and never-reviewed merged PRs", async () => {
    // 30d window holds p1,p3,p7 (counted) plus p2/p6 (open), p4 (human) and
    // p5 (merged, reviewCycles 0), none of which may reach the denominator.
    const { provider } = makeProvider({ "": PAGE_1, "cursor-2": PAGE_2 });
    const r = await cfr(provider, "30d");
    expect(r.total).toBe(3);
  });

  test("a PR with a patch cycle is in the denominator, not the numerator", async () => {
    const { provider } = makeProvider({ "": PAGE_1, "cursor-2": PAGE_2 });
    const week = await cfr(provider, "7d");
    expect(week.total - week.clean).toBe(1); // p3
  });

  test("summary columns no longer carry the SHIP IT review metric", async () => {
    const { provider } = makeProvider({ "": PAGE_1, "cursor-2": PAGE_2 });
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "summary",
      range: "30d",
    });
    for (const c of [
      "reviews_total",
      "reviews_ship_it",
      "avg_review_iterations",
    ])
      expect(t.columns).not.toContain(c);
  });

  test("trends carry the same numerator/denominator per merge day", async () => {
    const { provider } = makeProvider({ "": PAGE_1, "cursor-2": PAGE_2 });
    const t = await provider.query({
      ...OWN_SCOPE,
      kind: "trends",
      range: "30d",
      groupBy: "day",
    });
    const ti = t.columns.indexOf("clean_first_review_total");
    const ci = t.columns.indexOf("clean_first_review_clean");
    expect(ti).toBeGreaterThan(-1);
    expect(t.columns).not.toContain("reviews_ship_it");
    const sum = (i: number) =>
      t.results.reduce((n, r) => n + Number((r as unknown[])[i]), 0);
    expect(sum(ti)).toBe(3);
    expect(sum(ci)).toBe(2);
  });
});
