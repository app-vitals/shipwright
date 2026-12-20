/**
 * metrics/src/lib/task-store-client.fields.unit.test.ts
 * Unit: every paginated window read requests exactly the keys of its record
 * type via `fields`, at limit=1000. The key lists are type-enforced (a field
 * added to TaskRecord/PrRecord without being listed fails the typecheck), and
 * the runtime assertions below pin the wire format.
 */

import { describe, expect, test } from "bun:test";
import {
  type FetchLike,
  HttpTaskStoreClient,
  PAGE_LIMIT,
  PR_RECORD_FIELDS,
  type PrRecord,
  QUALITY_PR_FIELDS,
  TASK_RECORD_FIELDS,
  type TaskRecord,
} from "./task-store-client.ts";

// Compile-time exhaustiveness: the field lists contain every record key, no
// more, no fewer.
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const taskExhaustive: Equal<
  (typeof TASK_RECORD_FIELDS)[number],
  keyof TaskRecord
> = true;
const prExhaustive: Equal<(typeof PR_RECORD_FIELDS)[number], keyof PrRecord> =
  true;

function capture(): { fetch: FetchLike; urls: URL[] } {
  const urls: URL[] = [];
  const fetch: FetchLike = async (input) => {
    urls.push(new URL(input));
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => ({ tasks: [], prs: [], nextCursor: null }),
    };
  };
  return { fetch, urls };
}

const csv = (list: readonly string[]) => list.join(",");

describe("window reads request projected 1000-row pages", () => {
  test("field lists are exhaustive over the record types", () => {
    expect(taskExhaustive).toBe(true);
    expect(prExhaustive).toBe(true);
    expect(new Set(TASK_RECORD_FIELDS).size).toBe(TASK_RECORD_FIELDS.length);
    expect(new Set(PR_RECORD_FIELDS).size).toBe(PR_RECORD_FIELDS.length);
    expect(TASK_RECORD_FIELDS).toContain("completedAt");
    expect(PR_RECORD_FIELDS).toContain("mergedAt");
    expect(PAGE_LIMIT).toBe(1000);
  });

  test("listTasks", async () => {
    const { fetch, urls } = capture();
    await new HttpTaskStoreClient("http://s", "t", fetch).listTasks({});
    expect(urls[0].pathname).toBe("/tasks");
    expect(urls[0].searchParams.get("fields")).toBe(csv(TASK_RECORD_FIELDS));
    expect(urls[0].searchParams.get("limit")).toBe("1000");
  });

  test("listPrs", async () => {
    const { fetch, urls } = capture();
    await new HttpTaskStoreClient("http://s", "t", fetch).listPrs({});
    expect(urls[0].pathname).toBe("/prs");
    expect(urls[0].searchParams.get("fields")).toBe(csv(PR_RECORD_FIELDS));
    expect(urls[0].searchParams.get("limit")).toBe("1000");
  });

  test("listCronTasks", async () => {
    const { fetch, urls } = capture();
    await new HttpTaskStoreClient("http://s", "t", fetch).listCronTasks({
      originRef: "c",
      createdFrom: "2026-01-01T00:00:00.000Z",
      createdTo: "2026-02-01T00:00:00.000Z",
    });
    expect(urls[0].searchParams.get("fields")).toBe(csv(TASK_RECORD_FIELDS));
    expect(urls[0].searchParams.get("limit")).toBe("1000");
  });

  test("listPrsUpdatedSince", async () => {
    const { fetch, urls } = capture();
    await new HttpTaskStoreClient("http://s", "t", fetch).listPrsUpdatedSince(
      "2026-01-01T00:00:00.000Z",
    );
    expect(urls[0].searchParams.get("fields")).toBe(csv(PR_RECORD_FIELDS));
    expect(urls[0].searchParams.get("limit")).toBe("1000");
  });

  test("listQualityPrs: quality fields, plus extraFields when given", async () => {
    const { fetch, urls } = capture();
    const client = new HttpTaskStoreClient("http://s", "t", fetch);
    const win = {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
    };
    await client.listQualityPrs(win);
    await client.listQualityPrs({
      ...win,
      extraFields: ["accountId", "title", "verdictMissedParts"],
    });
    expect(urls[0].pathname).toBe("/prs");
    expect(urls[0].searchParams.get("fields")).toBe(csv(QUALITY_PR_FIELDS));
    expect(urls[1].searchParams.get("fields")).toBe(
      csv([...QUALITY_PR_FIELDS, "accountId", "title", "verdictMissedParts"]),
    );
    for (const u of urls) expect(u.searchParams.get("limit")).toBe("1000");
  });

  test("coverage reads are not projected", async () => {
    const { fetch, urls } = capture();
    const client = new HttpTaskStoreClient("http://s", "t", fetch);
    await client.listCoverageHistory({});
    await client.listLatestCoverage({});
    for (const u of urls) expect(u.searchParams.has("fields")).toBe(false);
  });
});
