/**
 * metrics/src/lib/task-store-client.unit.test.ts
 * Unit: HttpTaskStoreClient paginates past the server limit and applies
 * server-side window/repo filters (anchorFrom/anchorTo, repeated repo) over the
 * default-limit truncation. Uses an injected fetch double —
 * no global override (Bun shares the test process).
 */

import { describe, expect, test } from "bun:test";
import {
  type FetchLike,
  HttpTaskStoreClient,
  type PrRecord,
  type TaskRecord,
} from "./task-store-client.ts";

/** Server-side max page the live store enforces regardless of requested limit. */
const SERVER_MAX_PAGE = 50;

/** Build a fetch double that pages a fixed dataset under `key`. Like the live
 * store, it caps the effective page at `SERVER_MAX_PAGE` even when the client
 * asks for more — so the client must follow `nextCursor` to read everything.
 * Cursors are opaque to the client; the double encodes a start index. Records
 * each requested URL for assertions. */
function pagingFetch<T>(
  key: "tasks" | "prs" | "snapshots",
  rows: T[],
): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (input) => {
    calls.push(input);
    const url = new URL(input);
    const requested = Number(url.searchParams.get("limit") ?? "50");
    const limit = Math.min(requested, SERVER_MAX_PAGE);
    const cursor = url.searchParams.get("cursor");
    const start = cursor === null ? 0 : Number(cursor);
    const end = start + limit;
    const page = rows.slice(start, end);
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => ({
        [key]: page,
        nextCursor: end < rows.length ? String(end) : null,
      }),
    };
  };
  return { fetch, calls };
}

/** A client over an injected fetch. */
function storeClient(fetch: FetchLike): HttpTaskStoreClient {
  const client = new HttpTaskStoreClient("http://store", "tok", fetch);
  return client;
}

describe("HttpTaskStoreClient pagination", () => {
  test("listPrs fetches every page past the server default limit", async () => {
    // 130 PRs — more than one page; none have anchor timestamps so an open
    // window keeps them all.
    const prs: PrRecord[] = Array.from({ length: 130 }, (_, i) => ({
      id: `pr-${i}`,
      reviewState: "approved",
    }));
    const { fetch, calls } = pagingFetch("prs", prs);
    const client = storeClient(fetch);

    const got = await client.listPrs({});
    expect(got.length).toBe(130);
    // More than one request was made (paginated, not truncated at 50).
    expect(calls.length).toBeGreaterThan(1);
    // Keyset paging only: no offset param, and later pages carry the cursor.
    for (const c of calls) expect(c).not.toContain("offset");
    expect(calls[1]).toContain("cursor=");
  });

  test("listTasks fetches every page past the server default limit", async () => {
    const tasks: TaskRecord[] = Array.from({ length: 75 }, (_, i) => ({
      id: `T-${i}`,
      status: "merged",
    }));
    const { fetch } = pagingFetch("tasks", tasks);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);

    const got = await client.listTasks({});
    expect(got.length).toBe(75);
  });
});

