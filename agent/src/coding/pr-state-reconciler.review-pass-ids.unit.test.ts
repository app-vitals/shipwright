/**
 * agent/src/coding/pr-state-reconciler.review-pass-ids.unit.test.ts
 *
 * Unit tests for deriveReviewPassIds(): fills a review pass's githubReviewId
 * from the agent's own GitHub review at the pass's commit. Injected deps only.
 */

import { describe, expect, spyOn, test } from "bun:test";
import type { FrictionReview } from "./pr-human-friction.ts";
import {
  deriveReviewPassIds,
  type PrStateReconcilerDeps,
  type PrStateRecord,
  type ReviewPassIdDeps,
} from "./pr-state-reconciler.ts";

const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const record: PrStateRecord = {
  id: "pr-1",
  repo: "acme/example-repo",
  prNumber: 7,
  state: "open",
};

const review = (
  id: number,
  login: string,
  commit_id: string | null,
): FrictionReview => ({
  id,
  state: "COMMENTED",
  user: { login, type: "User" },
  commit_id,
});

function setup(opts: {
  passes?: Array<{ passKey: string; githubReviewId?: string | null }>;
  reviews?: FrictionReview[];
  listPassesError?: Error;
  listReviewsError?: Error;
  putError?: Error;
  currentUser?: string;
  currentUserError?: Error;
}) {
  const puts: Array<[string, string, string]> = [];
  const listReviewCalls: Array<[string, number]> = [];
  const currentUserCalls: string[] = [];
  let listPassesCalls = 0;
  const reviewPassIds: ReviewPassIdDeps = {
    getCurrentUser: async (owner) => {
      currentUserCalls.push(owner);
      if (opts.currentUserError) throw opts.currentUserError;
      return opts.currentUser ?? "the-agent";
    },
    listPasses: async () => {
      listPassesCalls++;
      if (opts.listPassesError) throw opts.listPassesError;
      return opts.passes ?? [];
    },
    ghListReviews: async (repo, n) => {
      listReviewCalls.push([repo, n]);
      if (opts.listReviewsError) throw opts.listReviewsError;
      return opts.reviews ?? [];
    },
    putGithubReviewId: async (prId, passKey, reviewId) => {
      if (opts.putError) throw opts.putError;
      puts.push([prId, passKey, reviewId]);
    },
  };
  const deps = { reviewPassIds } as unknown as PrStateReconcilerDeps;
  return {
    deps,
    puts,
    listReviewCalls,
    currentUserCalls,
    listPassesCalls: () => listPassesCalls,
  };
}

