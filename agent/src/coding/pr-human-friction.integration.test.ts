/**
 * agent/src/coding/pr-human-friction.integration.test.ts
 *
 * The human-friction pass on the PR-state tick, driven through the production
 * deps (`buildProductionDeps`) against recorded GitHub fixtures
 * (`__fixtures__/human-friction/`) and an in-memory task store, with an
 * injected clock.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildProductionDeps,
  type PrStateReconcilerDeps,
  reconcilePrState,
} from "./pr-state-reconciler.ts";

const repo = "acme/example-repo";
const NOW = "2026-07-16T00:00:00.000Z";

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      join(import.meta.dir, "__fixtures__/human-friction", name),
      "utf8",
    ),
  );
}

interface StoredPr {
  id: string;
  repo: string;
  prNumber: number;
  state: string;
  mergedAt: string;
  updatedAt: string;
  commitsAtMerge: number;
  humanReviewComments: number | null;
  humanChangeRequests: number | null;
  approvalsDismissed: number | null;
  humanFrictionRecordedAt: string | null;
}

interface Scenario {
  reviews?: string;
  comments?: string;
  passes?: string;
}

function makeHarness(
  scenarios: Record<number, Scenario>,
  prNumbers: number[],
  updatedAt: Record<number, string> = {},
) {
  const prs: StoredPr[] = prNumbers.map((n) => ({
    id: `pr-${n}`,
    repo,
    prNumber: n,
    state: "merged",
    mergedAt: "2026-07-15T00:00:00.000Z",
    updatedAt: updatedAt[n] ?? "2026-07-15T00:00:00.000Z",
    commitsAtMerge: 1,
    humanReviewComments: null,
    humanChangeRequests: null,
    approvalsDismissed: null,
    humanFrictionRecordedAt: null,
  }));
  const patches: Array<{ id: string; body: Record<string, unknown> }> = [];
  const ghCalls: string[] = [];
  const fetchCalls: string[] = [];
  const failGh = new Set<string>();
  /** `gh pr view` result per PR number; default MERGED. */
  const ghPrState: Record<number, "OPEN" | "MERGED"> = {};
  /** Review-pass PUTs received, and ids they set (overrides the fixture on GET). */
  const puts: Array<{ pathname: string; body: Record<string, unknown> }> = [];
  const derivedIds: Record<number, Record<string, string>> = {};

  const ghJson = async <T>(args: string[]): Promise<T> => {
    const path = args[1] ?? "";
    ghCalls.push(path);
    if (args[0] === "pr" && args[1] === "view") {
      const st = ghPrState[Number(args[2])] ?? "MERGED";
      return {
        state: st,
        mergedAt: st === "MERGED" ? "2026-07-15T00:00:00.000Z" : null,
      } as T;
    }
    if ([...failGh].some((f) => path.includes(f))) {
      throw new Error(`gh api ${path} failed (exit 1)`);
    }
    const m = path.match(
      /pulls\/(\d+)\/(reviews|comments)\?per_page=100&page=(\d+)$/,
    );
    if (!m) throw new Error(`no fixture route for ${path}`);
    if (m[3] !== "1") return [] as T;
    const sc = scenarios[Number(m[1])] ?? {};
    const name = m[2] === "reviews" ? sc.reviews : sc.comments;
    return fixture(name ?? "empty.json") as T;
  };

  const fetchFn = async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    fetchCalls.push(`${method} ${u.pathname}${u.search}`);
    const json = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    if (u.pathname === "/prs" && method === "GET") {
      // Honor updatedSince like the real store: a wrong cutoff must drop records.
      const since = u.searchParams.get("updatedSince");
      return json({
        prs: prs.filter(
          (p) =>
            p.state === u.searchParams.get("state") &&
            (since === null || Date.parse(p.updatedAt) >= Date.parse(since)),
        ),
        nextCursor: null,
      });
    }
    const passes = u.pathname.match(/^\/prs\/pr-(\d+)\/review-passes$/);
    if (passes && method === "GET") {
      const n = Number(passes[1]);
      const sc = scenarios[n] ?? {};
      const base = fixture(sc.passes ?? "review-passes-none.json") as {
        passes: Array<{ passKey: string; githubReviewId?: string | null }>;
      };
      return json({
        passes: base.passes.map((p) => ({
          ...p,
          githubReviewId:
            derivedIds[n]?.[p.passKey] ?? p.githubReviewId ?? null,
        })),
      });
    }
    const put = u.pathname.match(
      /^\/prs\/pr-(\d+)\/review-passes\/(.+)\/github-review-id$/,
    );
    if (put && method === "PUT") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      puts.push({ pathname: u.pathname, body });
      const n = Number(put[1]);
      const key = decodeURIComponent(put[2]);
      derivedIds[n] ??= {};
      derivedIds[n][key] ??= String(body.githubReviewId);
      return json({});
    }
    const m = u.pathname.match(/^\/prs\/(.+)$/);
    if (m && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      patches.push({ id: m[1], body });
      const pr = prs.find((p) => p.id === m[1]);
      if (pr && body.humanFrictionRecordedAt !== undefined) {
        pr.humanReviewComments = body.humanReviewComments as number;
        pr.humanChangeRequests = body.humanChangeRequests as number;
        pr.approvalsDismissed = body.approvalsDismissed as number;
        pr.humanFrictionRecordedAt = body.humanFrictionRecordedAt as string;
      }
      return json({});
    }
    return json({ tasks: [], prs: [], nextCursor: null });
  };

  const identity = { login: "the-agent", fail: false };
  const buildDeps = (): PrStateReconcilerDeps => {
    const d = buildProductionDeps({
      ghJson,
      getCurrentUser: async () => {
        if (identity.fail) throw new Error("identity lookup failed");
        return identity.login;
      },
      fetchFn,
      getScopedRepos: () => [repo],
      workspacePath: "/nonexistent-workspace",
    });
    d.getRepos = () => [repo];
    d.now = () => NOW;
    d.delay = async () => {};
    return d;
  };
  return {
    deps: buildDeps(),
    buildDeps,
    identity,
    prs,
    patches,
    ghCalls,
    fetchCalls,
    failGh,
    ghPrState,
    puts,
  };
}