describe("HttpTaskStoreClient server-side window filtering", () => {
  // Retired: the local tests of taskAnchor/prAnchor re-filtering through
  // listTasks/listPrs ("drops tasks whose anchor is outside", "filters on
  // mergedAt anchor"). The store applies the anchor range now; the anchor
  // semantics are covered by task-store's own service tests.
  test("listTasks sends the window as anchorFrom/anchorTo and keeps every returned row", async () => {
    const tasks: TaskRecord[] = [
      { id: "A", status: "merged", completedAt: "2026-06-05T00:00:00.000Z" },
      { id: "B", status: "merged", completedAt: "2026-08-01T00:00:00.000Z" },
    ];
    const { fetch, calls } = pagingFetch("tasks", tasks);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);

    const got = await client.listTasks({
      from: "2026-06-01",
      to: "2026-06-30",
    });
    expect(got.map((t) => t.id)).toEqual(["A", "B"]);
    const q = new URL(calls[0]).searchParams;
    expect(q.get("anchorFrom")).toBe("2026-06-01");
    expect(q.get("anchorTo")).toBe("2026-06-30");
  });

  test("listPrs sends the window as anchorFrom/anchorTo and keeps every returned row", async () => {
    const prs: PrRecord[] = [
      { id: "merged-in", reviewState: "approved" },
      { id: "created-in", reviewState: "posted" },
    ];
    const { fetch, calls } = pagingFetch("prs", prs);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);

    const got = await client.listPrs({ from: "2026-06-01", to: "2026-06-30" });
    expect(got.map((p) => p.id)).toEqual(["merged-in", "created-in"]);
    const q = new URL(calls[0]).searchParams;
    expect(q.get("anchorFrom")).toBe("2026-06-01");
    expect(q.get("anchorTo")).toBe("2026-06-30");
  });

  test("an open window (no from/to) keeps all rows", async () => {
    const tasks: TaskRecord[] = [
      {
        id: "anchored",
        status: "merged",
        completedAt: "2020-01-01T00:00:00.000Z",
      },
      { id: "no-anchor", status: "pending" },
    ];
    const { fetch } = pagingFetch("tasks", tasks);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);

    const got = await client.listTasks({});
    expect(got.length).toBe(2);
  });
});

describe("HttpTaskStoreClient server-side query params", () => {
  test("listTasks sends anchorFrom and repo in the query string", async () => {
    const { fetch, calls } = pagingFetch<TaskRecord>("tasks", []);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);

    await client.listTasks({ from: "2026-06-01", repo: "org/alpha" });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const url = new URL(call);
      expect(url.searchParams.get("anchorFrom")).toBe("2026-06-01");
      expect(url.searchParams.has("updatedSince")).toBe(false);
      expect(url.searchParams.get("repo")).toBe("org/alpha");
    }
  });

  test("listPrs sends anchorFrom and repo in the query string", async () => {
    const { fetch, calls } = pagingFetch<PrRecord>("prs", []);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);

    await client.listPrs({ from: "2026-06-01", repo: "org/beta" });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const url = new URL(call);
      expect(url.searchParams.get("anchorFrom")).toBe("2026-06-01");
      expect(url.searchParams.has("updatedSince")).toBe(false);
      expect(url.searchParams.get("repo")).toBe("org/beta");
    }
  });

  test("listTasks omits anchor/repo params from the query string when not provided", async () => {
    const { fetch, calls } = pagingFetch<TaskRecord>("tasks", []);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);

    await client.listTasks({});
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const url = new URL(call);
      expect(url.searchParams.has("anchorFrom")).toBe(false);
      expect(url.searchParams.has("anchorTo")).toBe(false);
      expect(url.searchParams.has("repo")).toBe(false);
    }
  });

  test("listPrs omits anchor/repo params from the query string when not provided", async () => {
    const { fetch, calls } = pagingFetch<PrRecord>("prs", []);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);

    await client.listPrs({});
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      const url = new URL(call);
      expect(url.searchParams.has("anchorFrom")).toBe(false);
      expect(url.searchParams.has("anchorTo")).toBe(false);
      expect(url.searchParams.has("repo")).toBe(false);
    }
  });
});

