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

  // Retired: "listStagePrs drops PRs merged (or created) outside the window"
  // tested the local prAnchor re-filter; the store applies the anchor range.
  test("listStagePrs sends the window as anchorFrom/anchorTo and repeated repos", async () => {
    const { fetch, urls } = capture({
      prs: [{ id: "p2", repo: "o/r" }],
      nextCursor: null,
    });
    const prs = await new HttpTaskStoreClient(
      "http://s",
      "t",
      fetch,
    ).listStagePrs({ from: FROM, to: TO, repo: ["o/r", "o/s"] });
    expect(prs.map((p) => p.id)).toEqual(["p2"]);
    const q = urls[0].searchParams;
    expect(urls[0].pathname).toBe("/prs");
    expect(q.get("anchorFrom")).toBe(FROM);
    expect(q.get("anchorTo")).toBe(TO);
    expect(q.getAll("repo")).toEqual(["o/r", "o/s"]);
    expect(q.get("fields")).toBe(STAGE_PR_FIELDS.join(","));
  });

  test("listStageTasks sends repeated repo params", async () => {
    const { fetch, urls } = capture();
    await new HttpTaskStoreClient("http://s", "t", fetch).listStageTasks({
      from: FROM,
      to: TO,
      repo: ["o/r", "o/s"],
    });
    expect(urls[0].searchParams.getAll("repo")).toEqual(["o/r", "o/s"]);
  });

  test("an empty repo list returns [] and makes no request", async () => {
    const { fetch, urls } = capture();
    const client = new HttpTaskStoreClient("http://s", "t", fetch);
    expect(
      await client.listStageTasks({ from: FROM, to: TO, repo: [] }),
    ).toEqual([]);
    expect(
      await client.listStagePrs({ from: FROM, to: TO, repo: [] }),
    ).toEqual([]);
    expect(
      await client.listQualityPrs({ from: FROM, to: TO, repo: [] }),
    ).toEqual([]);
    expect(
      await client.listPlanTasks({ from: FROM, to: TO, repo: [] }),
    ).toEqual([]);
    expect(urls).toHaveLength(0);
  });

  test("listPlanTasks sends the window as anchorFrom/anchorTo, not updatedSince", async () => {
    const { fetch, urls } = capture();
    await new HttpTaskStoreClient("http://s", "t", fetch).listPlanTasks({
      from: FROM,
      to: TO,
    });
    const q = urls[0].searchParams;
    expect(urls[0].pathname).toBe("/tasks");
    expect(q.get("anchorFrom")).toBe(FROM);
    expect(q.get("anchorTo")).toBe(TO);
    expect(q.has("updatedSince")).toBe(false);
  });

  test("listPlanTasks sends repeated repo params", async () => {
    const { fetch, urls } = capture();
    await new HttpTaskStoreClient("http://s", "t", fetch).listPlanTasks({
      from: FROM,
      to: TO,
      repo: ["o/r", "o/s"],
    });
    expect(urls[0].searchParams.getAll("repo")).toEqual(["o/r", "o/s"]);
  });

  // Retired: "listQualityPrs drops PRs whose quality anchor is outside the
  // window" tested the local qualityPrAnchor/inWindow re-filter; the store
  // applies the verdict-anchor window (verdictFrom/verdictTo) itself.
  test("listQualityPrs sends the window as verdictFrom/verdictTo and returns rows as served", async () => {
    const rows = [
      { id: "a", repo: "o/r", verdictOutcome: "perfect" },
      { id: "b", repo: "o/r", verdictOutcome: "missed" },
    ];
    const { fetch, urls } = capture({ prs: rows, nextCursor: null });
    const prs = await new HttpTaskStoreClient(
      "http://s",
      "t",
      fetch,
    ).listQualityPrs({ from: FROM, to: TO, repo: ["o/r", "o/s"] });
    const q = urls[0].searchParams;
    expect(urls[0].pathname).toBe("/prs");
    expect(q.get("verdictFrom")).toBe(FROM);
    expect(q.get("verdictTo")).toBe(TO);
    expect(q.has("updatedSince")).toBe(false);
    expect(q.getAll("repo")).toEqual(["o/r", "o/s"]);
    expect(prs.map((p) => p.id)).toEqual(["a", "b"]);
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