const frictionPatches = (h: ReturnType<typeof makeHarness>) =>
  h.patches.filter((p) => "humanFrictionRecordedAt" in p.body);

const KEYS = [
  "SHIPWRIGHT_TASK_STORE_URL",
  "SHIPWRIGHT_TASK_STORE_TOKEN",
  "SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED",
  "SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED",
];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.SHIPWRIGHT_TASK_STORE_URL = "https://task-store.example.test";
  process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "fake-token";
  process.env.SHIPWRIGHT_AGENT_PR_CI_RESULTS_ENABLED = "false";
  delete process.env.SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("human-friction pass", () => {
  test("stores counts and the injected clock time; bots, apps and agent logins excluded", async () => {
    const h = makeHarness(
      { 1: { reviews: "reviews-mixed.json", comments: "comments-mixed.json" } },
      [1],
    );
    await reconcilePrState(h.deps);
    expect(frictionPatches(h)).toEqual([
      {
        id: "pr-1",
        body: {
          humanReviewComments: 2,
          humanChangeRequests: 1,
          approvalsDismissed: 1,
          humanFrictionRecordedAt: NOW,
        },
      },
    ]);
  });

  test("recorded review and comment ids are not counted under a human login", async () => {
    const h = makeHarness(
      {
        1: {
          reviews: "reviews-recorded.json",
          comments: "comments-recorded.json",
          passes: "review-passes-recorded.json",
        },
      },
      [1],
    );
    await reconcilePrState(h.deps);
    expect(frictionPatches(h)[0].body).toEqual({
      humanReviewComments: 1,
      humanChangeRequests: 0,
      approvalsDismissed: 0,
      humanFrictionRecordedAt: NOW,
    });
  });

  test("a PR nobody reviewed stores 0,0,0 with a recorded-at time", async () => {
    const h = makeHarness({}, [1]);
    await reconcilePrState(h.deps);
    expect(frictionPatches(h)[0].body).toEqual({
      humanReviewComments: 0,
      humanChangeRequests: 0,
      approvalsDismissed: 0,
      humanFrictionRecordedAt: NOW,
    });
  });

  test("a failed review fetch leaves counts null and the PR is retried; a recorded PR is not fetched again", async () => {
    const h = makeHarness({ 1: {}, 2: {} }, [1, 2]);
    h.failGh.add("pulls/1/reviews");
    await reconcilePrState(h.deps);
    expect(frictionPatches(h).map((p) => p.id)).toEqual(["pr-2"]);
    expect(h.prs[0].humanFrictionRecordedAt).toBeNull();
    expect(h.prs[0].humanReviewComments).toBeNull();

    h.failGh.clear();
    h.ghCalls.length = 0;
    await reconcilePrState(h.deps);
    expect(frictionPatches(h).map((p) => p.id)).toEqual(["pr-2", "pr-1"]);
    expect(h.ghCalls.some((c) => c.includes("pulls/2/"))).toBe(false);

    h.ghCalls.length = 0;
    await reconcilePrState(h.deps);
    expect(h.ghCalls.filter((c) => c.includes("/pulls/"))).toEqual([]);
    expect(frictionPatches(h)).toHaveLength(2);
  });

  test("only merged PRs updated within the last 48h are listed and recorded", async () => {
    const h = makeHarness({ 1: {}, 2: {} }, [1, 2], {
      1: "2026-07-14T00:00:00.000Z", // exactly NOW - 48h: inside the window
      2: "2026-07-13T23:59:59.999Z", // just outside the window
    });
    await reconcilePrState(h.deps);
    const frictionList = h.fetchCalls.filter(
      (c) => c.startsWith("GET /prs?") && c.includes("humanFrictionRecordedAt"),
    );
    expect(frictionList).toHaveLength(1);
    const params = new URL(`https://x${frictionList[0].slice(4)}`).searchParams;
    expect(params.get("updatedSince")).toBe("2026-07-14T00:00:00.000Z");
    expect(frictionPatches(h).map((p) => p.id)).toEqual(["pr-1"]);
    expect(h.ghCalls.some((c) => c.includes("pulls/2/"))).toBe(false);
  });

  test("kill switch false makes no GitHub or task-store calls for the pass", async () => {
    process.env.SHIPWRIGHT_AGENT_PR_HUMAN_FRICTION_ENABLED = "false";
    const h = makeHarness({ 1: {} }, [1]);
    await reconcilePrState(h.deps);
    expect(h.ghCalls.filter((c) => c.includes("/reviews"))).toEqual([]);
    expect(h.ghCalls.filter((c) => c.includes("/comments"))).toEqual([]);
    // The only review-pass read is the id-derivation hook on the merged
    // record (not gated by this switch); no pass needs an id, so it stops there.
    expect(h.fetchCalls.filter((c) => c.includes("review-passes"))).toEqual([
      "GET /prs/pr-1/review-passes",
    ]);
    expect(
      h.fetchCalls.filter((c) => c.includes("humanFrictionRecordedAt")),
    ).toEqual([]);
    expect(frictionPatches(h)).toEqual([]);
  });
});