describe("HttpTaskStoreClient repo scope", () => {
  // Retired: "returns only tasks/PRs matching params.repo" and "repo filter
  // excludes records with a null/absent repo" tested the local matchesRepo
  // re-filter in listTasks/listPrs, which the store now does.
  test("a single repo is sent as one repo param", async () => {
    const { fetch, calls } = pagingFetch<TaskRecord>("tasks", []);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    await client.listTasks({ repo: "org/alpha" });
    expect(new URL(calls[0]).searchParams.getAll("repo")).toEqual([
      "org/alpha",
    ]);
  });

  test("several repos are sent as repeated repo params and rows are not re-filtered", async () => {
    const tasks: TaskRecord[] = [
      { id: "A-1", status: "merged", repo: "org/alpha" },
      { id: "B-1", status: "merged", repo: "org/beta" },
    ];
    const { fetch, calls } = pagingFetch("tasks", tasks);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    const got = await client.listTasks({ repo: ["org/alpha", "org/beta"] });
    expect(new URL(calls[0]).searchParams.getAll("repo")).toEqual([
      "org/alpha",
      "org/beta",
    ]);
    expect(got).toHaveLength(2);

    const prs = pagingFetch<PrRecord>("prs", []);
    await new HttpTaskStoreClient("http://store", "tok", prs.fetch).listPrs({
      repo: ["org/alpha", "org/beta"],
    });
    expect(new URL(prs.calls[0]).searchParams.getAll("repo")).toEqual([
      "org/alpha",
      "org/beta",
    ]);
  });

  test("an empty repo list matches nothing and makes no request", async () => {
    const { fetch, calls } = pagingFetch<TaskRecord>("tasks", []);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    expect(await client.listTasks({ repo: [] })).toEqual([]);
    expect(await client.listPrs({ repo: [] })).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test("no repo param keeps records from every repo", async () => {
    const tasks: TaskRecord[] = [
      { id: "A-1", status: "merged", repo: "org/alpha" },
      { id: "B-1", status: "merged", repo: "org/beta" },
      { id: "C-1", status: "merged", repo: null },
    ];
    const { fetch } = pagingFetch("tasks", tasks);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);

    const got = await client.listTasks({});
    expect(got.length).toBe(3);
  });
});

describe("HttpTaskStoreClient coverage snapshots (CVT-3.1)", () => {
  const snap = (repo: string, sha: string) => ({
    repo,
    commitSha: sha,
    linesPct: 80,
    branchesPct: null,
    functionsPct: null,
    measuredAt: "2026-06-10T00:00:00.000Z",
  });

  test("listLatestCoverage reads /coverage-snapshots/latest and scopes by repo", async () => {
    const calls: string[] = [];
    const client = new HttpTaskStoreClient(
      "http://store/",
      "tok",
      async (input) => {
        calls.push(input);
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => ({
            snapshots: [snap("org/a", "1"), snap("org/b", "2")],
          }),
        };
      },
    );
    const got = await client.listCoverageHistory({ limit: 2, repo: "org/a" });
    expect(calls[0]).toBe(
      "http://store/coverage-snapshots?repo=org%2Fa&limit=2",
    );
    expect(got).toHaveLength(2);
    const latest = await client.listLatestCoverage({ repo: "org/b" });
    expect(calls[1]).toBe(
      "http://store/coverage-snapshots/latest?repo=org%2Fb",
    );
    // Rows are returned as the store served them: scoping is server-side.
    expect(latest.map((s) => s.commitSha)).toEqual(["1", "2"]);
  });

  test("listLatestCoverage repeats repo for a list and sends none when unscoped", async () => {
    const calls: string[] = [];
    const client = new HttpTaskStoreClient(
      "http://store/",
      "tok",
      async (input) => {
        calls.push(input);
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => ({
            snapshots: [snap("org/a", "1"), snap("org/b", "2")],
          }),
        };
      },
    );
    await client.listLatestCoverage({ repo: ["org/a", "org/b"] });
    expect(calls[0]).toBe(
      "http://store/coverage-snapshots/latest?repo=org%2Fa&repo=org%2Fb",
    );
    await client.listLatestCoverage({});
    expect(calls[1]).toBe("http://store/coverage-snapshots/latest");
    expect(await client.listLatestCoverage({ repo: [] })).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  test("listCoverageHistory without limit pages past the server cap", async () => {
    const rows = Array.from({ length: 130 }, (_, i) => snap("org/a", `c${i}`));
    const { fetch, calls } = pagingFetch("snapshots", rows);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    const got = await client.listCoverageHistory({ since: "2026-06-01" });
    expect(got).toHaveLength(130);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls[0]).toContain("since=2026-06-01");
  });
});

