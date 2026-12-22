/**
 * task-store/src/routes/prs.openapi.smoke.test.ts
 *
 * Verifies that prs.ts has been migrated to OpenAPIHono.
 * The key assertion: createPrsRoutes must return an OpenAPIHono instance.
 *
 * All behavioural correctness is covered by prs.smoke.test.ts — this file
 * focuses on the structural migration contract.
 */

import { describe, expect, it } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import {
  assertCanAccessPullRequest,
  type Principal,
  SYSTEM_PRINCIPAL,
} from "../access-policy.ts";
import type { TaskStoreAuthEnv } from "../auth.ts";
import { ApiError, ConflictError, NotFoundError } from "../errors.ts";
import type { PullRequest } from "../index.ts";
import type {
  CensusEntryInput,
  ClaimInput,
  ClaimNextInput,
  PullRequestListFilters,
  PullRequestListResult,
  PullRequestServiceLike,
} from "../pull-request-service.ts";
import { resolveClaimInput } from "../pull-request-service.ts";
import { createPrsRoutes } from "./prs.ts";

// ─── Minimal fake PR service ──────────────────────────────────────────────────

function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    id: "pr-1",
    repo: "org/repo",
    prNumber: 42,
    staged: false,
    state: "open",
    reviewState: "pending",
    commitSha: null,
    patchCycles: 0,
    reviewCycles: 0,
    agentId: null,
    reviewedAt: null,
    patchedAt: null,
    mergedAt: null,
    claimedBy: null,
    claimedAt: null,
    heartbeatAt: null,
    phase: null,
    readyForReviewAt: null,
    readyForPatchAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as PullRequest;
}