describe("review-pass id derivation through the reconciler", () => {
  test("derives the id on an open PR, then the friction pass excludes that review", async () => {
    const h = makeHarness(
      {
        1: {
          reviews: "reviews-agent-at-commit.json",
          passes: "review-passes-unlinked.json",
        },
      },
      [1],
    );
    // The PR is still open on GitHub and in the store.
    h.prs[0].state = "open";
    h.ghPrState[1] = "OPEN";

    await reconcilePrState(h.deps);
    expect(h.puts).toEqual([
      {
        pathname: `/prs/pr-1/review-passes/${encodeURIComponent("commit:0123456789abcdef0123456789abcdef01234567")}/github-review-id`,
        body: { githubReviewId: "801" },
      },
    ]);
    // Open PRs get no friction record.
    expect(frictionPatches(h)).toEqual([]);

    // The PR merges. An identity that no longer matches the review author would count review 801 as human; only the derived id keeps
    // it out.
    h.prs[0].state = "merged";
    h.ghPrState[1] = "MERGED";
    h.identity.login = "some-other-agent";
    await reconcilePrState(h.buildDeps());
    expect(h.puts).toHaveLength(1); // nothing left to derive
    expect(frictionPatches(h)[0].body).toEqual({
      humanReviewComments: 0,
      humanChangeRequests: 0,
      approvalsDismissed: 0,
      humanFrictionRecordedAt: NOW,
    });
  });

  test("agent-merged PR (never seen open) gets its id derived before the friction pass counts it", async () => {
    const h = makeHarness(
      {
        1: {
          reviews: "reviews-agent-at-commit.json",
          passes: "review-passes-unlinked.json",
        },
      },
      [1],
    );
    // The record is already merged in the store, so the open scan never sees it.
    await reconcilePrState(h.buildDeps());
    expect(h.ghCalls).not.toContain("view");
    expect(h.puts).toEqual([
      {
        pathname: `/prs/pr-1/review-passes/${encodeURIComponent("commit:0123456789abcdef0123456789abcdef01234567")}/github-review-id`,
        body: { githubReviewId: "801" },
      },
    ]);
    expect(frictionPatches(h)[0].body).toEqual({
      humanReviewComments: 0,
      humanChangeRequests: 0,
      approvalsDismissed: 0,
      humanFrictionRecordedAt: NOW,
    });
  });

  test("control: without the derived id the same review counts as human", async () => {
    const h = makeHarness(
      { 1: { reviews: "reviews-agent-at-commit.json" } },
      [1],
    );
    h.identity.login = "some-other-agent";
    await reconcilePrState(h.buildDeps());
    expect(frictionPatches(h)[0].body).toEqual({
      humanReviewComments: 1,
      humanChangeRequests: 1,
      approvalsDismissed: 0,
      humanFrictionRecordedAt: NOW,
    });
  });

  test("a failed identity lookup records nothing for the PR and logs it", async () => {
    const h = makeHarness(
      { 1: { reviews: "reviews-mixed.json", comments: "comments-mixed.json" } },
      [1],
    );
    h.identity.fail = true;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await reconcilePrState(h.buildDeps());
      expect(frictionPatches(h)).toEqual([]);
      expect(
        warn.mock.calls.some((c) =>
          String(c[0]).includes("human friction skipped"),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("app and token identity forms give the same counts", async () => {
    const counts = async (login: string) => {
      const h = makeHarness(
        { 1: { reviews: "reviews-agent-at-commit.json" } },
        [1],
      );
      h.identity.login = login;
      await reconcilePrState(h.buildDeps());
      return frictionPatches(h)[0].body;
    };
    const token = await counts("the-agent");
    expect(await counts("app/the-agent")).toEqual(token);
    expect(await counts("The-Agent[bot]")).toEqual(token);
  });
});