describe("HttpTaskStoreClient system-cron reads (SCM-8.3)", () => {
  test("listSystemCrons unwraps { systemCrons }", async () => {
    const fetch: FetchLike = async (input) => {
      expect(new URL(input).pathname).toBe("/system-crons");
      return {
        ok: true,
        status: 200,
        text: async () => "",
        json: async () => ({
          systemCrons: [
            {
              id: "a",
              accountId: "x",
              name: "A",
              schedule: "* * * * *",
              enabled: true,
            },
          ],
        }),
      };
    };
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    expect((await client.listSystemCrons()).map((c) => c.id)).toEqual(["a"]);
  });

  test("listCronTasks sends originKind/originRef/createdFrom/createdTo and pages", async () => {
    const rows: TaskRecord[] = Array.from({ length: 60 }, (_, i) => ({
      id: `SC-a-${i}`,
      status: "pending",
    }));
    const { fetch, calls } = pagingFetch("tasks", rows);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    const got = await client.listCronTasks({
      originRef: "a",
      createdFrom: "2026-11-01T00:00:00.000Z",
      createdTo: "2026-11-02T00:00:00.000Z",
    });
    expect(got).toHaveLength(60);
    const u = new URL(calls[0]);
    expect(u.pathname).toBe("/tasks");
    expect(u.searchParams.get("originKind")).toBe("cron");
    expect(u.searchParams.get("originRef")).toBe("a");
    expect(u.searchParams.get("createdFrom")).toBe("2026-11-01T00:00:00.000Z");
    expect(u.searchParams.get("createdTo")).toBe("2026-11-02T00:00:00.000Z");
  });

  test("listPrsUpdatedSince passes updatedSince and does not window-filter", async () => {
    const prs = [
      { id: "p", mergedAt: "2020-01-01T00:00:00.000Z" },
    ] as PrRecord[];
    const { fetch, calls } = pagingFetch("prs", prs);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    expect(
      await client.listPrsUpdatedSince("2026-11-01T00:00:00.000Z"),
    ).toHaveLength(1);
    expect(new URL(calls[0]).searchParams.get("updatedSince")).toBe(
      "2026-11-01T00:00:00.000Z",
    );
    expect(new URL(calls[0]).searchParams.has("updatedBefore")).toBe(false);
  });

  test("listPrsUpdatedSince sends an optional upper bound as updatedBefore", async () => {
    const { fetch, calls } = pagingFetch("prs", [{ id: "p" }] as PrRecord[]);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    await client.listPrsUpdatedSince("2026-11-01T00:00:00.000Z", {
      until: "2026-12-01T00:00:00.000Z",
    });
    expect(new URL(calls[0]).searchParams.get("updatedBefore")).toBe(
      "2026-12-01T00:00:00.000Z",
    );
  });
});

