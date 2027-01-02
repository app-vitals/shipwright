/**
 * metrics/src/lib/task-store-client.blocks.unit.test.ts
 * Unit: the HttpTaskStoreClient block-episode reads — every page is followed,
 * and the account, repo and subject kind are sent to the store. Injected fetch.
 */

import { describe, expect, test } from "bun:test";
import { type FetchLike, HttpTaskStoreClient } from "./task-store-client.ts";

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

const client = (fetch: FetchLike) =>
  new HttpTaskStoreClient("http://store", "tok", fetch);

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
    for await (const page of client(fetch).listBlockEpisodePages({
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
    for await (const page of client(fetch).listBlockEpisodePages({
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

  test("getBlockSummary repeats repo and sends account and subject kind", async () => {
    const { fetch, calls } = recordingFetch(() => ({}));
    await client(fetch).getBlockSummary({
      accountId: "acct_1",
      repo: ["org/a", "org/b"],
      subjectKind: "pull_request",
    });
    expect(calls[0]?.pathname).toBe("/block-episodes/summary");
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
    const got = await client(fetch).getWaitingOnDependencyCount({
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
    const c = client(fetch);
    expect((await c.getBlockSummary({ repo: [] })).byCategory).toEqual([]);
    expect(await c.getWaitingOnDependencyCount({ repo: [] })).toBe(0);
    for await (const _ of c.listBlockEpisodePages({ repo: [] })) {
      throw new Error("no page expected");
    }
    expect(calls).toHaveLength(0);
  });
});
