/**
 * metrics/src/lib/task-store-client.stages.unit.test.ts
 * Unit: the live HTTP stage reads (listStageTasks, listStagePrs, listSpecs)
 * send the right query to the task store and apply the client-side window
 * filter. A capturing FetchLike stands in for the network.
 */

import { describe, expect, test } from "bun:test";
import {
  type FetchLike,
  HttpTaskStoreClient,
  STAGE_PR_FIELDS,
  STAGE_TASK_FIELDS,
} from "./task-store-client.ts";

const FROM = "2026-11-11T00:00:00.000Z";
const TO = "2026-11-18T00:00:00.000Z";

function capture(body: unknown = { tasks: [], prs: [], nextCursor: null }): {
  fetch: FetchLike;
  urls: URL[];
} {
  const urls: URL[] = [];
  const fetch: FetchLike = async (input) => {
    urls.push(new URL(input));
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => body,
    };
  };
  return { fetch, urls };
}

describe("HttpTaskStoreClient stage reads", () => {
  test("listStageTasks asks for dev tasks created in the window, projected", async () => {
    const { fetch, urls } = capture();
    await new HttpTaskStoreClient("http://s", "t", fetch).listStageTasks({
      from: FROM,
      to: TO,
      accountId: "acc-b",
    });
    expect(urls).toHaveLength(1);
    const q = urls[0].searchParams;
    expect(urls[0].pathname).toBe("/tasks");
    expect(q.get("kind")).toBe("dev");
    expect(q.get("createdFrom")).toBe(FROM);
    expect(q.get("createdTo")).toBe(TO);
    expect(q.get("accountId")).toBe("acc-b");
    expect(q.get("fields")).toBe(STAGE_TASK_FIELDS.join(","));
    expect(q.get("limit")).toBe("1000");
  });

  test("listStagePrs drops PRs merged (or created) outside the window", async () => {
    const pr = (id: string, createdAt: string, mergedAt: string | null) => ({
      id,
      repo: "o/r",
      prNumber: Number(id.slice(1)),
      state: mergedAt ? "merged" : "open",
      createdAt,
      mergedAt,
    });
    const { fetch, urls } = capture({
      prs: [
        // merged before `from`: dropped even though updatedSince let it through
        pr("p1", "2026-11-01T00:00:00.000Z", "2026-11-05T00:00:00.000Z"),
        // merged in the window
        pr("p2", "2026-11-01T00:00:00.000Z", "2026-11-12T00:00:00.000Z"),
        // open, created in the window
        pr("p3", "2026-11-13T00:00:00.000Z", null),
        // merged after `to`
        pr("p4", "2026-11-13T00:00:00.000Z", "2026-11-20T00:00:00.000Z"),
      ],
      nextCursor: null,
    });
    const prs = await new HttpTaskStoreClient(
      "http://s",
      "t",
      fetch,
    ).listStagePrs({ from: FROM, to: TO });
    expect(prs.map((p) => p.id)).toEqual(["p2", "p3"]);
    expect(urls[0].pathname).toBe("/prs");
    expect(urls[0].searchParams.get("updatedSince")).toBe(FROM);
    expect(urls[0].searchParams.get("fields")).toBe(STAGE_PR_FIELDS.join(","));
  });

  test("listSpecs reads /documents?kind=spec, scoped to the account", async () => {
    const { fetch, urls } = capture({
      documents: [{ id: "d1", createdAt: FROM }],
    });
    const specs = await new HttpTaskStoreClient(
      "http://s",
      "t",
      fetch,
    ).listSpecs({ accountId: "acc-a" });
    expect(specs).toEqual([{ id: "d1", createdAt: FROM }]);
    expect(urls[0].pathname).toBe("/documents");
    expect(urls[0].searchParams.get("kind")).toBe("spec");
    expect(urls[0].searchParams.get("accountId")).toBe("acc-a");
  });
});