describe("HttpTaskStoreClient readiness summary (RDY-5.1)", () => {
  test("getReadinessSummary reads GET /readiness/summary with the bearer token", async () => {
    const calls: { url: string; auth?: string }[] = [];
    const body = {
      changeWindowDays: 30,
      percentAtOrAboveFloor: 50,
      repoCount: 2,
      staleCount: 0,
      rescorePendingCount: 0,
      levelDistribution: { "0": 0, "1": 1, "2": 0, "3": 1, "4": 0, "5": 0 },
      repos: [],
      trend: [],
    };
    const client = new HttpTaskStoreClient(
      "http://store/",
      "tok",
      async (input, init) => {
        calls.push({
          url: input,
          auth: (init?.headers as Record<string, string> | undefined)
            ?.Authorization,
        });
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => body,
        };
      },
    );
    const got = await client.getReadinessSummary();
    expect(calls[0]?.url).toBe("http://store/readiness/summary");
    expect(calls[0]?.auth).toBe("Bearer tok");
    expect(got).toEqual(body);
  });

  test("getReadinessSummary forwards changeWindowDays as a query param", async () => {
    const urls: string[] = [];
    const client = new HttpTaskStoreClient(
      "http://store",
      "tok",
      async (input) => {
        urls.push(input);
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => ({}),
        };
      },
    );
    await client.getReadinessSummary({ changeWindowDays: 7 });
    expect(urls[0]).toBe("http://store/readiness/summary?changeWindowDays=7");
  });

  test("getReadinessCatalogue reads GET /readiness/catalogue", async () => {
    const urls: string[] = [];
    const catalogue = {
      version: 2,
      levels: [],
      checks: [],
      systemCrons: [],
      owners: [],
    };
    const client = new HttpTaskStoreClient(
      "http://store",
      "tok",
      async (input) => {
        urls.push(input);
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => catalogue,
        };
      },
    );
    expect(await client.getReadinessCatalogue()).toEqual(catalogue);
    expect(urls[0]).toBe("http://store/readiness/catalogue");
  });

  test("getReviewPassSummary reads GET /review-passes/summary with range, repo and account", async () => {
    const urls: string[] = [];
    const body = { reviewers: [] };
    const client = new HttpTaskStoreClient(
      "http://store",
      "tok",
      async (input) => {
        urls.push(input);
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => body,
        };
      },
    );
    expect(
      await client.getReviewPassSummary({
        repo: "o/r",
        since: "2026-06-01T00:00:00.000Z",
        until: "2026-06-02T00:00:00.000Z",
        accountId: "acc1",
      }),
    ).toEqual(body);
    const url = new URL(urls[0] as string);
    expect(url.pathname).toBe("/review-passes/summary");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      repo: "o/r",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-02T00:00:00.000Z",
      accountId: "acc1",
    });
    await client.getReviewPassSummary();
    expect(urls[1]).toBe("http://store/review-passes/summary");
  });

  test("listSiblingUsage pages GET /review-passes/sibling-usage with range, repo and account", async () => {
    const urls: string[] = [];
    const pages = [
      { rows: [{ id: "a" }], nextCursor: "c2" },
      { rows: [{ id: "b" }], nextCursor: null },
    ];
    const client = new HttpTaskStoreClient(
      "http://store",
      "tok",
      async (input) => {
        urls.push(input);
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => pages[urls.length - 1],
        };
      },
    );
    const rows = await client.listSiblingUsage({
      repo: "o/r",
      from: "2026-06-01T00:00:00.000Z",
      to: "2026-06-02T00:00:00.000Z",
      accountId: "acc1",
    });
    expect(rows.map((r) => r.id)).toEqual(["a", "b"]);
    const first = new URL(urls[0] as string);
    expect(first.pathname).toBe("/review-passes/sibling-usage");
    expect(Object.fromEntries(first.searchParams)).toEqual({
      repo: "o/r",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-02T00:00:00.000Z",
      accountId: "acc1",
      limit: "1000",
    });
    expect(new URL(urls[1] as string).searchParams.get("cursor")).toBe("c2");
  });

  // Retired: "...stops at the first finding at or after `to`" tested the local
  // `until` guard; the route applies `until` (exclusive) itself.
  test("listAdvisorySiblingFindings pages the route, sends until, and keeps what the store serves", async () => {
    const urls: string[] = [];
    const page = {
      findings: [
        { id: "a", createdAt: "2026-06-01T10:00:00.000Z" },
        { id: "b", createdAt: "2026-06-02T00:00:00.000Z" },
        { id: "c", createdAt: "2026-06-03T00:00:00.000Z" },
      ],
      nextCursor: null,
    };
    const client = new HttpTaskStoreClient(
      "http://store",
      "tok",
      async (input) => {
        urls.push(input);
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => page,
        };
      },
    );
    const found = await client.listAdvisorySiblingFindings({
      from: "2026-06-01T00:00:00.000Z",
      to: "2026-06-02T00:00:00.000Z",
    });
    expect(found.map((f) => f.id)).toEqual(["a", "b", "c"]);
    expect(urls).toHaveLength(1);
    const url = new URL(urls[0] as string);
    expect(url.pathname).toBe("/review-findings/advisory-siblings");
    expect(url.searchParams.get("since")).toBe("2026-06-01T00:00:00.000Z");
    expect(url.searchParams.get("until")).toBe("2026-06-02T00:00:00.000Z");
  });

  test("listAdvisorySiblingFindings sends repo, range start and account on every page", async () => {
    const urls: string[] = [];
    const pages = [
      {
        findings: [{ id: "a", createdAt: "2026-06-01T10:00:00.000Z" }],
        nextCursor: "c2",
      },
      {
        findings: [{ id: "b", createdAt: "2026-06-01T11:00:00.000Z" }],
        nextCursor: null,
      },
    ];
    const client = new HttpTaskStoreClient(
      "http://store",
      "tok",
      async (input) => {
        urls.push(input);
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => pages[urls.length - 1],
        };
      },
    );
    const found = await client.listAdvisorySiblingFindings({
      repo: "o/r",
      accountId: "acc1",
      from: "2026-06-01T00:00:00.000Z",
      to: "2026-06-02T00:00:00.000Z",
    });
    expect(found.map((f) => f.id)).toEqual(["a", "b"]);
    expect(urls).toHaveLength(2);
    const first = new URL(urls[0] as string);
    expect(first.pathname).toBe("/review-findings/advisory-siblings");
    expect(Object.fromEntries(first.searchParams)).toEqual({
      repo: "o/r",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-02T00:00:00.000Z",
      accountId: "acc1",
      limit: "500",
    });
    expect(Object.fromEntries(new URL(urls[1] as string).searchParams)).toEqual(
      {
        repo: "o/r",
        since: "2026-06-01T00:00:00.000Z",
        until: "2026-06-02T00:00:00.000Z",
        accountId: "acc1",
        limit: "500",
        cursor: "c2",
      },
    );
  });

  test("getEditedAfterPlanning reads GET /task-summaries/edited-after-planning with repo, range and account", async () => {
    const urls: string[] = [];
    const body = { editedAfterPlanning: 3 };
    const client = new HttpTaskStoreClient(
      "http://store",
      "tok",
      async (input) => {
        urls.push(input);
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => body,
        };
      },
    );
    expect(
      await client.getEditedAfterPlanning({
        repo: "o/r",
        from: "2026-06-01T00:00:00.000Z",
        to: "2026-06-02T00:00:00.000Z",
        accountId: "acc1",
      }),
    ).toEqual(body);
    const url = new URL(urls[0] as string);
    expect(url.pathname).toBe("/task-summaries/edited-after-planning");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      repo: "o/r",
      from: "2026-06-01T00:00:00.000Z",
      to: "2026-06-02T00:00:00.000Z",
      accountId: "acc1",
    });
  });

  test("getEditedAfterPlanning passes planDocumentId to narrow to one plan", async () => {
    const urls: string[] = [];
    const client = new HttpTaskStoreClient(
      "http://store",
      "tok",
      async (input) => {
        urls.push(input);
        return {
          ok: true,
          status: 200,
          text: async () => "",
          json: async () => ({ editedAfterPlanning: 2 }),
        };
      },
    );
    await client.getEditedAfterPlanning({
      planDocumentId: "doc-7",
      from: "2026-06-01T00:00:00.000Z",
      to: "2026-06-02T00:00:00.000Z",
    });
    const url = new URL(urls[0] as string);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      planDocumentId: "doc-7",
      from: "2026-06-01T00:00:00.000Z",
      to: "2026-06-02T00:00:00.000Z",
    });
  });

  test("a non-2xx response throws TaskStoreClientError", async () => {
    const client = new HttpTaskStoreClient("http://store", "tok", async () => ({
      ok: false,
      status: 503,
      text: async () => "down",
      json: async () => ({}),
    }));
    await expect(client.getReadinessSummary()).rejects.toThrow();
  });
});

