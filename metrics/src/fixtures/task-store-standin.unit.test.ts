import { afterAll, describe, expect, test } from "bun:test";
import { HttpTaskStoreClient } from "../lib/task-store-client.ts";
import {
  generateDataset,
  STANDIN_DAYS,
  STANDIN_PR_COUNT,
  STANDIN_TASK_COUNT,
  serializeDataset,
  startTaskStoreStandIn,
} from "./task-store-standin.ts";

const ANCHOR = "2026-06-10T12:00:00.000Z";

describe("stand-in data set", () => {
  test("is byte-identical across two runs with the same seed", () => {
    const a = serializeDataset(generateDataset(7, ANCHOR));
    const b = serializeDataset(generateDataset(7, ANCHOR));
    expect(a).toBe(b);
  });

  test("differs for a different seed", () => {
    expect(serializeDataset(generateDataset(7, ANCHOR))).not.toBe(
      serializeDataset(generateDataset(8, ANCHOR)),
    );
  });

  test("has 4,000 tasks and 11,000 PRs spread across 90 days", () => {
    const d = generateDataset(7, ANCHOR);
    expect(d.tasks).toHaveLength(STANDIN_TASK_COUNT);
    expect(d.prs).toHaveLength(STANDIN_PR_COUNT);
    expect(STANDIN_TASK_COUNT).toBe(4000);
    expect(STANDIN_PR_COUNT).toBe(11000);
    const lo = new Date(ANCHOR).getTime() - STANDIN_DAYS * 86_400_000;
    for (const rows of [d.tasks, d.prs]) {
      const first = new Date(rows[0].createdAt as string).getTime();
      const last = new Date(
        rows[rows.length - 1].createdAt as string,
      ).getTime();
      expect(first).toBeGreaterThanOrEqual(lo);
      expect(last).toBeLessThanOrEqual(new Date(ANCHOR).getTime());
      expect(last - first).toBeGreaterThan(88 * 86_400_000);
    }
  });
});

describe("stand-in server", () => {
  const standIn = startTaskStoreStandIn({ seed: 7, anchor: ANCHOR });
  afterAll(() => standIn.stop());
  const client = new HttpTaskStoreClient(standIn.url, standIn.token);

  test("the real client walks every page: 4 task pages, 11 PR pages", async () => {
    standIn.resetRequestCounts();
    const tasks = await client.listTasks({});
    const prs = await client.listPrs({});
    expect(tasks).toHaveLength(STANDIN_TASK_COUNT);
    expect(prs).toHaveLength(STANDIN_PR_COUNT);
    expect(standIn.requestCounts()).toEqual({ tasks: 4, prs: 11, total: 15 });
  });

  test("projects to id plus the requested fields", async () => {
    const res = await fetch(`${standIn.url}/prs?fields=repo&limit=2`, {
      headers: { Authorization: `Bearer ${standIn.token}` },
    });
    const body = (await res.json()) as { prs: Record<string, unknown>[] };
    expect(Object.keys(body.prs[0]).sort()).toEqual(["id", "repo"]);
  });

  test("rejects limit > 50 without fields, and limit > 1000 with them", async () => {
    const h = { Authorization: `Bearer ${standIn.token}` };
    expect(
      (await fetch(`${standIn.url}/tasks?limit=1000`, { headers: h })).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${standIn.url}/tasks?fields=repo&limit=1001`, {
          headers: h,
        })
      ).status,
    ).toBe(400);
  });

  test("requires the bearer token", async () => {
    expect((await fetch(`${standIn.url}/tasks`)).status).toBe(401);
  });
});
