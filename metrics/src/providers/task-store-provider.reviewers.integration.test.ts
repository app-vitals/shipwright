/**
 * metrics/src/providers/task-store-provider.reviewers.integration.test.ts
 * Integration (metrics-quality-tab 5.6): TaskStoreProvider.reviewPassSummary
 * over the real HttpTaskStoreClient against a fake task-store `fetch` that
 * holds recorded review-pass rows and aggregates them like
 * GET /review-passes/summary (createdAt range: since inclusive, until
 * exclusive; per reviewer type). Asserts one row per reviewer type in range
 * and that the range, repo and account filters reach the wire.
 */

import { describe, expect, test } from "bun:test";
import { toReviewerRow } from "../lib/reviewer-ratios.ts";
import {
  type FetchLike,
  HttpTaskStoreClient,
} from "../lib/task-store-client.ts";
import { FixedClock } from "../lib/test-helpers.ts";
import { OWN_SCOPE } from "../metrics-provider.ts";
import { TaskStoreProvider } from "./task-store-provider.ts";

const NOW = "2026-11-18T12:00:00.000Z";

interface Outcome {
  reviewerType: string;
  repo: string;
  createdAt: string;
  returned: number;
  survived: number;
  posted: number;
  caughtAlone: number;
  alsoRaised: number;
}

const OUTCOMES: Outcome[] = [
  {
    reviewerType: "code-reviewer",
    repo: "o/a",
    createdAt: "2026-11-17T10:00:00.000Z",
    returned: 4,
    survived: 3,
    posted: 2,
    caughtAlone: 1,
    alsoRaised: 2,
  },
  {
    reviewerType: "code-reviewer",
    repo: "o/b",
    createdAt: "2026-11-18T09:00:00.000Z",
    returned: 2,
    survived: 1,
    posted: 1,
    caughtAlone: 1,
    alsoRaised: 0,
  },
  // a reviewer that ran and returned nothing
  {
    reviewerType: "silent-reviewer",
    repo: "o/a",
    createdAt: "2026-11-17T10:00:00.000Z",
    returned: 0,
    survived: 0,
    posted: 0,
    caughtAlone: 0,
    alsoRaised: 0,
  },
  // outside the range
  {
    reviewerType: "old-reviewer",
    repo: "o/a",
    createdAt: "2026-10-01T10:00:00.000Z",
    returned: 9,
    survived: 9,
    posted: 9,
    caughtAlone: 9,
    alsoRaised: 9,
  },
];

function fakeStore() {
  const urls: string[] = [];
  const fetch: FetchLike = async (input) => {
    urls.push(input);
    const url = new URL(input);
    const json = (body: unknown, status = 200) => ({
      ok: status < 400,
      status,
      text: async () => JSON.stringify(body),
      json: async () => body,
    });
    if (url.pathname !== "/review-passes/summary") {
      return json({ error: "not found" }, 404);
    }
    const q = url.searchParams;
    const since = q.get("since");
    const until = q.get("until");
    const byType = new Map<string, Outcome & { passes: number }>();
    for (const o of OUTCOMES) {
      if (q.get("repo") && o.repo !== q.get("repo")) continue;
      if (since && Date.parse(o.createdAt) < Date.parse(since)) continue;
      if (until && Date.parse(o.createdAt) >= Date.parse(until)) continue;
      const cur = byType.get(o.reviewerType);
      if (!cur) byType.set(o.reviewerType, { ...o, passes: 1 });
      else {
        cur.passes++;
        for (const k of [
          "returned",
          "survived",
          "posted",
          "caughtAlone",
          "alsoRaised",
        ] as const) {
          cur[k] += o[k];
        }
      }
    }
    const reviewers = [...byType.values()]
      .sort((a, b) => a.reviewerType.localeCompare(b.reviewerType))
      .map(({ repo: _r, createdAt: _c, ...row }) => row);
    return json({ reviewers });
  };
  return { fetch, urls };
}

function make(repo?: string, account?: string) {
  const store = fakeStore();
  const client = new HttpTaskStoreClient("http://store", "tok", store.fetch);
  const p = new TaskStoreProvider(
    client,
    // biome-ignore lint/suspicious/noExplicitAny: admin client unused by reviewPassSummary
    {} as any,
    FixedClock(NOW),
    repo,
    undefined,
    account,
  );
  return { p, urls: store.urls };
}

describe("TaskStoreProvider.reviewPassSummary", () => {
  test("one row per reviewer type present in range; out-of-range types are absent", async () => {
    const { p } = make();
    const { reviewers } = await p.reviewPassSummary(OWN_SCOPE, "7d");
    expect(reviewers.map((r) => r.reviewerType)).toEqual([
      "code-reviewer",
      "silent-reviewer",
    ]);
    const code = reviewers[0];
    expect(code).toMatchObject({ passes: 2, returned: 6, survived: 4 });
  });

  test("a reviewer that returned nothing has a null share upheld", async () => {
    const { p } = make();
    const rows = (await p.reviewPassSummary(OWN_SCOPE, "7d")).reviewers.map(
      toReviewerRow,
    );
    expect(rows[0]?.shareUpheld.ratio).toBeCloseTo(4 / 6);
    expect(rows[1]?.shareUpheld).toEqual({
      survived: 0,
      returned: 0,
      ratio: null,
    });
  });

  test("custom range: since is the range start, until is exclusive just past the end day", async () => {
    const { p, urls } = make();
    const { reviewers } = await p.reviewPassSummary(OWN_SCOPE, {
      from: "2026-11-17",
      to: "2026-11-17",
    } as never);
    const url = new URL(urls[0] as string);
    const since = url.searchParams.get("since") as string;
    const until = url.searchParams.get("until") as string;
    expect(Date.parse(until) - Date.parse(since)).toBe(24 * 3_600_000);
    // the 11-18 pass is excluded, the 11-17 ones are kept
    expect(
      reviewers.find((r) => r.reviewerType === "code-reviewer")?.passes,
    ).toBe(1);
  });

  test("repo scope and account reach the wire", async () => {
    const { p, urls } = make("o/b", "acc1");
    const { reviewers } = await p.reviewPassSummary(OWN_SCOPE, "7d");
    const url = new URL(urls[0] as string);
    expect(url.searchParams.get("repo")).toBe("o/b");
    expect(url.searchParams.get("accountId")).toBe("acc1");
    expect(reviewers.map((r) => r.reviewerType)).toEqual(["code-reviewer"]);
  });
});