describe("HttpTaskStoreClient default account", () => {
  const empty =
    (calls: string[]): FetchLike =>
    async (input) => {
      calls.push(input);
      return {
        ok: true,
        status: 200,
        text: async () => "",
        json: async () => ({
          tasks: [],
          prs: [],
          snapshots: [],
          systemCrons: [],
          nextCursor: null,
        }),
      };
    };

  test("sends the configured account when the call names none", async () => {
    const calls: string[] = [];
    const client = new HttpTaskStoreClient(
      "http://store",
      "tok",
      empty(calls),
      "acct-1",
    );
    await client.listTasks({});
    await client.listPrs({});
    await client.listSystemCrons();
    await client.listLatestCoverage({});
    await client.getReadinessSummary();
    expect(calls.length).toBe(5);
    for (const c of calls) {
      expect(new URL(c).searchParams.get("accountId")).toBe("acct-1");
    }
  });

  test("a per-request account wins over the configured one", async () => {
    const calls: string[] = [];
    const client = new HttpTaskStoreClient(
      "http://store",
      "tok",
      empty(calls),
      "acct-1",
    );
    await client.listTasks({ accountId: "acct-2" });
    expect(new URL(calls[0] as string).searchParams.get("accountId")).toBe(
      "acct-2",
    );
  });

  test("with no configured account nothing is added (all accounts)", async () => {
    const calls: string[] = [];
    const client = new HttpTaskStoreClient("http://store", "tok", empty(calls));
    await client.listTasks({});
    expect(new URL(calls[0] as string).searchParams.has("accountId")).toBe(
      false,
    );
  });
});