function fakePrService(
  opts: {
    store?: Map<string, PullRequest>;
    claimResult?: { status: 200 | 201; record: PullRequest } | Error;
    onList?: (filters: PullRequestListFilters | undefined) => void;
  } = {},
): PullRequestServiceLike {
  const store = opts.store ?? new Map<string, PullRequest>();

  return {
    async listCiResults() {
      return [];
    },
    async list(
      principal: Principal,
      filters?: PullRequestListFilters,
    ): Promise<PullRequestListResult> {
      opts.onList?.(filters);
      const prs = Array.from(store.values());
      return { prs, total: prs.length, limit: 50 };
    },

    async get(principal: Principal, id: string): Promise<PullRequest | null> {
      const row = store.get(id) ?? null;
      if (row) assertCanAccessPullRequest(principal, row);
      return row;
    },

    async update(
      principal: Principal,
      id: string,
      data: Partial<PullRequest>,
    ): Promise<PullRequest> {
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      assertCanAccessPullRequest(principal, existing);
      const updated = {
        ...existing,
        ...data,
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async claim(
      principal: Principal,
      input: ClaimInput,
      resolveAccountId: () => string,
    ): Promise<{ status: 200 | 201; record: PullRequest }> {
      const { repo, prNumber, commitSha, claimedBy } = resolveClaimInput(
        principal,
        input,
        resolveAccountId,
      );
      if (opts.claimResult !== undefined) {
        if (opts.claimResult instanceof Error) throw opts.claimResult;
        return opts.claimResult;
      }
      const record = makePr({
        id: `pr-${repo}-${prNumber}`,
        repo,
        prNumber,
        commitSha,
        claimedBy,
      });
      store.set(record.id, record);
      return { status: 201, record };
    },

    async heartbeat(principal: Principal, id: string): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const pr = store.get(id) ?? makePr({ id });
      const updated = {
        ...pr,
        heartbeatAt: new Date().toISOString(),
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async complete(principal: Principal, id: string): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      const updated = {
        ...existing,
        reviewState: "posted" as const,
        reviewedAt: new Date().toISOString(),
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async patch(
      principal: Principal,
      id: string,
      _commitSha?: string,
      ciFailureSignature?: string,
    ): Promise<PullRequest> {
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      assertCanAccessPullRequest(principal, existing);
      const updated = {
        ...existing,
        patchCycles: existing.patchCycles + 1,
        reviewState: "pending" as const,
        updatedAt: new Date(),
        ...(ciFailureSignature !== undefined
          ? {
              lastCiFailureSignature: ciFailureSignature,
              consecutiveCiFailureCount:
                ciFailureSignature === existing.lastCiFailureSignature
                  ? (existing.consecutiveCiFailureCount ?? 0) + 1
                  : 1,
            }
          : {}),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async release(principal: Principal, id: string): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      const updated = {
        ...existing,
        reviewState: "pending" as const,
        claimedBy: null,
        claimedAt: null,
        heartbeatAt: null,
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async recordSkip(
      principal: Principal,
      id: string,
      reason?: string,
    ): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      const updated = {
        ...existing,
        skipCount: (existing.skipCount ?? 0) + 1,
        lastSkippedAt: new Date().toISOString(),
        lastSkipReason: reason ?? null,
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async unblock(principal: Principal, id: string): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      if (!existing.blocked) {
        throw new ConflictError("pr is not currently blocked");
      }
      const updated = {
        ...existing,
        blocked: false,
        blockedReason: null,
        blockedHeadSha: null,
        skipCount: 0,
        lastSkippedAt: null,
        lastSkipReason: null,
        consecutiveCiFailureCount: 0,
        lastCiFailureSignature: null,
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async resetSkip(principal: Principal, id: string): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      const updated = {
        ...existing,
        skipCount: 0,
        lastSkippedAt: null,
        lastSkipReason: null,
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async claimNext(
      _principal: Principal,
      _input: ClaimNextInput,
    ): Promise<{
      pr: PullRequest;
      phase: "review" | "patch" | "merge";
    } | null> {
      return null;
    },

    async appendFinding() {
      return {} as never;
    },

    async recordGate() {
      throw new Error("not implemented");
    },
    async recordClosingMessage() {
      throw new Error("not implemented");
    },
    async getEvents() {
      return { events: [], total: 0 };
    },

    async lookupBlockedPrNumbers() {
      return new Set();
    },

    async stampOrigin() {
      return {} as never;
    },

    async census(
      _principal: Principal,
      entries: CensusEntryInput[],
    ): Promise<PullRequest[]> {
      return entries.map((entry) => {
        const record = makePr({
          id: `pr-${entry.repo}-${entry.prNumber}`,
          repo: entry.repo,
          prNumber: entry.prNumber,
          origin: entry.origin ?? null,
          authorLogin: entry.authorLogin ?? null,
          headRef: entry.headRef ?? null,
          title: entry.title ?? null,
          state: entry.state ?? "open",
          mergedAt: entry.mergedAt ?? null,
          prCreatedAt: entry.prCreatedAt ?? null,
          commitCount: entry.commitCount ?? null,
          commitsDocsRefresh: entry.commitsDocsRefresh ?? null,
          commitsReviewPatch: entry.commitsReviewPatch ?? null,
          commitsCiFix: entry.commitsCiFix ?? null,
          commitsImplementation: entry.commitsImplementation ?? null,
        });
        store.set(record.id, record);
        return record;
      });
    },

    async getCensusCursor() {
      return null;
    },
  };
}

/**
 * Build a typed parent app that injects admin context (agentId=null, repos=null)
 * and translates ApiErrors to their status codes — mirrors app.ts's auth +
 * onError so PATCH handlers that read c.get("agentId")/c.get("repos") behave
 * like the real mounted app instead of crashing on undefined context vars.
 */
function makeAdminParent(app: OpenAPIHono<TaskStoreAuthEnv>) {
  const parent = new OpenAPIHono<TaskStoreAuthEnv>();
  parent.use("*", async (c, next) => {
    c.set("agentId", null);
    c.set("repos", null);
    c.set("principal", SYSTEM_PRINCIPAL);
    c.set("scopeDegraded", false);
    await next();
  });
  parent.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json({ error: err.message }, err.statusCode as 400);
    }
    return c.json({ error: "internal error" }, 500);
  });
  parent.route("/", app);
  return parent;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("createPrsRoutes — OpenAPIHono migration (TSM-1.3)", () => {
  it("returns an OpenAPIHono instance (not plain Hono)", () => {
    const app = createPrsRoutes(fakePrService());
    expect(app).toBeInstanceOf(OpenAPIHono);
  });

  it("GET / responds to list requests (route registered correctly)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    // The sub-app is mounted at /prs by app.ts; direct call uses '/'
    const res = await app.request("/");
    // Without auth middleware the status could be 200 (routes/handlers work)
    expect([200, 401]).toContain(res.status);
  });

  it("GET /:id responds to single-record requests", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = makeAdminParent(createPrsRoutes(fakePrService({ store })));
    const res = await app.request("/pr-1");
    expect(res.status).toBe(200);
  });

  it("GET /?updatedSince=<iso> passes updatedSince through to prService.list()", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    let receivedFilters: PullRequestListFilters | undefined;
    const app = createPrsRoutes(
      fakePrService({
        store,
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );

    const updatedSince = "2026-07-01T00:00:00.000Z";
    const res = await app.request(`/?updatedSince=${updatedSince}`);
    expect(res.status).toBe(200);
    expect(receivedFilters?.updatedSince).toBe(updatedSince);
  });

  it("GET /?updatedBefore&anchorFrom&anchorTo pass through to prService.list(); absent they are undefined", async () => {
    let receivedFilters: PullRequestListFilters | undefined;
    const app = createPrsRoutes(
      fakePrService({
        store: new Map(),
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );

    const res = await app.request(
      "/?updatedBefore=2026-07-08T00:00:00.000Z&anchorFrom=2026-07-01T00:00:00.000Z&anchorTo=2026-07-07T00:00:00.000Z",
    );
    expect(res.status).toBe(200);
    expect(receivedFilters?.updatedBefore).toBe("2026-07-08T00:00:00.000Z");
    expect(receivedFilters?.anchorFrom).toBe("2026-07-01T00:00:00.000Z");
    expect(receivedFilters?.anchorTo).toBe("2026-07-07T00:00:00.000Z");

    await app.request("/");
    expect(receivedFilters?.updatedBefore).toBeUndefined();
    expect(receivedFilters?.anchorFrom).toBeUndefined();
    expect(receivedFilters?.anchorTo).toBeUndefined();
  });

  it("GET /?verdictFrom&verdictTo pass through to prService.list(); absent they are undefined", async () => {
    let receivedFilters: PullRequestListFilters | undefined;
    const app = createPrsRoutes(
      fakePrService({
        store: new Map(),
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );

    const res = await app.request(
      "/?verdictFrom=2026-07-01T00:00:00.000Z&verdictTo=2026-07-07T00:00:00.000Z",
    );
    expect(res.status).toBe(200);
    expect(receivedFilters?.verdictFrom).toBe("2026-07-01T00:00:00.000Z");
    expect(receivedFilters?.verdictTo).toBe("2026-07-07T00:00:00.000Z");

    await app.request("/");
    expect(receivedFilters?.verdictFrom).toBeUndefined();
    expect(receivedFilters?.verdictTo).toBeUndefined();
  });

  it("GET / with no updatedSince param passes updatedSince: undefined through to prService.list() (existing behavior)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    let receivedFilters: PullRequestListFilters | undefined;
    const app = createPrsRoutes(
      fakePrService({
        store,
        onList: (filters) => {
          receivedFilters = filters;
        },
      }),
    );

    const res = await app.request("/");
    expect(res.status).toBe(200);
    expect(receivedFilters?.updatedSince).toBeUndefined();
  });

  it("POST /claim route is registered", async () => {
    const app = createPrsRoutes(fakePrService());
    const res = await app.request("/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repo: "org/repo",
        prNumber: 1,
        commitSha: "abc",
        claimedBy: "agent-1",
      }),
    });
    // Not 404 — route exists
    expect(res.status).not.toBe(404);
  });

  it("POST /claim-next route is registered", async () => {
    const app = createPrsRoutes(fakePrService());
    const res = await app.request("/claim-next", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId: "agent-1" }),
    });
    expect(res.status).not.toBe(404);
  });

  it("PATCH /:id route is registered", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const res = await app.request("/pr-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ staged: true }),
    });
    expect(res.status).not.toBe(404);
  });

  // ─── PATCH_ALLOWED_FIELDS: blocked/hitl split (HSR-1.6) ──────────────────────

  it("PATCH /:id accepts 'blocked' and reflects it in the update", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const parent = makeAdminParent(app);
    const res = await parent.request("/pr-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ blocked: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { blocked: boolean };
    expect(body.blocked).toBe(true);
  });

  it("PATCH /:id rejects a body containing only 'hitl' with 400 (no longer an allowed field)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const parent = makeAdminParent(app);
    const res = await parent.request("/pr-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hitl: true }),
    });
    expect(res.status).toBe(400);
  });

  it("PATCH /:id rejects a body containing only 'hitlNotifiedAt' with 400 (no longer an allowed field)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const parent = makeAdminParent(app);
    const res = await parent.request("/pr-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hitlNotifiedAt: new Date().toISOString() }),
    });
    expect(res.status).toBe(400);
  });

  it("PATCH /:id silently drops 'hitl'/'hitlNotifiedAt' when combined with an allowed field", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const parent = makeAdminParent(app);
    const res = await parent.request("/pr-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        blocked: true,
        hitl: true,
        hitlNotifiedAt: new Date().toISOString(),
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.blocked).toBe(true);
    expect(body.hitl).toBeUndefined();
    expect(body.hitlNotifiedAt).toBeUndefined();
  });

  // ─── PATCH_ALLOWED_FIELDS: reviewedAt (RWA-1.2) ──────────────────────────────
  // reviewedAt is the watermark agent/src/coding/check-review.ts's hasFreshNonAgentComment
  // uses to decide whether new PR activity is "fresh". The three terminal-skip
  // write-back paths in review.md need to advance it directly via PATCH (rather
  // than only via POST /:id/complete), or a PR skipped via those paths keeps a
  // stale reviewedAt and gets endlessly re-selected for review.
  it("PATCH /:id accepts 'reviewedAt' and reflects it in the update response", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const parent = makeAdminParent(app);
    const now = new Date().toISOString();
    const res = await parent.request("/pr-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reviewedAt: now }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { reviewedAt: string };
    expect(body.reviewedAt).toBe(now);
  });

  it("POST /:id/heartbeat route is registered", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const res = await app.request("/pr-1/heartbeat", { method: "POST" });
    expect(res.status).not.toBe(404);
  });

  it("POST /:id/complete route is registered", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const res = await app.request("/pr-1/complete", { method: "POST" });
    expect(res.status).not.toBe(404);
  });

  it("POST /:id/patch route is registered", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const res = await app.request("/pr-1/patch", { method: "POST" });
    expect(res.status).not.toBe(404);
  });

  it("POST /:id/patch accepts a ciFailureSignature body field and returns it plus consecutiveCiFailureCount", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({
        id: "pr-1",
        lastCiFailureSignature: "sig-a",
        consecutiveCiFailureCount: 1,
      }),
    );
    const app = makeAdminParent(createPrsRoutes(fakePrService({ store })));
    const res = await app.request("/pr-1/patch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ciFailureSignature: "sig-a" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.lastCiFailureSignature).toBe("sig-a");
    expect(body.consecutiveCiFailureCount).toBe(2);
  });

  it("POST /census accepts the 5 commit-count fields and returns them in the response", async () => {
    const app = createPrsRoutes(fakePrService());
    const parent = makeAdminParent(app);
    const res = await parent.request("/census", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([
        {
          repo: "org/repo",
          prNumber: 42,
          commitCount: 12,
          commitsDocsRefresh: 1,
          commitsReviewPatch: 3,
          commitsCiFix: 2,
          commitsImplementation: 6,
        },
      ]),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { prs: PullRequest[] };
    expect(body.prs).toHaveLength(1);
    const [pr] = body.prs;
    expect(pr.commitCount).toBe(12);
    expect(pr.commitsDocsRefresh).toBe(1);
    expect(pr.commitsReviewPatch).toBe(3);
    expect(pr.commitsCiFix).toBe(2);
    expect(pr.commitsImplementation).toBe(6);
  });

  it("POST /:id/release route is registered", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const res = await app.request("/pr-1/release", { method: "POST" });
    expect(res.status).not.toBe(404);
  });

  it("POST /:id/skip route is registered", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const res = await app.request("/pr-1/skip", { method: "POST" });
    expect(res.status).not.toBe(404);
  });

  it("POST /:id/skip/reset route is registered", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const res = await app.request("/pr-1/skip/reset", { method: "POST" });
    expect(res.status).not.toBe(404);
  });

  it("POST /:id/unblock route is registered", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const res = await app.request("/pr-1/unblock", { method: "POST" });
    expect(res.status).not.toBe(404);
  });

  it("GET /:id/events route is registered", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = createPrsRoutes(fakePrService({ store }));
    const res = await app.request("/pr-1/events");
    expect(res.status).not.toBe(404);
  });
});

