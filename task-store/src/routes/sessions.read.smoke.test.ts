/**
 * task-store/src/routes/sessions.read.smoke.test.ts
 *
 * Smoke test for the GET /sessions/{slug} response shape: the additive
 * `taskCounts` and `prs` (merged-only verdict) fields pass through the route
 * and match the OpenAPI schema; the list route does not carry them.
 */

import { describe, expect, it } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { SessionSchema } from "../openapi-schemas.ts";
import type {
  SessionListItem,
  SessionServiceLike,
} from "../session-service.ts";
import { createSessionsRoutes } from "./sessions.ts";

const ITEM: SessionListItem = {
  slug: "s",
  accountId: "default",
  title: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  archivedAt: null,
  archivedBy: null,
  owner: null,
  ownerId: null,
  ownerType: null,
  homeRepo: null,
  documents: [],
  state: "active",
  waitingSince: null,
  lastActivityAt: null,
  counts: { total: 3, open: 2, closed: 1 },
  agentIds: [],
  repos: ["org/repo"],
  waitingTasks: [],
  archived: false,
  totalHours: 0,
  distinctLayers: 0,
  taskCounts: { pending: 2, done: 1 },
  prs: [
    {
      repo: "org/repo",
      prNumber: 1,
      state: "merged",
      perfectPr: "perfect",
      strictPerfect: true,
      missedParts: [],
    },
    {
      repo: "org/repo",
      prNumber: 2,
      state: "open",
      perfectPr: null,
      strictPerfect: null,
      missedParts: [],
    },
  ],
} as SessionListItem;

function parentApp() {
  const service = {
    async get() {
      return ITEM;
    },
    async list() {
      const { taskCounts: _t, prs: _p, ...listItem } = ITEM;
      return { sessions: [listItem], total: 1, limit: 50, nextCursor: null };
    },
  } as unknown as SessionServiceLike;
  const parent = new OpenAPIHono<TaskStoreAuthEnv>();
  parent.use("*", async (c, next) => {
    c.set("agentId", null);
    c.set("repos", null);
    c.set("accountId", "default");
    c.set("scopeDegraded", false);
    await next();
  });
  parent.route("/", createSessionsRoutes(service));
  return parent;
}

describe("GET /sessions/{slug} read shape (smoke)", () => {
  it("carries taskCounts and the per-PR verdict, valid against SessionSchema", async () => {
    const res = await parentApp().request("/s");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.taskCounts).toEqual({ pending: 2, done: 1 });
    expect(body.prs[0]).toMatchObject({
      perfectPr: "perfect",
      strictPerfect: true,
      missedParts: [],
    });
    expect(body.prs[1]).toMatchObject({
      perfectPr: null,
      strictPerfect: null,
      missedParts: [],
    });
    expect(SessionSchema.safeParse(body).success).toBe(true);
  });

  it("leaves the list items without the single-read fields", async () => {
    const res = await parentApp().request("/?state=all");
    const body = await res.json();
    expect(body.sessions[0].taskCounts).toBeUndefined();
    expect(body.sessions[0].prs).toBeUndefined();
  });
});