describe("HttpTaskStoreClient.reviewPassVersions", () => {
  test("reads the review-passes route fresh, account-scoped, and maps pluginVersion", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetch: FetchLike = async (input, init) => {
      seen.push({
        url: input,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return {
        ok: true,
        status: 200,
        text: async () => "",
        json: async () => ({
          passes: [
            { passKey: "p1", pluginVersion: "1.2.3", outcome: "x" },
            { passKey: "p2" },
          ],
        }),
      };
    };
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    const out = await client.reviewPassVersions({
      prRecordId: "pr/1",
      accountId: "acc",
    });
    expect(out).toEqual([
      { passKey: "p1", pluginVersion: "1.2.3" },
      { passKey: "p2", pluginVersion: null },
    ]);
    const url = new URL(seen[0]?.url as string);
    expect(url.pathname).toBe("/prs/pr%2F1/review-passes");
    expect(url.searchParams.get("accountId")).toBe("acc");
    expect(seen[0]?.headers["Cache-Control"]).toBe("no-cache");
  });
});

// ─── Block-episode reads (Quality tab: blocked work) ─────────────────────────

function recordingFetch(body: (url: URL) => unknown) {
  const calls: URL[] = [];
  const headers: Array<Record<string, string>> = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    calls.push(url);
    headers.push((init?.headers ?? {}) as Record<string, string>);
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => body(url),
    };
  };
  return { fetch, calls, headers };
}