describe("GET /prs claimState / claimExpiresAt (SLC-26.1)", () => {
  const minutesAgo = (m: number) =>
    new Date(Date.now() - m * 60_000).toISOString();

  it("list and get-by-id carry claimState and claimExpiresAt", async () => {
    const hb = minutesAgo(1);
    const store = new Map<string, PullRequest>();
    store.set(
      "a",
      makePr({ id: "a", claimedAt: minutesAgo(200), heartbeatAt: hb }),
    );
    store.set(
      "b",
      makePr({ id: "b", claimedAt: minutesAgo(200), heartbeatAt: null }),
    );
    store.set("c", makePr({ id: "c", claimedAt: null, heartbeatAt: null }));
    const app = makeAdminParent(createPrsRoutes(fakePrService({ store })));
    const list = (await (await app.request("/")).json()) as {
      prs: Array<{
        id: string;
        claimState: string;
        claimExpiresAt: string | null;
      }>;
    };
    const byId = Object.fromEntries(list.prs.map((p) => [p.id, p]));
    expect(byId.a?.claimState).toBe("fresh");
    expect(byId.a?.claimExpiresAt).toBe(
      new Date(new Date(hb).getTime() + 3_900_000).toISOString(),
    );
    expect(byId.b?.claimState).toBe("stale");
    expect(byId.c?.claimState).toBe("none");
    expect(byId.c?.claimExpiresAt).toBeNull();

    const one = (await (await app.request("/b")).json()) as {
      claimState: string;
    };
    expect(one.claimState).toBe("stale");
  });

  it("?fields= omits claimState unless named", async () => {
    const store = new Map<string, PullRequest>();
    store.set("a", makePr({ id: "a", claimedAt: minutesAgo(40) }));
    const app = makeAdminParent(createPrsRoutes(fakePrService({ store })));
    const plain = (await (await app.request("/?fields=state")).json()) as {
      prs: Array<Record<string, unknown>>;
    };
    expect("claimState" in (plain.prs[0] ?? {})).toBe(false);
    const named = (await (await app.request("/?fields=claimState")).json()) as {
      prs: Array<Record<string, unknown>>;
    };
    expect(named.prs[0]?.claimState).toBe("aging");
  });
});
