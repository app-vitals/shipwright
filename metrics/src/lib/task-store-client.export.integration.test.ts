/**
 * lib/task-store-client.export.integration.test.ts
 * Integration: the page-at-a-time export reader against recorded pages
 * (fixtures/task-store/export-tasks-pages.json) replayed through an injected
 * FetchLike.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  EXPORT_PR_FIELDS,
  EXPORT_TASK_FIELDS,
  type FetchLike,
  HttpTaskStoreClient,
  TASK_RECORD_FIELDS,
} from "./task-store-client.ts";

const pages: Record<string, unknown> = JSON.parse(
  readFileSync(
    new URL("../fixtures/task-store/export-tasks-pages.json", import.meta.url)
      .pathname,
    "utf-8",
  ),
);

const prPages: Record<string, unknown> = JSON.parse(
  readFileSync(
    new URL("../fixtures/task-store/export-prs-pages.json", import.meta.url)
      .pathname,
    "utf-8",
  ),
);

const findingPages: Record<string, unknown> = JSON.parse(
  readFileSync(
    new URL(
      "../fixtures/task-store/export-review-findings-pages.json",
      import.meta.url,
    ).pathname,
    "utf-8",
  ),
);

function pagedFetch(source: Record<string, unknown> = pages) {
  const calls: { url: string; headers?: Record<string, string> }[] = [];
  const fetch: FetchLike = async (input, init) => {
    calls.push({ url: input, headers: init?.headers });
    const cursor = new URL(input).searchParams.get("cursor") ?? "first";
    const body = source[cursor];
    return {
      ok: body !== undefined,
      status: body !== undefined ? 200 : 404,
      text: async () => "missing page",
      json: async () => body,
    };
  };
  return { fetch, calls };
}

describe("HttpTaskStoreClient.exportTasks", () => {
  test("spans several pages and returns every row exactly once, in order", async () => {
    const { fetch, calls } = pagedFetch();
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    const ids: string[] = [];
    for await (const t of client.exportTasks()) ids.push(t.id);
    expect(ids).toEqual(["T-1", "T-2", "T-3", "T-4", "T-5"]);
    expect(calls).toHaveLength(3);
  });

  test("requests the export field list (with title) and bypasses caches", async () => {
    const { fetch, calls } = pagedFetch();
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    for await (const _ of client.exportTaskPages()) {
      // drain
    }
    const first = new URL(calls[0]?.url ?? "");
    expect(first.searchParams.get("fields")).toBe(EXPORT_TASK_FIELDS.join(","));
    expect(calls[0]?.headers?.["Cache-Control"]).toBe("no-cache");
    expect(calls[0]?.headers?.Authorization).toBe("Bearer tok");
    expect(calls[1] && new URL(calls[1].url).searchParams.get("cursor")).toBe(
      "c1",
    );
  });

  test("dashboard projection does not grow a title field", () => {
    expect(EXPORT_TASK_FIELDS).toContain("title");
    expect((TASK_RECORD_FIELDS as string[]).includes("title")).toBe(false);
  });

  test("a failing page throws a typed error after earlier pages were yielded", async () => {
    const { fetch } = pagedFetch();
    const broken: FetchLike = (input, init) =>
      new URL(input).searchParams.get("cursor") === "c2"
        ? Promise.resolve({
            ok: false,
            status: 500,
            text: async () => "down",
            json: async () => ({}),
          })
        : fetch(input, init);
    const client = new HttpTaskStoreClient("http://store", "tok", broken);
    const seen: string[] = [];
    let err: unknown;
    try {
      for await (const t of client.exportTasks()) seen.push(t.id);
    } catch (e) {
      err = e;
    }
    expect(seen).toEqual(["T-1", "T-2", "T-3", "T-4"]);
    expect((err as Error).message).toContain("[500]");
  });
});

describe("HttpTaskStoreClient.exportPrPages", () => {
  test("spans several pages and yields every PR exactly once, in order", async () => {
    const { fetch, calls } = pagedFetch(prPages);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    const ids: string[] = [];
    let pageCount = 0;
    for await (const page of client.exportPrPages({ accountId: "a1" })) {
      pageCount++;
      for (const p of page) ids.push(p.id);
    }
    expect(ids).toEqual(["p1", "p2", "p3", "p4", "p5"]);
    expect(pageCount).toBe(3);
    expect(calls).toHaveLength(3);
  });

  test("requests the PR export field list, the account and bypasses caches", async () => {
    const { fetch, calls } = pagedFetch(prPages);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    for await (const _ of client.exportPrPages({
      accountId: "a1",
      updatedSince: "2026-06-01T00:00:00.000Z",
    })) {
      // drain
    }
    const first = new URL(calls[0]?.url ?? "");
    expect(first.pathname).toBe("/prs");
    expect(first.searchParams.get("fields")).toBe(EXPORT_PR_FIELDS.join(","));
    expect(first.searchParams.get("accountId")).toBe("a1");
    expect(first.searchParams.get("updatedSince")).toBe(
      "2026-06-01T00:00:00.000Z",
    );
    expect(calls[0]?.headers?.["Cache-Control"]).toBe("no-cache");
    expect(calls[1] && new URL(calls[1].url).searchParams.get("cursor")).toBe(
      "c1",
    );
  });

  test("the export field list adds title and the commit counts", () => {
    for (const f of ["title", "commitsAtOpen", "commitsAtMerge"]) {
      expect(EXPORT_PR_FIELDS as string[]).toContain(f);
    }
  });
});

describe("HttpTaskStoreClient.exportReviewFindingPages", () => {
  test("spans several pages and yields every finding exactly once, in order", async () => {
    const { fetch, calls } = pagedFetch(findingPages);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    const ids: string[] = [];
    let pageCount = 0;
    for await (const page of client.exportReviewFindingPages({
      accountId: "a1",
    })) {
      pageCount++;
      for (const f of page) ids.push(f.id);
    }
    expect(ids).toEqual(["f1", "f2", "f3", "f4", "f5"]);
    expect(pageCount).toBe(3);
    expect(calls).toHaveLength(3);
  });

  test("requests /review-findings with limit, window, account, cursor and no-cache", async () => {
    const { fetch, calls } = pagedFetch(findingPages);
    const client = new HttpTaskStoreClient("http://store", "tok", fetch);
    for await (const _ of client.exportReviewFindingPages({
      accountId: "a1",
      repo: "org/alpha",
      from: "2026-06-01T00:00:00.000Z",
      to: "2026-06-08T00:00:00.000Z",
    })) {
      // drain
    }
    const first = new URL(calls[0]?.url ?? "");
    expect(first.pathname).toBe("/review-findings");
    expect(first.searchParams.get("limit")).toBe("500");
    expect(first.searchParams.get("accountId")).toBe("a1");
    expect(first.searchParams.get("repo")).toBe("org/alpha");
    expect(first.searchParams.get("from")).toBe("2026-06-01T00:00:00.000Z");
    expect(first.searchParams.get("to")).toBe("2026-06-08T00:00:00.000Z");
    expect(first.searchParams.has("cursor")).toBe(false);
    expect(calls[0]?.headers?.["Cache-Control"]).toBe("no-cache");
    expect(calls[1] && new URL(calls[1].url).searchParams.get("cursor")).toBe(
      "c1",
    );
  });
});