describe("deriveReviewPassIds", () => {
  test("null id and one matching agent review -> PUT with the review id", async () => {
    const h = setup({
      passes: [{ passKey: `commit:${SHA}`, githubReviewId: null }],
      reviews: [
        review(900, "the-agent", SHA),
        review(901, "the-agent", "f".repeat(40)),
      ],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.puts).toEqual([["pr-1", `commit:${SHA}`, "900"]]);
    expect(h.listReviewCalls).toEqual([["acme/example-repo", 7]]);
  });

  test("a short passKey sha matches the full commit_id by prefix", async () => {
    const h = setup({
      passes: [{ passKey: `commit:${SHA.slice(0, 7)}` }],
      reviews: [review(12, "The-Agent", SHA)],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.puts).toEqual([["pr-1", `commit:${SHA.slice(0, 7)}`, "12"]]);
  });

  test("a sha shorter than 7 chars never matches", async () => {
    const h = setup({
      passes: [{ passKey: `commit:${SHA.slice(0, 6)}` }],
      reviews: [review(12, "the-agent", SHA)],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.puts).toEqual([]);
  });

  test("a pass that already has an id is a no-op with no GitHub list call", async () => {
    const h = setup({
      passes: [{ passKey: `commit:${SHA}`, githubReviewId: "55" }],
      reviews: [review(900, "the-agent", SHA)],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.puts).toEqual([]);
    expect(h.listReviewCalls).toEqual([]);
  });

  test("a cycle-keyed pass is a no-op with no GitHub list call", async () => {
    const h = setup({
      passes: [{ passKey: "cycle:3", githubReviewId: null }],
      reviews: [review(900, "the-agent", SHA)],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.puts).toEqual([]);
    expect(h.listReviewCalls).toEqual([]);
  });

  test("no review at the commit -> no-op", async () => {
    const h = setup({
      passes: [{ passKey: `commit:${SHA}` }],
      reviews: [
        review(900, "the-agent", "f".repeat(40)),
        review(901, "the-agent", null),
      ],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.listReviewCalls).toHaveLength(1);
    expect(h.puts).toEqual([]);
  });

  test("two agent reviews at the sha are ambiguous -> no-op", async () => {
    const h = setup({
      passes: [{ passKey: `commit:${SHA}` }],
      reviews: [review(900, "the-agent", SHA), review(901, "the-agent", SHA)],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.puts).toEqual([]);
  });

  test("a non-agent login at the sha is never selected", async () => {
    const h = setup({
      passes: [{ passKey: `commit:${SHA}` }],
      reviews: [review(900, "alice", SHA)],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.puts).toEqual([]);
  });

  test("a human review at the sha does not make an agent match ambiguous", async () => {
    const h = setup({
      passes: [{ passKey: `commit:${SHA}` }],
      reviews: [review(900, "alice", SHA), review(901, "the-agent", SHA)],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.puts).toEqual([["pr-1", `commit:${SHA}`, "901"]]);
  });

  test("no configuration needed: identity resolves per owner at runtime", async () => {
    const h = setup({
      passes: [{ passKey: `commit:${SHA}` }],
      reviews: [review(900, "the-agent", SHA)],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.currentUserCalls).toEqual(["acme"]);
    expect(h.puts).toEqual([["pr-1", `commit:${SHA}`, "900"]]);
  });

  test("an App identity (app/ prefix) matches the review's [bot] login", async () => {
    const h = setup({
      currentUser: "app/shipwright-agent",
      passes: [{ passKey: `commit:${SHA}` }],
      reviews: [review(900, "shipwright-agent[bot]", SHA)],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.puts).toEqual([["pr-1", `commit:${SHA}`, "900"]]);
  });

  test("no pass needs an id -> identity is never resolved", async () => {
    const h = setup({
      passes: [{ passKey: `commit:${SHA}`, githubReviewId: "55" }],
    });
    await deriveReviewPassIds(h.deps, record);
    expect(h.currentUserCalls).toEqual([]);
  });

  test("identity lookup failure is swallowed -> no GitHub list, no PUT", async () => {
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = setup({
        currentUserError: new Error("graphql down"),
        passes: [{ passKey: `commit:${SHA}` }],
        reviews: [review(900, "the-agent", SHA)],
      });
      await expect(
        deriveReviewPassIds(h.deps, record),
      ).resolves.toBeUndefined();
      expect(h.listReviewCalls).toEqual([]);
      expect(h.puts).toEqual([]);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  test("deps absent -> no-op", async () => {
    await expect(
      deriveReviewPassIds({} as PrStateReconcilerDeps, record),
    ).resolves.toBeUndefined();
  });

  test("failures are swallowed and logged", async () => {
    const spy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const passes = [{ passKey: `commit:${SHA}` }];
      const reviews = [review(900, "the-agent", SHA)];
      for (const opts of [
        { passes, reviews, listPassesError: new Error("passes down") },
        { passes, reviews, listReviewsError: new Error("gh down") },
        { passes, reviews, putError: new Error("put down") },
      ]) {
        const h = setup(opts);
        await expect(
          deriveReviewPassIds(h.deps, record),
        ).resolves.toBeUndefined();
        expect(h.puts).toEqual([]);
      }
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
  });
});
