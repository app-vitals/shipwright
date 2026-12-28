/**
 * task-store/src/human-friction.smoke.test.ts
 *
 * HTTP-contract smoke tests for the human-friction fields on PATCH /prs/:id
 * and the PR response (quality recording 6.3): in-process via app.request()
 * against a stub service.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import { buildTaskStoreSpec } from "./generate-spec.ts";
import type { PullRequestServiceLike } from "./pull-request-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const HEADERS = {
  Authorization: "Bearer admin-token",
  "Content-Type": "application/json",
};

const tokenService = {
  async validate(raw: string) {
    return raw === "admin-token" ? { id: "tok-1", agentId: null } : null;
  },
} as unknown as TokenServiceLike;

type Row = Record<string, unknown>;

const NULLS = {
  humanReviewComments: null,
  humanChangeRequests: null,
  approvalsDismissed: null,
  humanFrictionRecordedAt: null,
};

const FULL = {
  humanReviewComments: 4,
  humanChangeRequests: 1,
  approvalsDismissed: 0,
  humanFrictionRecordedAt: "2026-12-12T10:00:00.000Z",
};

function makeApp(updates: Row[] = [], row: Row = {}) {
  const base = {
    id: "p1",
    accountId: "acct",
    repo: "org/r",
    prNumber: 7,
    state: "open",
    reviewState: "pending",
    ...NULLS,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    findings: [],
    events: [],
    ...row,
  };
  const prService = {
    async get() {
      return base;
    },
    async update(_p: Principal, _id: string, data: Row) {
      updates.push(data);
      return { ...base, ...data };
    },
  } as unknown as PullRequestServiceLike;
  return createTaskStoreApp({
    taskService: {} as TaskServiceLike,
    tokenService,
    pullRequestService: prService,
    sessionService: {} as SessionServiceLike,
  });
}

const patch = (app: ReturnType<typeof makeApp>, body: unknown) =>
  app.request("/prs/p1", {
    method: "PATCH",
    headers: HEADERS,
    body: JSON.stringify(body),
  });

describe("human-friction fields (smoke)", () => {
  it("PATCH accepts all four together and echoes them in the response", async () => {
    const updates: Row[] = [];
    const res = await patch(makeApp(updates), FULL);
    expect(res.status).toBe(200);
    expect(updates).toEqual([FULL]);
    expect(await res.json()).toMatchObject(FULL);
  });

  it("PATCH with some-but-not-all of the four is 400 and writes nothing", async () => {
    const updates: Row[] = [];
    const app = makeApp(updates);
    for (const key of Object.keys(FULL)) {
      const res = await patch(app, {
        [key]: (FULL as Record<string, unknown>)[key],
      });
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain("together");
    }
    const { humanFrictionRecordedAt: _t, ...countsOnly } = FULL;
    expect((await patch(app, countsOnly)).status).toBe(400);
    expect(updates).toEqual([]);
  });

  it("PATCH rejects an invalid count or time with 400", async () => {
    const updates: Row[] = [];
    const app = makeApp(updates);
    expect(
      (await patch(app, { ...FULL, humanReviewComments: -1 })).status,
    ).toBe(400);
    expect(
      (await patch(app, { ...FULL, humanFrictionRecordedAt: "soon" })).status,
    ).toBe(400);
    expect(updates).toEqual([]);
  });

  it("PATCH of other fields leaves the friction fields out of the write", async () => {
    const updates: Row[] = [];
    const res = await patch(makeApp(updates), { state: "merged" });
    expect(res.status).toBe(200);
    expect(updates).toEqual([{ state: "merged" }]);
  });

  it("PATCH with explicit nulls strips them from the write", async () => {
    const updates: Row[] = [];
    const res = await patch(makeApp(updates), { state: "merged", ...NULLS });
    expect(res.status).toBe(200);
    expect(updates).toEqual([{ state: "merged" }]);
  });

  it("PATCH with only null friction fields is 400 (nothing writable) and writes nothing", async () => {
    const updates: Row[] = [];
    const res = await patch(makeApp(updates), NULLS);
    expect(res.status).toBe(400);
    expect(updates).toEqual([]);
  });

  it("GET /prs/:id reads all four as null (never 0) when none were recorded", async () => {
    const res = await makeApp().request("/prs/p1", { headers: HEADERS });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Row;
    for (const key of Object.keys(FULL)) expect(body[key]).toBeNull();
  });

  it("the OpenAPI PullRequest response schema declares the four fields", () => {
    const spec = JSON.stringify(buildTaskStoreSpec());
    for (const key of Object.keys(FULL)) expect(spec).toContain(key);
  });
});