describe("HttpTaskStoreClient block reads", () => {
  test("listBlockEpisodePages follows nextCursor to the end, uncached", async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: `e${i}` }));
    const { fetch, calls, headers } = recordingFetch((url) => {
      const start = Number(url.searchParams.get("cursor") ?? "0");
      const end = start + 2;
      return {
        episodes: rows.slice(start, end),
        nextCursor: end < rows.length ? String(end) : null,
      };
    });
    const got: string[] = [];
    for await (const page of storeClient(fetch).listBlockEpisodePages({
      accountId: "acct_1",
      repo: "org/a",
      subjectKind: "task",
      reasonCode: "unclassified",
      from: "2026-06-01T07:00:00.000Z",
      to: "2026-06-08T06:59:59.999Z",
    })) {
      got.push(...page.map((e) => e.id));
    }
    expect(got).toEqual(["e0", "e1", "e2", "e3", "e4"]);
    expect(calls).toHaveLength(3);
    for (const url of calls) {
      expect(url.pathname).toBe("/block-episodes");
      expect(Object.fromEntries(url.searchParams)).toMatchObject({
        accountId: "acct_1",
        repo: "org/a",
        subjectKind: "task",
        reasonCode: "unclassified",
        from: "2026-06-01T07:00:00.000Z",
        to: "2026-06-08T06:59:59.999Z",
        limit: "500",
      });
    }
    expect(headers[0]?.["Cache-Control"]).toBe("no-cache");
  });

  test("listBlockEpisodePages reads each repo of a multi-repo scope", async () => {
    const { fetch, calls } = recordingFetch((url) => ({
      episodes: [{ id: url.searchParams.get("repo") }],
      nextCursor: null,
    }));
    const got: string[] = [];
    for await (const page of storeClient(fetch).listBlockEpisodePages({
      repo: ["org/a", "org/b"],
    })) {
      got.push(...page.map((e) => e.id));
    }
    expect(got).toEqual(["org/a", "org/b"]);
    expect(calls.map((u) => u.searchParams.getAll("repo"))).toEqual([
      ["org/a"],
      ["org/b"],
    ]);
  });

  test("getBlockSummary repeats repo and sends account, subject kind and range", async () => {
    const { fetch, calls } = recordingFetch(() => ({}));
    await storeClient(fetch).getBlockSummary({
      accountId: "acct_1",
      repo: ["org/a", "org/b"],
      subjectKind: "pull_request",
      from: "2026-06-01T07:00:00.000Z",
      to: "2026-06-08T06:59:59.999Z",
    });
    expect(calls[0]?.pathname).toBe("/block-episodes/summary");
    expect(calls[0]?.searchParams.get("from")).toBe("2026-06-01T07:00:00.000Z");
    expect(calls[0]?.searchParams.get("to")).toBe("2026-06-08T06:59:59.999Z");
    expect(calls[0]?.searchParams.getAll("repo")).toEqual(["org/a", "org/b"]);
    expect(calls[0]?.searchParams.get("accountId")).toBe("acct_1");
    expect(calls[0]?.searchParams.get("subjectKind")).toBe("pull_request");
  });

  test("getWaitingOnDependencyCount reads the blocked-now waiting split", async () => {
    const { fetch, calls } = recordingFetch(() => ({
      waiting: {
        byState: [
          { key: "waiting_on_person", count: 9 },
          { key: "waiting_on_dependency", count: 4 },
        ],
      },
    }));
    const got = await storeClient(fetch).getWaitingOnDependencyCount({
      accountId: "acct_1",
      repo: ["org/a"],
    });
    expect(got).toBe(4);
    expect(calls[0]?.pathname).toBe("/blocked-summary");
    expect(calls[0]?.searchParams.getAll("repo")).toEqual(["org/a"]);
    expect(calls[0]?.searchParams.get("accountId")).toBe("acct_1");
    expect(calls[0]?.searchParams.get("limit")).toBe("1");
  });

  test("an empty repo scope reads nothing", async () => {
    const { fetch, calls } = recordingFetch(() => ({}));
    const c = storeClient(fetch);
    expect((await c.getBlockSummary({ repo: [] })).byCategory).toEqual([]);
    expect(await c.getWaitingOnDependencyCount({ repo: [] })).toBe(0);
    for await (const _ of c.listBlockEpisodePages({ repo: [] })) {
      throw new Error("no page expected");
    }
    expect(calls).toHaveLength(0);
  });
});
